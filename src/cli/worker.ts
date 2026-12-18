import { hostname } from 'node:os';
import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import type { ClaimedForgeJob, ForgeJob, HeartbeatResponse, MachineHeartbeatInput } from '../lib/shared/forge';
import {
  ForgeCliApiError,
  forgeConnectionFlags,
  forgeFetch,
  installDaemonSignalDrain,
  optionalString,
  parseCommaOrRepeatedValues,
  resolveForgeApiKey,
  resolveForgeUrl,
  resolveMachineId,
  toCliFailure,
  truth,
  writeStdout,
} from './api-client';
import { CliFailure, readConnection } from './state';
import { syncOnce } from './sync';
import { collectSystemTelemetry, detectInstalledHarnesses } from './system-metrics';

export const SUPPORTED_WORKER_JOB_TYPES = ['noop', 'echo', 'token-sync'] as const;
export type SupportedWorkerJobType = (typeof SUPPORTED_WORKER_JOB_TYPES)[number];

const isSupportedJobType = (value: string): value is SupportedWorkerJobType =>
  (SUPPORTED_WORKER_JOB_TYPES as readonly string[]).includes(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

class WorkerJobError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.name = 'WorkerJobError';
    this.retryable = retryable;
  }
}

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> => {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

const extractDelayMs = (payload: unknown): number => {
  if (!isPlainRecord(payload)) return 0;
  const raw = payload.delayMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(30_000, Math.trunc(raw));
};

const executeSafeBuiltInJob = Effect.fn('cli.worker.executeBuiltIn')(function* (
  job: ClaimedForgeJob,
  context: { machineId: string; workerId: string; signal: AbortSignal },
) {
  if (job.type === 'noop') {
    const delayMs = extractDelayMs(job.payload);
    if (delayMs > 0) {
      yield* Effect.tryPromise({
        try: () => abortableSleep(delayMs, context.signal),
        catch: (error) => new WorkerJobError(error instanceof Error ? error.message : 'Job aborted', true),
      });
    }
    return {
      ok: true,
      type: 'noop',
      machineId: context.machineId,
      workerId: context.workerId,
      completedAt: new Date().toISOString(),
    };
  }

  if (job.type === 'echo') {
    const delayMs = extractDelayMs(job.payload);
    if (delayMs > 0) {
      yield* Effect.tryPromise({
        try: () => abortableSleep(delayMs, context.signal),
        catch: (error) => new WorkerJobError(error instanceof Error ? error.message : 'Job aborted', true),
      });
    }
    return {
      ok: true,
      type: 'echo',
      payload: job.payload,
      machineId: context.machineId,
      workerId: context.workerId,
      completedAt: new Date().toISOString(),
    };
  }

  // token-sync: reuse real upstream sync engine when configured; never touch host ~/.gemini if unconfigured.
  const connection = yield* readConnection().pipe(
    Effect.mapError((error) => new WorkerJobError(error.message || 'Could not read collector connection.', false)),
  );
  if (!connection) {
    const requireConnection = isPlainRecord(job.payload) && job.payload.requireConnection === true;
    const reason = 'No collector connection configured; run forge connect <url> first.';
    if (requireConnection) {
      return yield* Effect.fail(new WorkerJobError(reason, false));
    }
    return {
      ok: true,
      type: 'token-sync',
      synced: false,
      skipped: true,
      reason,
      machineId: context.machineId,
      workerId: context.workerId,
      completedAt: new Date().toISOString(),
    };
  }

  const stats = yield* syncOnce(true).pipe(
    Effect.mapError((error) => new WorkerJobError(error.message || 'Token sync failed.', true)),
  );
  return {
    ok: true,
    type: 'token-sync',
    synced: true,
    remote: connection.url,
    deviceId: connection.device.id,
    ...stats,
    machineId: context.machineId,
    workerId: context.workerId,
    completedAt: new Date().toISOString(),
  };
});

interface WorkerOutcome {
  claimed: boolean;
  draining?: boolean;
  outcome?: 'completed' | 'failed' | 'stale_lease';
  job: ForgeJob | null;
  jobId?: string;
}

const formatWorkerOutcome = (result: WorkerOutcome): string => {
  if (result.draining) return 'Machine is draining; skipping job claim.';
  if (!result.claimed || (!result.job && !result.jobId)) return 'No eligible jobs in queue.';
  if (result.outcome === 'stale_lease') {
    return `Lease lost for job ${result.jobId ?? result.job?.id ?? 'unknown'}; skipped completion.`;
  }
  const job = result.job;
  if (!job) return `Finished job ${result.jobId ?? 'unknown'} (${result.outcome ?? 'unknown'}).`;
  if (result.outcome === 'completed') {
    return `Completed job ${job.id} (${job.type}: "${job.title}") -> status=${job.status}`;
  }
  return `Failed job ${job.id} (${job.type}: "${job.title}") -> status=${job.status}${job.errorMessage ? ` (${job.errorMessage})` : ''}`;
};

const start = Command.make(
  'start',
  {
    ...forgeConnectionFlags(),
    machineId: optionalString('machine-id').pipe(
      Flag.withDescription('Registered machine ID for claiming jobs (or FORGE_MACHINE_ID).'),
    ),
    workerId: optionalString('worker-id').pipe(
      Flag.withDescription('Worker identifier (default worker-<hostname>-<pid>).'),
    ),
    tags: Flag.String('tags').pipe(
      Flag.atLeast(0),
      Flag.withDescription('Comma-separated or repeated capability tags advertised on claim.'),
    ),
    harnesses: Flag.String('harnesses').pipe(
      Flag.atLeast(0),
      Flag.withDescription('Comma-separated or repeated harnesses advertised on claim.'),
    ),
    leaseSeconds: Flag.Int('lease-seconds').pipe(
      Flag.withDefault(60),
      Flag.withDescription('Lease duration in seconds (10–600).'),
    ),
    interval: Flag.Int('interval').pipe(
      Flag.withDefault(2),
      Flag.withDescription('Seconds between queue polls when idle (1–300).'),
    ),
    once: truth('once', false).pipe(Flag.withDescription('Attempt a single claim/execution cycle and exit.')),
    json: truth('json', false).pipe(Flag.withDescription('Output structured JSON results.')),
  },
  Effect.fn('cli.worker.start')(function* (options) {
    if (options.leaseSeconds < 10 || options.leaseSeconds > 600) {
      return yield* Effect.fail(new CliFailure({ message: '--lease-seconds must be between 10 and 600.' }));
    }
    if (options.interval < 1 || options.interval > 300) {
      return yield* Effect.fail(new CliFailure({ message: '--interval must be between 1 and 300 seconds.' }));
    }

    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);
    const machineId = yield* resolveMachineId(options.machineId);
    const workerId = Option.isSome(options.workerId)
      ? options.workerId.value.trim()
      : `worker-${hostname() || 'host'}-${process.pid}`.slice(0, 128);
    if (!workerId || workerId.length > 128) {
      return yield* Effect.fail(
        new CliFailure({ message: '--worker-id must be a non-empty string up to 128 characters.' }),
      );
    }

    const tags = parseCommaOrRepeatedValues(options.tags);
    const explicitHarnesses = parseCommaOrRepeatedValues(options.harnesses);
    const harnesses = explicitHarnesses.length > 0 ? explicitHarnesses : detectInstalledHarnesses();
    const heartbeatIntervalMs = Math.max(1_000, Math.floor((options.leaseSeconds * 1000) / 3));

    const processClaimedJob = Effect.fn('cli.worker.processClaimedJob')(function* (job: ClaimedForgeJob) {
      const encodedId = encodeURIComponent(job.id);

      // Strict built-in allowlist: NEVER execute arbitrary commands or shell strings.
      if (!isSupportedJobType(job.type)) {
        const errorMessage = `Unsupported job type "${job.type}". Supported built-in types: ${SUPPORTED_WORKER_JOB_TYPES.join(', ')}.`;
        const failed = yield* Effect.tryPromise({
          try: () =>
            forgeFetch<{ job: ForgeJob }>({
              baseUrl,
              apiKey,
              path: `/api/jobs/${encodedId}/fail`,
              method: 'POST',
              body: {
                leaseToken: job.leaseToken,
                errorMessage,
                retryable: false,
              },
            }),
          catch: (error) => error,
        }).pipe(
          Effect.map((res) => ({ outcome: 'failed' as const, job: res.job })),
          Effect.catch((error) =>
            error instanceof ForgeCliApiError && error.status === 409 && error.code === 'STALE_LEASE'
              ? Effect.succeed({ outcome: 'stale_lease' as const, job: null })
              : Effect.fail(error),
          ),
        );
        return {
          claimed: true,
          outcome: failed.outcome,
          job: failed.job,
          jobId: job.id,
        } satisfies WorkerOutcome;
      }

      const abortController = new AbortController();
      let leaseLost = false;

      const sendHeartbeat = async (progressPercent?: number, progressMessage?: string): Promise<boolean> => {
        if (leaseLost) return false;
        try {
          await forgeFetch<{ job: ForgeJob }>({
            baseUrl,
            apiKey,
            path: `/api/jobs/${encodedId}/heartbeat`,
            method: 'POST',
            body: {
              leaseToken: job.leaseToken,
              leaseSeconds: options.leaseSeconds,
              ...(progressPercent !== undefined ? { progressPercent } : {}),
              ...(progressMessage !== undefined ? { progressMessage } : {}),
            },
          });
          return true;
        } catch (error) {
          if (error instanceof ForgeCliApiError && error.status === 409 && error.code === 'STALE_LEASE') {
            leaseLost = true;
            abortController.abort(new Error('STALE_LEASE'));
            return false;
          }
          console.error(`Lease heartbeat warning for job ${job.id}: ${toCliFailure(error).message}`);
          return true;
        }
      };

      // Immediately transition leased -> running.
      const started = yield* Effect.promise(() => sendHeartbeat(10, `Running ${job.type} job`));
      if (!started || leaseLost) {
        return {
          claimed: true,
          outcome: 'stale_lease',
          job: null,
          jobId: job.id,
        } satisfies WorkerOutcome;
      }

      const execResult = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              setInterval(() => {
                void sendHeartbeat();
              }, heartbeatIntervalMs),
            ),
            (timer) => Effect.sync(() => clearInterval(timer)),
          );
          return yield* executeSafeBuiltInJob(job, {
            machineId,
            workerId,
            signal: abortController.signal,
          }).pipe(
            Effect.match({
              onSuccess: (value) => ({ ok: true as const, value }),
              onFailure: (error) => ({ ok: false as const, error }),
            }),
          );
        }),
      );

      if (leaseLost || abortController.signal.aborted) {
        return {
          claimed: true,
          outcome: 'stale_lease',
          job: null,
          jobId: job.id,
        } satisfies WorkerOutcome;
      }

      if (execResult.ok) {
        const completed = yield* Effect.tryPromise({
          try: () =>
            forgeFetch<{ job: ForgeJob }>({
              baseUrl,
              apiKey,
              path: `/api/jobs/${encodedId}/complete`,
              method: 'POST',
              body: {
                leaseToken: job.leaseToken,
                result: execResult.value,
              },
            }),
          catch: (error) => error,
        }).pipe(
          Effect.map((res) => ({ outcome: 'completed' as const, job: res.job })),
          Effect.catch((error) =>
            error instanceof ForgeCliApiError && error.status === 409 && error.code === 'STALE_LEASE'
              ? Effect.succeed({ outcome: 'stale_lease' as const, job: null })
              : Effect.fail(error),
          ),
        );
        return {
          claimed: true,
          outcome: completed.outcome,
          job: completed.job,
          jobId: job.id,
        } satisfies WorkerOutcome;
      }

      const failed = yield* Effect.tryPromise({
        try: () =>
          forgeFetch<{ job: ForgeJob }>({
            baseUrl,
            apiKey,
            path: `/api/jobs/${encodedId}/fail`,
            method: 'POST',
            body: {
              leaseToken: job.leaseToken,
              errorMessage: execResult.error.message.slice(0, 2048) || 'Job execution failed.',
              retryable: execResult.error.retryable,
            },
          }),
        catch: (error) => error,
      }).pipe(
        Effect.map((res) => ({ outcome: 'failed' as const, job: res.job })),
        Effect.catch((error) =>
          error instanceof ForgeCliApiError && error.status === 409 && error.code === 'STALE_LEASE'
            ? Effect.succeed({ outcome: 'stale_lease' as const, job: null })
            : Effect.fail(error),
        ),
      );
      return {
        claimed: true,
        outcome: failed.outcome,
        job: failed.job,
        jobId: job.id,
      } satisfies WorkerOutcome;
    });

    const claimNextJob = () =>
      forgeFetch<{ job: ClaimedForgeJob | null }>({
        baseUrl,
        apiKey,
        path: '/api/jobs/claim',
        method: 'POST',
        body: {
          machineId,
          workerId,
          leaseSeconds: options.leaseSeconds,
          ...(tags.length > 0 ? { tags } : {}),
          ...(harnesses.length > 0 ? { harnesses } : {}),
        },
      });

    const registerWorkerMachine = async (): Promise<void> => {
      const telemetry = await collectSystemTelemetry({
        machineId,
        ...(tags.length > 0 ? { tags } : {}),
        sampleMs: 50,
        includeStorage: false,
        includeWorkloads: false,
      });
      const registrationPayload: MachineHeartbeatInput = {
        ...telemetry.heartbeat,
        ...(tags.length > 0 ? { tags } : {}),
        ...(harnesses.length > 0 ? { harnesses } : {}),
      };
      await forgeFetch<HeartbeatResponse>({
        baseUrl,
        apiKey,
        path: '/api/agent/heartbeat',
        method: 'POST',
        body: registrationPayload,
      });
    };

    const runCycle = Effect.fn('cli.worker.runCycle')(function* () {
      let claimAttempt = yield* Effect.tryPromise({
        try: () => claimNextJob(),
        catch: (error) => error,
      }).pipe(
        Effect.match({
          onSuccess: (res) => ({ kind: 'ok' as const, job: res.job }),
          onFailure: (error) => ({ kind: 'err' as const, error }),
        }),
      );

      if (
        claimAttempt.kind === 'err' &&
        claimAttempt.error instanceof ForgeCliApiError &&
        claimAttempt.error.status === 404
      ) {
        const regResult = yield* Effect.tryPromise({
          try: () => registerWorkerMachine(),
          catch: (error) => error,
        }).pipe(
          Effect.match({
            onSuccess: () => ({ ok: true as const }),
            onFailure: (error) => ({ ok: false as const, error }),
          }),
        );

        if (!regResult.ok) {
          const detail = toCliFailure(regResult.error).message;
          return yield* Effect.fail(
            new CliFailure({
              message: `Machine "${machineId}" is not registered on the Forge server and automatic registration failed (${detail}). Run \`forge agent start\` first.`,
            }),
          );
        }

        claimAttempt = yield* Effect.tryPromise({
          try: () => claimNextJob(),
          catch: (error) => error,
        }).pipe(
          Effect.match({
            onSuccess: (res) => ({ kind: 'ok' as const, job: res.job }),
            onFailure: (error) => ({ kind: 'err' as const, error }),
          }),
        );
      }

      if (claimAttempt.kind === 'err') {
        const err = claimAttempt.error;
        if (err instanceof ForgeCliApiError && err.status === 409 && err.code === 'MACHINE_DRAINING') {
          return { claimed: false, draining: true, job: null } satisfies WorkerOutcome;
        }
        if (err instanceof ForgeCliApiError && err.status === 404) {
          return yield* Effect.fail(
            new CliFailure({
              message: `Machine "${machineId}" is not registered on the Forge server. Run \`forge agent start\` first.`,
            }),
          );
        }
        return yield* Effect.fail(err);
      }

      if (!claimAttempt.job) {
        return { claimed: false, job: null } satisfies WorkerOutcome;
      }

      return yield* processClaimedJob(claimAttempt.job);
    });

    if (options.once) {
      const outcome = yield* runCycle().pipe(Effect.mapError((error) => toCliFailure(error)));
      const text = options.json ? `${JSON.stringify(outcome, null, 2)}\n` : `${formatWorkerOutcome(outcome)}\n`;
      yield* writeStdout(text);
      return;
    }

    yield* Effect.scoped(
      Effect.gen(function* () {
        const drain = yield* Effect.acquireRelease(
          Effect.sync(() =>
            installDaemonSignalDrain((signal) => {
              console.error(`Received ${signal}; draining active job before exiting...`);
            }),
          ),
          (handle) => Effect.sync(() => handle.dispose()),
        );

        while (!drain.isDraining()) {
          const cycleResult = yield* runCycle().pipe(
            Effect.match({
              onSuccess: (value) => ({ ok: true as const, value }),
              onFailure: (error) => ({ ok: false as const, error }),
            }),
          );

          if (cycleResult.ok) {
            const outcome = cycleResult.value;
            if (outcome.claimed || outcome.draining) {
              const line = options.json ? `${JSON.stringify(outcome)}\n` : `${formatWorkerOutcome(outcome)}\n`;
              yield* writeStdout(line);
            }
            // If a job was claimed and we are not draining, immediately poll for the next job.
            if (outcome.claimed && !drain.isDraining()) continue;
          } else {
            const err = cycleResult.error;
            if (err instanceof ForgeCliApiError && (err.status === 401 || err.status === 403)) {
              return yield* Effect.fail(toCliFailure(err));
            }
            console.error(`Worker poll error: ${toCliFailure(err).message}`);
          }

          if (drain.isDraining()) break;
          yield* Effect.promise(() => drain.sleepInterruptible(options.interval * 1000));
        }
      }),
    );
  }),
).pipe(Command.withDescription('Claim and execute allowlisted Forge queue jobs (noop, echo, token-sync).'));

export const worker = Command.make('worker').pipe(
  Command.withDescription('Run a Forge distributed queue worker.'),
  Command.withSubcommands([start]),
);
