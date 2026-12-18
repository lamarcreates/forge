import { Effect, Option } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import {
  FORGE_JOB_STATUSES,
  type ForgeJob,
  type ForgeJobCreateInput,
  type ForgeJobListResponse,
} from '../lib/shared/forge';
import {
  forgeConnectionFlags,
  forgeRequest,
  optionalString,
  parseCommaOrRepeatedValues,
  parseJsonArg,
  resolveForgeApiKey,
  resolveForgeUrl,
  resolvePositionalOrFlagId,
  truth,
  writeStdout,
} from './api-client';
import { CliFailure } from './state';

const formatJobRow = (job: ForgeJob): string => {
  const machine = job.assignedMachineId ?? job.targetMachineId ?? '-';
  const attempts = `${job.attempts}/${job.maxRetries}`;
  const title = job.title.length > 48 ? `${job.title.slice(0, 45)}...` : job.title;
  return [
    job.id.padEnd(36),
    job.status.padEnd(12),
    `p${String(job.priority).padStart(3)}`,
    job.type.padEnd(12),
    attempts.padEnd(6),
    machine.slice(0, 24).padEnd(24),
    title,
  ].join('  ');
};

export const formatQueueList = (response: ForgeJobListResponse): string => {
  if (response.jobs.length === 0) {
    return 'No jobs found in queue.';
  }
  const header = `Forge Queue · ${response.jobs.length} of ${response.total} job(s) (page ${response.page})`;
  const cols = [
    'ID'.padEnd(36),
    'STATUS'.padEnd(12),
    'PRI ',
    'TYPE'.padEnd(12),
    'TRY'.padEnd(6),
    'MACHINE'.padEnd(24),
    'TITLE',
  ].join('  ');
  return [header, '', cols, ...response.jobs.map(formatJobRow)].join('\n');
};

const submit = Command.make(
  'submit',
  {
    ...forgeConnectionFlags(),
    title: Flag.String('title').pipe(Flag.withDescription('Human-readable job title.')),
    type: Flag.String('type').pipe(Flag.withDescription('Job type (built-in safe types: noop, echo, token-sync).')),
    priority: Flag.Int('priority').pipe(
      Flag.withDefault(50),
      Flag.withDescription('Priority 0–100 (80+ critical, 60–79 high, 30–59 normal, 0–29 low).'),
    ),
    tags: Flag.String('tags').pipe(
      Flag.atLeast(0),
      Flag.withDescription('Required machine tags (comma-separated or repeated).'),
    ),
    harness: optionalString('harness').pipe(Flag.withDescription('Required harness on executing machine.')),
    machine: optionalString('machine').pipe(Flag.withDescription('Target a specific machine ID.')),
    payload: optionalString('payload').pipe(Flag.withDescription('JSON job payload (default {}).')),
    maxRetries: Flag.Int('max-retries').pipe(
      Flag.withDefault(3),
      Flag.withDescription('Maximum retry attempts on retryable failures (0–20).'),
    ),
    scheduledFor: optionalString('scheduled-for').pipe(
      Flag.withDescription('Optional ISO-8601 timestamp with timezone to delay execution.'),
    ),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.queue.submit')(function* (options) {
    if (options.priority < 0 || options.priority > 100) {
      return yield* Effect.fail(new CliFailure({ message: '--priority must be between 0 and 100.' }));
    }
    if (options.maxRetries < 0 || options.maxRetries > 20) {
      return yield* Effect.fail(new CliFailure({ message: '--max-retries must be between 0 and 20.' }));
    }
    const title = options.title.trim();
    const type = options.type.trim();
    if (!title) return yield* Effect.fail(new CliFailure({ message: '--title must not be empty.' }));
    if (!type) return yield* Effect.fail(new CliFailure({ message: '--type must not be empty.' }));

    let payload: unknown = {};
    if (Option.isSome(options.payload)) {
      const rawPayload = options.payload.value;
      payload = yield* Effect.try({
        try: () => parseJsonArg(rawPayload, '--payload'),
        catch: (error) =>
          error instanceof CliFailure ? error : new CliFailure({ message: '--payload must be valid JSON.' }),
      });
    }

    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);
    const requiredTags = parseCommaOrRepeatedValues(options.tags);

    const body: ForgeJobCreateInput = {
      title,
      type,
      priority: options.priority,
      maxRetries: options.maxRetries,
      payload,
      ...(requiredTags.length > 0 ? { requiredTags } : {}),
      ...(Option.isSome(options.harness) ? { requiredHarness: options.harness.value.trim() } : {}),
      ...(Option.isSome(options.machine) ? { targetMachineId: options.machine.value.trim() } : {}),
      ...(Option.isSome(options.scheduledFor) ? { scheduledFor: options.scheduledFor.value.trim() } : {}),
    };

    const response = yield* forgeRequest<{ job: ForgeJob }>({
      baseUrl,
      apiKey,
      path: '/api/jobs',
      method: 'POST',
      body,
    });

    const text = options.json
      ? `${JSON.stringify(response, null, 2)}\n`
      : `Enqueued job ${response.job.id} · "${response.job.title}" · type=${response.job.type} · priority=${response.job.priority} · status=${response.job.status}\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Enqueue a new job in the Forge distributed queue.'));

const list = Command.make(
  'list',
  {
    ...forgeConnectionFlags(),
    status: Flag.Literals('status', ['all', ...FORGE_JOB_STATUSES] as const).pipe(
      Flag.optional,
      Flag.withDescription('Filter by job status.'),
    ),
    priority: optionalString('priority').pipe(
      Flag.withDescription('Filter by priority lane (critical|high|normal|low) or integer 0–100.'),
    ),
    machine: optionalString('machine').pipe(Flag.withDescription('Filter by assigned or target machine ID.')),
    type: optionalString('type').pipe(Flag.withDescription('Filter by job type.')),
    q: optionalString('q').pipe(Flag.withDescription('Search query matching title, type, or ID.')),
    page: Flag.Int('page').pipe(Flag.withDefault(1), Flag.withDescription('Page number (>= 1).')),
    limit: Flag.Int('limit').pipe(Flag.withDefault(50), Flag.withDescription('Page size (1–200).')),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.queue.list')(function* (options) {
    if (options.page < 1) {
      return yield* Effect.fail(new CliFailure({ message: '--page must be >= 1.' }));
    }
    if (options.limit < 1 || options.limit > 200) {
      return yield* Effect.fail(new CliFailure({ message: '--limit must be between 1 and 200.' }));
    }
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const params = new URLSearchParams();
    params.set('page', String(options.page));
    params.set('limit', String(options.limit));
    if (Option.isSome(options.status)) params.set('status', options.status.value);
    if (Option.isSome(options.priority)) params.set('priority', options.priority.value.trim());
    if (Option.isSome(options.machine)) params.set('machine', options.machine.value.trim());
    if (Option.isSome(options.type)) params.set('type', options.type.value.trim());
    if (Option.isSome(options.q)) params.set('q', options.q.value.trim());

    const response = yield* forgeRequest<ForgeJobListResponse>({
      baseUrl,
      apiKey,
      path: `/api/jobs?${params.toString()}`,
      method: 'GET',
    });

    const text = options.json ? `${JSON.stringify(response, null, 2)}\n` : `${formatQueueList(response)}\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('List jobs in the Forge distributed queue.'));

const cancel = Command.make(
  'cancel',
  {
    id: Argument.String('id').pipe(Argument.optional, Argument.withDescription('Job ID to cancel.')),
    idFlag: optionalString('id').pipe(Flag.withDescription('Job ID to cancel (alternative to positional <id>).')),
    ...forgeConnectionFlags(),
    reason: optionalString('reason').pipe(Flag.withDescription('Optional cancellation reason.')),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.queue.cancel')(function* (options) {
    const jobId = yield* Effect.try({
      try: () => resolvePositionalOrFlagId(options.id, options.idFlag, 'job'),
      catch: (error) => (error instanceof CliFailure ? error : new CliFailure({ message: 'Missing job ID.' })),
    });
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const response = yield* forgeRequest<{ job: ForgeJob }>({
      baseUrl,
      apiKey,
      path: `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
      method: 'POST',
      body: Option.isSome(options.reason) ? { reason: options.reason.value.trim() } : {},
    });

    const text = options.json
      ? `${JSON.stringify(response, null, 2)}\n`
      : `Cancelled job ${response.job.id} (status: ${response.job.status}).\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Cancel a queued, leased, or running job.'));

const retry = Command.make(
  'retry',
  {
    id: Argument.String('id').pipe(Argument.optional, Argument.withDescription('Job ID to retry.')),
    idFlag: optionalString('id').pipe(Flag.withDescription('Job ID to retry (alternative to positional <id>).')),
    ...forgeConnectionFlags(),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.queue.retry')(function* (options) {
    const jobId = yield* Effect.try({
      try: () => resolvePositionalOrFlagId(options.id, options.idFlag, 'job'),
      catch: (error) => (error instanceof CliFailure ? error : new CliFailure({ message: 'Missing job ID.' })),
    });
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const response = yield* forgeRequest<{ job: ForgeJob }>({
      baseUrl,
      apiKey,
      path: `/api/jobs/${encodeURIComponent(jobId)}/retry`,
      method: 'POST',
      body: {},
    });

    const text = options.json
      ? `${JSON.stringify(response, null, 2)}\n`
      : `Re-queued job ${response.job.id} (status: ${response.job.status}).\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Re-enqueue a failed, cancelled, or dead-letter job.'));

export const queue = Command.make('queue').pipe(
  Command.withDescription('Submit, inspect, cancel, and retry Forge distributed queue jobs.'),
  Command.withSubcommands([submit, list, cancel, retry]),
);
