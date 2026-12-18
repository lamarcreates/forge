import { Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import type { HeartbeatResponse, MachineHeartbeatInput, WorkloadInput } from '../lib/shared/forge';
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
import { CliFailure } from './state';
import { collectSystemTelemetry, formatSystemBytes } from './system-metrics';

const formatHeartbeatSummary = (
  response: HeartbeatResponse,
  payload: MachineHeartbeatInput,
  storageCount: number,
  workloadCount: number,
): string => {
  const machine = response.machine;
  const label = machine.displayName || machine.hostname;
  const memUsed = formatSystemBytes(payload.memoryUsedBytes);
  const memTotal = formatSystemBytes(payload.memoryTotalBytes);
  return [
    `[${response.serverTime}] Heartbeat sent for ${label} (${machine.id})`,
    `status=${machine.effectiveStatus}`,
    `cpu=${payload.cpuPercent.toFixed(1)}%`,
    `mem=${memUsed}/${memTotal}`,
    `disks=${storageCount}`,
    `workloads=${workloadCount}`,
  ].join(' · ');
};

const start = Command.make(
  'start',
  {
    ...forgeConnectionFlags(),
    machineId: optionalString('machine-id').pipe(
      Flag.withDescription('Machine ID to register (or FORGE_MACHINE_ID, else local device ID).'),
    ),
    displayName: optionalString('display-name').pipe(
      Flag.withAlias('name'),
      Flag.withDescription('Human-friendly machine display name (alias: --name).'),
    ),
    tags: Flag.String('tags').pipe(
      Flag.atLeast(0),
      Flag.withDescription('Comma-separated or repeated machine tags (e.g. --tags gpu,linux).'),
    ),
    maxConcurrency: Flag.Int('max-concurrency').pipe(
      Flag.optional,
      Flag.withAlias('slots'),
      Flag.withDescription('Maximum concurrent Forge jobs allowed on this machine, 1–1024 (alias: --slots).'),
    ),
    interval: Flag.Int('interval').pipe(
      Flag.withDefault(15),
      Flag.withDescription('Seconds between heartbeats in daemon mode (1–3600).'),
    ),
    sampleMs: Flag.Int('sample-ms').pipe(
      Flag.withDefault(200),
      Flag.withDescription('CPU delta sampling window in milliseconds (50–5000).'),
    ),
    storage: truth('storage', true).pipe(
      Flag.withAlias('include-storage'),
      Flag.withDescription('Report mounted disk volumes (alias: --include-storage; use --no-storage to omit).'),
    ),
    workloads: truth('workloads', true).pipe(
      Flag.withDescription('Report detected coding-agent processes (use --no-workloads to omit).'),
    ),
    once: truth('once', false).pipe(Flag.withDescription('Send a single heartbeat and exit.')),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.agent.start')(function* (options) {
    if (options.interval < 1 || options.interval > 3600) {
      return yield* Effect.fail(new CliFailure({ message: '--interval must be between 1 and 3600 seconds.' }));
    }
    if (options.sampleMs < 50 || options.sampleMs > 5000) {
      return yield* Effect.fail(new CliFailure({ message: '--sample-ms must be between 50 and 5000 ms.' }));
    }
    if (Option.isSome(options.maxConcurrency)) {
      if (options.maxConcurrency.value < 1 || options.maxConcurrency.value > 1024) {
        return yield* Effect.fail(new CliFailure({ message: '--max-concurrency must be between 1 and 1024.' }));
      }
    }

    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);
    const machineId = yield* resolveMachineId(options.machineId);
    const displayName = Option.isSome(options.displayName) ? options.displayName.value.trim() : undefined;
    const tags = parseCommaOrRepeatedValues(options.tags);
    const maxConcurrency = Option.isSome(options.maxConcurrency) ? options.maxConcurrency.value : undefined;

    let storageEnabled = options.storage;
    let workloadsEnabled = options.workloads;
    let warnedStorageScope = false;
    let warnedWorkloadsScope = false;
    const trackedWorkloads = new Map<string, WorkloadInput>();

    const runTick = async (): Promise<{
      response: HeartbeatResponse;
      payload: MachineHeartbeatInput;
      storageCount: number;
      workloadCount: number;
    }> => {
      const telemetry = await collectSystemTelemetry({
        machineId,
        ...(displayName ? { displayName } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
        sampleMs: options.sampleMs,
        includeStorage: storageEnabled,
        includeWorkloads: workloadsEnabled,
      });

      const workloadBatch: WorkloadInput[] = [];
      if (workloadsEnabled) {
        const currentIds = new Set<string>();
        for (const wl of telemetry.activeWorkloads) {
          if (wl.id) {
            currentIds.add(wl.id);
            trackedWorkloads.set(wl.id, wl);
          }
          workloadBatch.push(wl);
        }
        const nowIso = new Date().toISOString();
        for (const [prevId, prevWorkload] of trackedWorkloads.entries()) {
          if (!currentIds.has(prevId)) {
            workloadBatch.push({
              ...prevWorkload,
              status: 'completed',
              completedAt: nowIso,
            });
            trackedWorkloads.delete(prevId);
          }
        }
      }

      let payload: MachineHeartbeatInput = {
        ...telemetry.heartbeat,
        ...(storageEnabled && telemetry.storageVolumes.length > 0 ? { storage: telemetry.storageVolumes } : {}),
        ...(workloadsEnabled && workloadBatch.length > 0 ? { workloads: workloadBatch } : {}),
      };

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await forgeFetch<HeartbeatResponse>({
            baseUrl,
            apiKey,
            path: '/api/agent/heartbeat',
            method: 'POST',
            body: payload,
          });
          return {
            response,
            payload,
            storageCount: payload.storage?.length ?? 0,
            workloadCount: payload.workloads?.length ?? 0,
          };
        } catch (error) {
          if (error instanceof ForgeCliApiError && error.status === 403 && error.code === 'INSUFFICIENT_SCOPE') {
            if (error.required === 'storage:write' && payload.storage !== undefined) {
              storageEnabled = false;
              const { storage: _omittedStorage, ...withoutStorage } = payload;
              payload = withoutStorage;
              if (!warnedStorageScope) {
                warnedStorageScope = true;
                console.error(
                  'Warning: API key lacks storage:write scope; continuing with storage collection disabled.',
                );
              }
              continue;
            }
            if (error.required === 'workloads:write' && payload.workloads !== undefined) {
              workloadsEnabled = false;
              const { workloads: _omittedWorkloads, ...withoutWorkloads } = payload;
              payload = withoutWorkloads;
              trackedWorkloads.clear();
              if (!warnedWorkloadsScope) {
                warnedWorkloadsScope = true;
                console.error(
                  'Warning: API key lacks workloads:write scope; continuing with workload reporting disabled.',
                );
              }
              continue;
            }
          }
          throw error;
        }
      }

      throw new CliFailure({ message: 'Failed to send heartbeat after scope fallback attempts.' });
    };

    if (options.once) {
      const tick = yield* Effect.tryPromise({
        try: () => runTick(),
        catch: (error) => toCliFailure(error),
      });
      const text = options.json
        ? `${JSON.stringify(tick.response, null, 2)}\n`
        : `${formatHeartbeatSummary(tick.response, tick.payload, tick.storageCount, tick.workloadCount)}\n`;
      yield* writeStdout(text);
      return;
    }

    yield* Effect.scoped(
      Effect.gen(function* () {
        const drain = yield* Effect.acquireRelease(
          Effect.sync(() =>
            installDaemonSignalDrain((signal) => {
              console.error(`Received ${signal}; stopping Forge agent gracefully...`);
            }),
          ),
          (handle) => Effect.sync(() => handle.dispose()),
        );

        while (!drain.isDraining()) {
          const tickResult = yield* Effect.tryPromise({
            try: () => runTick(),
            catch: (error) => error,
          }).pipe(
            Effect.match({
              onSuccess: (value) => ({ ok: true as const, value }),
              onFailure: (error) => ({ ok: false as const, error }),
            }),
          );

          if (tickResult.ok) {
            const line = options.json
              ? `${JSON.stringify(tickResult.value.response)}\n`
              : `${formatHeartbeatSummary(
                  tickResult.value.response,
                  tickResult.value.payload,
                  tickResult.value.storageCount,
                  tickResult.value.workloadCount,
                )}\n`;
            yield* writeStdout(line);
          } else {
            const err = tickResult.error;
            if (err instanceof ForgeCliApiError && (err.status === 401 || err.status === 403)) {
              return yield* Effect.fail(toCliFailure(err));
            }
            console.error(`Heartbeat failed: ${toCliFailure(err).message}`);
          }

          if (drain.isDraining()) break;
          yield* Effect.promise(() => drain.sleepInterruptible(options.interval * 1000));
        }
      }),
    );
  }),
).pipe(Command.withDescription('Collect live host telemetry, storage volumes, and agent workloads for Forge.'));

export const agent = Command.make('agent').pipe(
  Command.withDescription('Run the Forge live machine telemetry agent.'),
  Command.withSubcommands([start]),
);
