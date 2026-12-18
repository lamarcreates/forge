import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ForgeApiKeyPrincipal } from '../../src/app';
import { normalizeForgeUrl } from '../../src/cli/api-client';
import { parseBearerToken } from '../../src/lib/server/auth';
import { closeAuthStore, getAuthStore } from '../../src/lib/server/forge/auth-store';
import { closeForgeStore, getForgeStore } from '../../src/lib/server/forge/runtime';
import { POST as agentHeartbeatPost } from '../../src/routes/api/agent/heartbeat/+server';
import { POST as agentStoragePost } from '../../src/routes/api/agent/storage/+server';
import { POST as agentSubscriptionsPost } from '../../src/routes/api/agent/subscriptions/+server';
import { POST as agentWorkloadsPost } from '../../src/routes/api/agent/workloads/+server';
import { GET as jobsGet, POST as jobsPost } from '../../src/routes/api/jobs/+server';
import { POST as jobCancelPost } from '../../src/routes/api/jobs/[id]/cancel/+server';
import { POST as jobCompletePost } from '../../src/routes/api/jobs/[id]/complete/+server';
import { POST as jobFailPost } from '../../src/routes/api/jobs/[id]/fail/+server';
import { POST as jobHeartbeatPost } from '../../src/routes/api/jobs/[id]/heartbeat/+server';
import { GET as jobDetailGet } from '../../src/routes/api/jobs/[id]/+server';
import { POST as jobRetryPost } from '../../src/routes/api/jobs/[id]/retry/+server';
import { POST as jobClaimPost } from '../../src/routes/api/jobs/claim/+server';
import { GET as keysGet } from '../../src/routes/api/keys/+server';
import { GET as machinesGet } from '../../src/routes/api/machines/+server';
import { GET as queueStatsGet } from '../../src/routes/api/queue/stats/+server';
import { GET as storageGet } from '../../src/routes/api/storage/+server';
import { GET as subsGet, POST as subsPost } from '../../src/routes/api/subscriptions/+server';
import { DELETE as subDelete, PATCH as subPatch } from '../../src/routes/api/subscriptions/[id]/+server';

const tempDirs: string[] = [];
const activeServers: Array<{ stop: (close?: boolean) => void }> = [];
const originalForgeDataDir = process.env.FORGE_DATA_DIR;

const makeApiKeyLocals = (apiKey: ForgeApiKeyPrincipal | null): App.Locals => ({
  dashboardAuthenticated: false,
  passcodeEnabled: false,
  user: null,
  session: null,
  apiKey,
  authMethod: apiKey ? 'api_key' : null,
});

const startTestForgeServer = async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'forge-cli-e2e-server-'));
  tempDirs.push(dataDir);
  closeForgeStore();
  closeAuthStore();
  process.env.FORGE_DATA_DIR = dataDir;

  const authStore = getAuthStore();
  const adminKey = authStore.createApiKey({
    name: 'CLI Admin Test Key',
    scopes: ['admin'],
  }).secretKey;
  const telemetryOnlyKey = authStore.createApiKey({
    name: 'CLI Telemetry Only Key',
    scopes: ['telemetry:write'],
  }).secretKey;
  const workerKey = authStore.createApiKey({
    name: 'CLI Worker Key',
    scopes: ['jobs:worker', 'jobs:submit', 'telemetry:write', 'storage:write', 'workloads:write'],
  }).secretKey;
  const allNonAdminKey = authStore.createApiKey({
    name: 'CLI All Non-Admin Scopes Key',
    scopes: ['telemetry:write', 'workloads:write', 'jobs:worker', 'jobs:submit', 'storage:write', 'tokens:sync'],
  }).secretKey;

  const dispatch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const authHeader = request.headers.get('authorization');
    let apiKey: ForgeApiKeyPrincipal | null = null;
    if (authHeader && /^bearer\b/i.test(authHeader)) {
      const token = parseBearerToken(authHeader);
      apiKey = token ? authStore.authenticateApiKey(token) : null;
      if (!apiKey) {
        return new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired API key.' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
    } else {
      return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Authentication required.' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    const locals = makeApiKeyLocals(apiKey);
    const event = (params: Record<string, string> = {}) => ({ request, url, locals, params }) as never;

    const p = url.pathname;
    const m = request.method;

    if (p === '/api/agent/heartbeat' && m === 'POST') return agentHeartbeatPost(event());
    if (p === '/api/agent/workloads' && m === 'POST') return agentWorkloadsPost(event());
    if (p === '/api/agent/storage' && m === 'POST') return agentStoragePost(event());
    if (p === '/api/agent/subscriptions' && m === 'POST') return agentSubscriptionsPost(event());
    if (p === '/api/keys' && m === 'GET') return keysGet(event());
    if (p === '/api/machines' && m === 'GET') return machinesGet(event());
    if (p === '/api/storage' && m === 'GET') return storageGet(event());
    if (p === '/api/queue/stats' && m === 'GET') return queueStatsGet(event());

    if (p === '/api/jobs' && m === 'GET') return jobsGet(event());
    if (p === '/api/jobs' && m === 'POST') return jobsPost(event());
    if (p === '/api/jobs/claim' && m === 'POST') return jobClaimPost(event());

    const jobActionMatch = /^\/api\/jobs\/([^/]+)\/(heartbeat|complete|fail|cancel|retry)$/.exec(p);
    if (jobActionMatch && m === 'POST') {
      const id = decodeURIComponent(jobActionMatch[1]);
      const action = jobActionMatch[2];
      if (action === 'heartbeat') return jobHeartbeatPost(event({ id }));
      if (action === 'complete') return jobCompletePost(event({ id }));
      if (action === 'fail') return jobFailPost(event({ id }));
      if (action === 'cancel') return jobCancelPost(event({ id }));
      if (action === 'retry') return jobRetryPost(event({ id }));
    }
    const jobDetailMatch = /^\/api\/jobs\/([^/]+)$/.exec(p);
    if (jobDetailMatch && m === 'GET') {
      return jobDetailGet(event({ id: decodeURIComponent(jobDetailMatch[1]) }));
    }

    if (p === '/api/subscriptions' && m === 'GET') return subsGet(event());
    if (p === '/api/subscriptions' && m === 'POST') return subsPost(event());
    const subMatch = /^\/api\/subscriptions\/([^/]+)$/.exec(p);
    if (subMatch) {
      const id = decodeURIComponent(subMatch[1]);
      if (m === 'PATCH') return subPatch(event({ id }));
      if (m === 'DELETE') return subDelete(event({ id }));
    }

    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found.' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: dispatch,
  });
  activeServers.push(server);

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    adminKey,
    telemetryOnlyKey,
    workerKey,
    allNonAdminKey,
    dataDir,
  };
};

const makeIsolatedCliEnv = async (extra: Record<string, string | undefined> = {}) => {
  const home = await mkdtemp(join(tmpdir(), 'forge-cli-home-'));
  tempDirs.push(home);
  return {
    ...process.env,
    HOME: home,
    FORGE_CONFIG_DIR: join(home, 'config'),
    FORGE_DATA_DIR: join(home, 'data'),
    TOKEN_TRACKER_CONFIG_DIR: undefined,
    TOKEN_TRACKER_DATA_DIR: undefined,
    FORGE_URL: undefined,
    FORGE_API_KEY: undefined,
    FORGE_MACHINE_ID: undefined,
    ANTIGRAVITY_HOME: join(home, 'antigravity'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    GROK_HOME: join(home, '.grok'),
    MUSE_HOME: join(home, '.muse'),
    ...extra,
  };
};

const runCli = async (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
  const env = await makeIsolatedCliEnv(extraEnv);
  const child = Bun.spawn([process.execPath, resolve('src/cli/run.ts'), ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

afterEach(async () => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop(true);
  }
  closeForgeStore();
  closeAuthStore();
  if (originalForgeDataDir === undefined) delete process.env.FORGE_DATA_DIR;
  else process.env.FORGE_DATA_DIR = originalForgeDataDir;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Forge CLI M5 integration', () => {
  test('missing URL/API key and invalid API key exit 1 on stderr with empty stdout and zero secret leaks', async () => {
    const missingUrl = await runCli(['queue', 'list']);
    expect(missingUrl.code).toBe(1);
    expect(missingUrl.stdout).toBe('');
    expect(missingUrl.stderr).toContain('Missing Forge URL');
    expect(missingUrl.stderr).not.toContain('/$bunfs/');
    expect(missingUrl.stderr).not.toContain('at <anonymous>');

    const { baseUrl } = await startTestForgeServer();
    const missingKey = await runCli(['queue', 'list', '--url', baseUrl]);
    expect(missingKey.code).toBe(1);
    expect(missingKey.stdout).toBe('');
    expect(missingKey.stderr).toContain('Missing Forge API key');
    expect(missingKey.stderr).not.toContain('at <anonymous>');

    const bogusKey = 'frg_live_invalid_secret_token_should_not_echo';
    const invalidAuth = await runCli(['queue', 'list', '--url', baseUrl, '--api-key', bogusKey]);
    expect(invalidAuth.code).toBe(1);
    expect(invalidAuth.stdout).toBe('');
    expect(invalidAuth.stderr).toContain('UNAUTHORIZED');
    expect(invalidAuth.stderr).not.toContain(bogusKey);
    expect(invalidAuth.stderr).not.toContain('at <anonymous>');
  }, 20_000);

  test('forge agent start --once sends real OS telemetry and degrades cleanly on telemetry:write-only key', async () => {
    const { baseUrl, adminKey, telemetryOnlyKey } = await startTestForgeServer();

    const fullRun = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--machine-id',
      'agent-host-1',
      '--display-name',
      'Linux Devbox',
      '--tags',
      'linux,gpu',
      '--max-concurrency',
      '6',
      '--sample-ms',
      '60',
      '--once',
      '--json',
    ]);
    expect(fullRun.code, fullRun.stderr).toBe(0);
    const fullPayload = JSON.parse(fullRun.stdout) as {
      machine: { id: string; displayName: string; cpuCores: number; memoryTotalBytes: number; tags: string[] };
    };
    expect(fullPayload.machine.id).toBe('agent-host-1');
    expect(fullPayload.machine.displayName).toBe('Linux Devbox');
    expect(fullPayload.machine.cpuCores).toBeGreaterThan(0);
    expect(fullPayload.machine.memoryTotalBytes).toBeGreaterThan(0);
    expect(fullPayload.machine.tags).toEqual(['linux', 'gpu']);

    const store = getForgeStore();
    const storageList = store.listStorage({});
    expect(storageList.summary.volumeCount).toBeGreaterThanOrEqual(1);

    // Scope fallback: telemetry:write-only key should drop storage/workloads with warning and still succeed!
    const limitedRun = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      telemetryOnlyKey,
      '--machine-id',
      'agent-host-limited',
      '--sample-ms',
      '60',
      '--once',
      '--json',
    ]);
    expect(limitedRun.code, limitedRun.stderr).toBe(0);
    expect(limitedRun.stderr).toContain('storage:write');
    const limitedPayload = JSON.parse(limitedRun.stdout) as { machine: { id: string } };
    expect(limitedPayload.machine.id).toBe('agent-host-limited');
  }, 20_000);

  test('queue submit/list/cancel/retry and worker start --once execute safe allowlisted jobs and reject unsafe types', async () => {
    const { baseUrl, adminKey, workerKey } = await startTestForgeServer();

    // Register worker machine first
    const reg = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'worker-box-1',
      '--tags',
      'linux,ci',
      '--sample-ms',
      '50',
      '--once',
    ]);
    expect(reg.code, reg.stderr).toBe(0);

    // Empty queue exits 0
    const emptyWorker = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'worker-box-1',
      '--once',
      '--json',
    ]);
    expect(emptyWorker.code, emptyWorker.stderr).toBe(0);
    expect(JSON.parse(emptyWorker.stdout)).toEqual({ claimed: false, job: null });

    // Submit echo job
    const echoSubmit = await runCli([
      'queue',
      'submit',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--title',
      'Echo greeting',
      '--type',
      'echo',
      '--priority',
      '85',
      '--tags',
      'linux',
      '--machine',
      'worker-box-1',
      '--payload',
      '{"hello":"forge"}',
      '--json',
    ]);
    expect(echoSubmit.code, echoSubmit.stderr).toBe(0);
    const echoJob = (JSON.parse(echoSubmit.stdout) as { job: { id: string; status: string } }).job;
    expect(echoJob.status).toBe('queued');

    // List jobs
    const listed = await runCli(['queue', 'list', '--url', baseUrl, '--api-key', workerKey, '--json']);
    expect(listed.code, listed.stderr).toBe(0);
    expect((JSON.parse(listed.stdout) as { total: number }).total).toBe(1);

    // Worker claims and completes echo job
    const runEcho = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'worker-box-1',
      '--once',
      '--json',
    ]);
    expect(runEcho.code, runEcho.stderr).toBe(0);
    const echoRes = JSON.parse(runEcho.stdout) as {
      claimed: boolean;
      outcome: string;
      job: { status: string; result: { ok: boolean; type: string; payload: { hello: string } } };
    };
    expect(echoRes.claimed).toBe(true);
    expect(echoRes.outcome).toBe('completed');
    expect(echoRes.job.status).toBe('completed');
    expect(echoRes.job.result.payload).toEqual({ hello: 'forge' });

    // Submit token-sync (no connection.json -> completes cleanly with skipped: true, zero host ~/.gemini access)
    const syncSubmit = await runCli([
      'queue',
      'submit',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--title',
      'Token sync check',
      '--type',
      'token-sync',
      '--json',
    ]);
    expect(syncSubmit.code, syncSubmit.stderr).toBe(0);
    const runSync = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'worker-box-1',
      '--once',
      '--json',
    ]);
    expect(runSync.code, runSync.stderr).toBe(0);
    const syncRes = JSON.parse(runSync.stdout) as {
      outcome: string;
      job: { status: string; result: { skipped: boolean; synced: boolean } };
    };
    expect(syncRes.outcome).toBe('completed');
    expect(syncRes.job.result.skipped).toBe(true);
    expect(syncRes.job.result.synced).toBe(false);

    // Submit unsupported/unsafe job type -> MUST NOT execute shell, MUST fail with retryable: false
    const pwnMarker = join(tmpdir(), `forge-rce-check-${crypto.randomUUID()}`);
    const unsafeSubmit = await runCli([
      'queue',
      'submit',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--title',
      'Unsafe shell attempt',
      '--type',
      'shell',
      '--payload',
      JSON.stringify({ cmd: `touch ${pwnMarker}` }),
      '--json',
    ]);
    expect(unsafeSubmit.code, unsafeSubmit.stderr).toBe(0);
    const unsafeJobId = (JSON.parse(unsafeSubmit.stdout) as { job: { id: string } }).job.id;

    const runUnsafe = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'worker-box-1',
      '--once',
      '--json',
    ]);
    expect(runUnsafe.code, runUnsafe.stderr).toBe(0);
    const unsafeRes = JSON.parse(runUnsafe.stdout) as {
      outcome: string;
      job: { status: string; errorMessage: string };
    };
    expect(unsafeRes.outcome).toBe('failed');
    expect(unsafeRes.job.status).toBe('failed');
    expect(unsafeRes.job.errorMessage).toContain('Unsupported job type');
    expect(existsSync(pwnMarker)).toBe(false);

    // Retry failed job using --id flag, then cancel using positional <id>
    const retried = await runCli([
      'queue',
      'retry',
      '--id',
      unsafeJobId,
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--json',
    ]);
    expect(retried.code, retried.stderr).toBe(0);
    expect((JSON.parse(retried.stdout) as { job: { status: string } }).job.status).toBe('queued');

    const cancelled = await runCli([
      'queue',
      'cancel',
      unsafeJobId,
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--reason',
      'Operator cancelled unsafe test job',
      '--json',
    ]);
    expect(cancelled.code, cancelled.stderr).toBe(0);
    expect((JSON.parse(cancelled.stdout) as { job: { status: string } }).job.status).toBe('cancelled');
  }, 40_000);

  test('forge worker start drains in-flight job cleanly and exits 0 on SIGTERM', async () => {
    const { baseUrl, workerKey } = await startTestForgeServer();

    const reg = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'drain-box-1',
      '--sample-ms',
      '50',
      '--once',
    ]);
    expect(reg.code, reg.stderr).toBe(0);

    const submit = await runCli([
      'queue',
      'submit',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--title',
      'Delayed echo for drain test',
      '--type',
      'echo',
      '--payload',
      '{"delayMs":400,"tag":"drain"}',
      '--json',
    ]);
    expect(submit.code, submit.stderr).toBe(0);
    const jobId = (JSON.parse(submit.stdout) as { job: { id: string } }).job.id;

    const env = await makeIsolatedCliEnv();
    const child = Bun.spawn(
      [
        process.execPath,
        resolve('src/cli/run.ts'),
        'worker',
        'start',
        '--url',
        baseUrl,
        '--api-key',
        workerKey,
        '--machine-id',
        'drain-box-1',
        '--interval',
        '1',
        '--json',
      ],
      { env, stdout: 'pipe', stderr: 'pipe' },
    );

    const fetchJobStatus = async () => {
      const res = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${workerKey}` },
      });
      const body = (await res.json()) as { job: { status: string } };
      return body.job.status;
    };

    // Wait until the job enters running/leased state before sending SIGTERM
    for (let i = 0; i < 120; i++) {
      const status = await fetchJobStatus();
      if (status === 'running' || status === 'leased') break;
      await Bun.sleep(25);
    }

    child.kill('SIGTERM');
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(code, stderr).toBe(0);
    expect(await fetchJobStatus()).toBe('completed');
    expect(stdout).toContain('"outcome":"completed"');
  }, 20_000);

  test('forge worker handles 409 STALE_LEASE without calling /complete or crashing', async () => {
    let completeCalled = false;
    const mockServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/api/jobs/claim') {
          return Response.json({
            job: {
              id: 'stale-job-1',
              title: 'Stale job',
              type: 'echo',
              status: 'leased',
              priority: 50,
              requiredTags: [],
              requiredHarness: null,
              targetMachineId: null,
              assignedMachineId: 'box-stale',
              assignedWorkerId: 'w-1',
              leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              leaseToken: 'tok-stale',
              attempts: 1,
              maxRetries: 3,
              payload: { delayMs: 500 },
              result: null,
              errorMessage: null,
              progressPercent: null,
              progressMessage: null,
              scheduledFor: null,
              createdAt: new Date().toISOString(),
              startedAt: new Date().toISOString(),
              completedAt: null,
              updatedAt: new Date().toISOString(),
            },
          });
        }
        if (url.pathname === '/api/jobs/stale-job-1/heartbeat') {
          return Response.json(
            { error: { code: 'STALE_LEASE', message: 'Lease expired or cancelled.' } },
            { status: 409 },
          );
        }
        if (url.pathname === '/api/jobs/stale-job-1/complete') {
          completeCalled = true;
          return Response.json({ ok: true });
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
      },
    });
    activeServers.push(mockServer);

    const run = await runCli([
      'worker',
      'start',
      '--url',
      `http://127.0.0.1:${mockServer.port}`,
      '--api-key',
      'frg_live_mock_key_for_stale_lease_test',
      '--machine-id',
      'box-stale',
      '--once',
      '--json',
    ]);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      claimed: true,
      outcome: 'stale_lease',
      job: null,
      jobId: 'stale-job-1',
    });
    expect(completeCalled).toBe(false);
  }, 20_000);

  test('forge subs add -> report -> list -> delete end-to-end', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();

    const added = await runCli([
      'subs',
      'add',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--provider',
      'anthropic',
      '--plan',
      'Claude Max',
      '--account',
      'Work',
      '--harness',
      'claude',
      '--cycle',
      'rolling_5h',
      '--unit',
      'usd',
      '--limit',
      '45',
      '--price',
      '200',
      '--secondary-label',
      'Weekly',
      '--secondary-window-seconds',
      '604800',
      '--secondary-limit',
      '250',
      '--json',
    ]);
    expect(added.code, added.stderr).toBe(0);
    const createdSub = (JSON.parse(added.stdout) as { subscription: { id: string } }).subscription;
    expect(createdSub.id).toBeTruthy();

    const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const reported = await runCli([
      'subs',
      'report',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--id',
      createdSub.id,
      '--provider',
      'anthropic',
      '--harness',
      'claude',
      '--primary-used',
      '36',
      '--primary-limit',
      '45',
      '--primary-reset-at',
      resetAt,
      '--secondary-used',
      '150',
      '--secondary-limit',
      '250',
      '--json',
    ]);
    expect(reported.code, reported.stderr).toBe(0);
    expect((JSON.parse(reported.stdout) as { updatedCount: number }).updatedCount).toBe(1);

    const listedText = await runCli(['subs', 'list', '--url', baseUrl, '--api-key', adminKey]);
    expect(listedText.code, listedText.stderr).toBe(0);
    expect(listedText.stdout).toContain('Claude Max [Work]');
    expect(listedText.stdout).toContain('[████████░░]');
    expect(listedText.stdout).toContain('80% used');
    expect(listedText.stdout).toContain('20% left');
    expect(listedText.stdout).toContain('resets in');

    const deleted = await runCli([
      'subs',
      'delete',
      '--id',
      createdSub.id,
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--json',
    ]);
    expect(deleted.code, deleted.stderr).toBe(0);
    expect(JSON.parse(deleted.stdout)).toEqual({ deleted: true });

    const listedEmpty = await runCli(['subs', 'list', '--url', baseUrl, '--api-key', adminKey]);
    expect(listedEmpty.code, listedEmpty.stderr).toBe(0);
    expect(listedEmpty.stdout).toContain('No active subscriptions configured.');
  }, 20_000);

  test('forge seed populates fleet via HTTP APIs and is idempotent across re-runs', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();

    const first = await runCli(['seed', '--url', baseUrl, '--api-key', adminKey, '--json']);
    expect(first.code, first.stderr).toBe(0);
    const firstSummary = JSON.parse(first.stdout) as {
      machines: number;
      heartbeatsSent: number;
      workloadsUpserted: number;
      jobsCreated: number;
      jobsSkipped: number;
      subscriptionsCreated: number;
      subscriptionsUpdated: number;
    };
    expect(firstSummary.machines).toBe(4);
    expect(firstSummary.heartbeatsSent).toBe(12);
    expect(firstSummary.workloadsUpserted).toBe(5);
    expect(firstSummary.jobsCreated).toBe(8);
    expect(firstSummary.jobsSkipped).toBe(0);
    expect(firstSummary.subscriptionsCreated).toBe(4);
    expect(firstSummary.subscriptionsUpdated).toBe(0);

    const store = getForgeStore();
    const machines = store.listMachines({});
    expect(machines.summary.total).toBe(4);
    expect(machines.summary.busy).toBeGreaterThanOrEqual(2);
    expect(machines.summary.idle).toBe(1);
    expect(machines.summary.degraded).toBe(1);
    expect(machines.summary.storageWarnings).toBeGreaterThanOrEqual(1);
    expect(machines.summary.storageCriticals).toBeGreaterThanOrEqual(1);

    const queueStats = store.getQueueStats('24h');
    expect(queueStats.counts.queued).toBe(4);
    expect(queueStats.counts.running).toBe(1);
    expect(queueStats.counts.completed).toBe(2);
    expect(queueStats.counts.failed).toBe(1);
    expect(queueStats.priorityLanes).toEqual({ critical: 1, high: 1, normal: 1, low: 1 });

    // Second run must be idempotent (zero duplicate machines/workloads/jobs/subscriptions)
    const second = await runCli(['seed', '--url', baseUrl, '--api-key', adminKey, '--json']);
    expect(second.code, second.stderr).toBe(0);
    const secondSummary = JSON.parse(second.stdout) as typeof firstSummary;
    expect(secondSummary.jobsCreated).toBe(0);
    expect(secondSummary.jobsSkipped).toBe(8);
    expect(secondSummary.subscriptionsCreated).toBe(0);
    expect(secondSummary.subscriptionsUpdated).toBe(4);

    expect(store.listMachines({}).summary.total).toBe(4);
    expect(store.listSubscriptions({ includeDisabled: true }).subscriptions.length).toBe(4);
    expect(store.listJobs({ page: 1, limit: 200 }).total).toBe(8);
  }, 30_000);

  test('CliFailure validation, URL query/hash, secondary window range, and 404 errors write only to stderr', async () => {
    expect(() => normalizeForgeUrl('http://127.0.0.1:8787/?foo=bar')).toThrow('query string or fragment');
    expect(() => normalizeForgeUrl('https://forge.example.com/#section')).toThrow('query string or fragment');
    expect(normalizeForgeUrl('https://forge.example.com///')).toBe('https://forge.example.com');

    const { baseUrl, adminKey } = await startTestForgeServer();

    const cases: Array<{ name: string; args: string[]; expectedStderr: string }> = [
      {
        name: 'invalid --payload JSON',
        args: [
          'queue',
          'submit',
          '--url',
          baseUrl,
          '--api-key',
          adminKey,
          '--title',
          'Bad JSON',
          '--type',
          'echo',
          '--payload',
          '{bad',
        ],
        expectedStderr: '--payload must be valid JSON',
      },
      {
        name: 'negative --limit on subs add',
        args: [
          'subs',
          'add',
          '--url',
          baseUrl,
          '--api-key',
          adminKey,
          '--provider',
          'anthropic',
          '--plan',
          'Bad Plan',
          '--harness',
          'claude',
          '--limit',
          '-5',
        ],
        expectedStderr: '--limit must be a positive number',
      },
      {
        name: 'out-of-range --secondary-window-seconds 0',
        args: [
          'subs',
          'add',
          '--url',
          baseUrl,
          '--api-key',
          adminKey,
          '--provider',
          'anthropic',
          '--plan',
          'Bad Secondary Window',
          '--harness',
          'claude',
          '--limit',
          '50',
          '--secondary-window-seconds',
          '0',
          '--secondary-limit',
          '200',
        ],
        expectedStderr: '--secondary-window-seconds must be between 1 and 31622400',
      },
      {
        name: '404 delete missing subscription',
        args: ['subs', 'delete', 'does-not-exist-sub-id', '--url', baseUrl, '--api-key', adminKey],
        expectedStderr: 'HTTP 404',
      },
      {
        name: 'URL with query string',
        args: ['queue', 'list', '--url', `${baseUrl}/?token=abc`, '--api-key', adminKey],
        expectedStderr: 'query string or fragment',
      },
      {
        name: 'URL with fragment',
        args: ['queue', 'list', '--url', `${baseUrl}/#frag`, '--api-key', adminKey],
        expectedStderr: 'query string or fragment',
      },
    ];

    for (const testCase of cases) {
      const res = await runCli(testCase.args);
      expect(res.code, `${testCase.name}: expected exit 1`).toBe(1);
      expect(res.stdout, `${testCase.name}: stdout must be empty`).toBe('');
      expect(res.stderr, `${testCase.name}: stderr must contain message`).toContain(testCase.expectedStderr);
      expect(res.stderr, `${testCase.name}: stderr must not leak bunfs stack`).not.toContain('/$bunfs/');
      expect(res.stderr, `${testCase.name}: stderr must not leak stack trace`).not.toContain('at <anonymous>');
    }
  }, 30_000);

  test('worker handles transient HTTP 500 on /complete and /fail cleanly in --once mode and survives in daemon mode', async () => {
    const makeClaimedJob = (id: string, type: string, payload: Record<string, unknown> = {}) => ({
      id,
      title: `Job ${id}`,
      type,
      status: 'leased',
      priority: 50,
      requiredTags: [],
      requiredHarness: null,
      targetMachineId: null,
      assignedMachineId: 'box-500',
      assignedWorkerId: 'w-500',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      leaseToken: `tok-${id}`,
      attempts: 1,
      maxRetries: 3,
      payload,
      result: null,
      errorMessage: null,
      progressPercent: null,
      progressMessage: null,
      scheduledFor: null,
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
      updatedAt: new Date().toISOString(),
    });

    const queue: Array<ReturnType<typeof makeClaimedJob>> = [
      makeClaimedJob('once-complete-500', 'echo', { ok: true }),
      makeClaimedJob('once-unsupported-fail-500', 'unsupported-type', {}),
      makeClaimedJob('once-builtin-fail-500', 'token-sync', { requireConnection: true }),
      makeClaimedJob('daemon-complete-500', 'echo', { step: 1 }),
      makeClaimedJob('daemon-fail-500', 'unsupported-type', { step: 2 }),
      makeClaimedJob('daemon-ok-job', 'echo', { step: 3 }),
    ];
    let daemonOkCompleted = false;

    const mockServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/api/jobs/claim') {
          const next = queue.shift() ?? null;
          return Response.json({ job: next });
        }
        const hbMatch = /^\/api\/jobs\/([^/]+)\/heartbeat$/.exec(url.pathname);
        if (hbMatch) {
          return Response.json({ job: { ...makeClaimedJob(hbMatch[1], 'echo'), status: 'running' } });
        }
        const completeMatch = /^\/api\/jobs\/([^/]+)\/complete$/.exec(url.pathname);
        if (completeMatch) {
          const id = completeMatch[1];
          if (id === 'once-complete-500' || id === 'daemon-complete-500') {
            return Response.json(
              { error: { code: 'INTERNAL', message: 'Transient DB busy on complete' } },
              { status: 500 },
            );
          }
          if (id === 'daemon-ok-job') daemonOkCompleted = true;
          return Response.json({ job: { ...makeClaimedJob(id, 'echo'), status: 'completed' } });
        }
        const failMatch = /^\/api\/jobs\/([^/]+)\/fail$/.exec(url.pathname);
        if (failMatch) {
          return Response.json({ error: { code: 'INTERNAL', message: 'Transient DB busy on fail' } }, { status: 500 });
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
      },
    });
    activeServers.push(mockServer);

    const mockUrl = `http://127.0.0.1:${mockServer.port}`;
    const mockKey = 'frg_live_mock_key_for_500_recovery_test';

    // 1. --once mode: transient 500 on /complete -> clean CliFailure on stderr, empty stdout, exit 1
    const onceComplete = await runCli([
      'worker',
      'start',
      '--url',
      mockUrl,
      '--api-key',
      mockKey,
      '--machine-id',
      'box-500',
      '--once',
      '--json',
    ]);
    expect(onceComplete.code).toBe(1);
    expect(onceComplete.stdout).toBe('');
    expect(onceComplete.stderr).toContain('HTTP 500 (INTERNAL): Transient DB busy on complete');
    expect(onceComplete.stderr).not.toContain('at <anonymous>');

    // 2. --once mode: transient 500 on unsupported-type /fail -> clean CliFailure on stderr, empty stdout, exit 1
    const onceUnsupportedFail = await runCli([
      'worker',
      'start',
      '--url',
      mockUrl,
      '--api-key',
      mockKey,
      '--machine-id',
      'box-500',
      '--once',
      '--json',
    ]);
    expect(onceUnsupportedFail.code).toBe(1);
    expect(onceUnsupportedFail.stdout).toBe('');
    expect(onceUnsupportedFail.stderr).toContain('HTTP 500 (INTERNAL): Transient DB busy on fail');
    expect(onceUnsupportedFail.stderr).not.toContain('at <anonymous>');

    // 3. --once mode: transient 500 on built-in /fail -> clean CliFailure on stderr, empty stdout, exit 1
    const onceBuiltinFail = await runCli([
      'worker',
      'start',
      '--url',
      mockUrl,
      '--api-key',
      mockKey,
      '--machine-id',
      'box-500',
      '--once',
      '--json',
    ]);
    expect(onceBuiltinFail.code).toBe(1);
    expect(onceBuiltinFail.stdout).toBe('');
    expect(onceBuiltinFail.stderr).toContain('HTTP 500 (INTERNAL): Transient DB busy on fail');
    expect(onceBuiltinFail.stderr).not.toContain('at <anonymous>');

    // 4. Daemon mode: survives HTTP 500 on BOTH /complete and /fail, then claims & completes daemon-ok-job
    const env = await makeIsolatedCliEnv();
    const child = Bun.spawn(
      [
        process.execPath,
        resolve('src/cli/run.ts'),
        'worker',
        'start',
        '--url',
        mockUrl,
        '--api-key',
        mockKey,
        '--machine-id',
        'box-500',
        '--interval',
        '1',
        '--json',
      ],
      { env, stdout: 'pipe', stderr: 'pipe' },
    );

    for (let i = 0; i < 200 && !daemonOkCompleted; i++) {
      await Bun.sleep(50);
    }
    expect(daemonOkCompleted).toBe(true);

    child.kill('SIGTERM');
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(code, stderr).toBe(0);
    expect(stderr).toContain('Worker poll error: HTTP 500 (INTERNAL): Transient DB busy on complete');
    expect(stderr).toContain('Worker poll error: HTTP 500 (INTERNAL): Transient DB busy on fail');
    expect(stdout).toContain('"jobId":"daemon-ok-job"');
    expect(stdout).toContain('"outcome":"completed"');
  }, 30_000);

  test('forge agent start supports ergonomic --name, --slots, --include-storage aliases and --no-storage', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();

    const aliasRun = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--machine-id',
      'agent-alias-1',
      '--name',
      'Alias Agent Box',
      '--tags',
      'linux,alias',
      '--slots',
      '4',
      '--include-storage',
      '--sample-ms',
      '50',
      '--once',
      '--json',
    ]);
    expect(aliasRun.code, aliasRun.stderr).toBe(0);
    const aliasPayload = JSON.parse(aliasRun.stdout) as {
      machine: { id: string; displayName: string; maxConcurrency: number; tags: string[] };
    };
    expect(aliasPayload.machine.id).toBe('agent-alias-1');
    expect(aliasPayload.machine.displayName).toBe('Alias Agent Box');
    expect(aliasPayload.machine.maxConcurrency).toBe(4);
    expect(aliasPayload.machine.tags).toEqual(['linux', 'alias']);

    const store = getForgeStore();
    expect(store.listStorage({ machine: 'agent-alias-1' }).summary.volumeCount).toBeGreaterThanOrEqual(1);

    // --no-storage must still omit storage volumes
    const noStorageRun = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--machine-id',
      'agent-no-storage',
      '--name',
      'No Storage Box',
      '--no-storage',
      '--sample-ms',
      '50',
      '--once',
      '--json',
    ]);
    expect(noStorageRun.code, noStorageRun.stderr).toBe(0);
    expect(store.listStorage({ machine: 'agent-no-storage' }).summary.volumeCount).toBe(0);

    // Out-of-bounds --slots 0 rejected cleanly
    const badSlots = await runCli([
      'agent',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--slots',
      '0',
      '--once',
    ]);
    expect(badSlots.code).toBe(1);
    expect(badSlots.stdout).toBe('');
    expect(badSlots.stderr).toContain('between 1 and 1024');
  }, 20_000);

  test('forge worker start --once auto-registers unregistered machine on 404 and fails clearly if key lacks telemetry:write', async () => {
    const { baseUrl, workerKey } = await startTestForgeServer();
    const authStore = getAuthStore();
    const workerOnlyKey = authStore.createApiKey({
      name: 'Jobs Worker Only Key',
      scopes: ['jobs:worker'],
    }).secretKey;

    const submit = await runCli([
      'queue',
      'submit',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--title',
      'Auto-Reg Echo Job',
      '--type',
      'echo',
      '--tags',
      'auto-reg',
      '--harness',
      'claude',
      '--payload',
      '{"bootstrapped":true}',
      '--json',
    ]);
    expect(submit.code, submit.stderr).toBe(0);

    // Worker runs directly on fresh unregistered machine -> auto-registers via /api/agent/heartbeat and completes job!
    const workerRun = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerKey,
      '--machine-id',
      'auto-reg-worker-1',
      '--tags',
      'linux,auto-reg',
      '--harnesses',
      'claude',
      '--once',
      '--json',
    ]);
    expect(workerRun.code, workerRun.stderr).toBe(0);
    const workerRes = JSON.parse(workerRun.stdout) as {
      claimed: boolean;
      outcome: string;
      job: { status: string; result: { payload: { bootstrapped: boolean } } };
    };
    expect(workerRes.claimed).toBe(true);
    expect(workerRes.outcome).toBe('completed');
    expect(workerRes.job.status).toBe('completed');
    expect(workerRes.job.result.payload).toEqual({ bootstrapped: true });

    const store = getForgeStore();
    const machineDetail = store.getMachineDetail('auto-reg-worker-1', '1h');
    expect(machineDetail.machine.id).toBe('auto-reg-worker-1');
    expect(machineDetail.machine.tags).toEqual(['linux', 'auto-reg']);
    expect(machineDetail.machine.harnesses).toContain('claude');

    // Without telemetry:write scope, auto-registration fails with actionable error mentioning forge agent start
    const unregFail = await runCli([
      'worker',
      'start',
      '--url',
      baseUrl,
      '--api-key',
      workerOnlyKey,
      '--machine-id',
      'unregistered-no-scope-box',
      '--once',
      '--json',
    ]);
    expect(unregFail.code).toBe(1);
    expect(unregFail.stdout).toBe('');
    expect(unregFail.stderr).toContain('Machine "unregistered-no-scope-box" is not registered on the Forge server');
    expect(unregFail.stderr).toContain('INSUFFICIENT_SCOPE');
    expect(unregFail.stderr).toContain('forge agent start');
  }, 20_000);

  test('forge subs report supports ergonomic --used, --limit, and --reset-at aliases', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();

    const added = await runCli([
      'subs',
      'add',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--provider',
      'anthropic',
      '--plan',
      'Claude Max Alias Test',
      '--harness',
      'claude',
      '--cycle',
      'rolling_5h',
      '--unit',
      'percent',
      '--limit',
      '100',
      '--price',
      '200',
      '--json',
    ]);
    expect(added.code, added.stderr).toBe(0);

    const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const reported = await runCli([
      'subs',
      'report',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--provider',
      'anthropic',
      '--harness',
      'claude',
      '--used',
      '62',
      '--limit',
      '100',
      '--reset-at',
      resetAt,
      '--json',
    ]);
    expect(reported.code, reported.stderr).toBe(0);
    const payload = JSON.parse(reported.stdout) as {
      updatedCount: number;
      subscriptions: Array<{ primaryWindow: { used: number; limit: number; resetAt: string } }>;
    };
    expect(payload.updatedCount).toBe(1);
    expect(payload.subscriptions[0]?.primaryWindow.used).toBe(62);
    expect(payload.subscriptions[0]?.primaryWindow.limit).toBe(100);
    expect(payload.subscriptions[0]?.primaryWindow.resetAt).toBe(resetAt);

    // Passing both --primary-used and --used must fail cleanly
    const conflict = await runCli([
      'subs',
      'report',
      '--url',
      baseUrl,
      '--api-key',
      adminKey,
      '--provider',
      'anthropic',
      '--harness',
      'claude',
      '--primary-used',
      '10',
      '--used',
      '20',
    ]);
    expect(conflict.code).toBe(1);
  }, 20_000);

  test('forge seed upfront admin scope preflight fails cleanly with zero DB debris (U1)', async () => {
    const { baseUrl, telemetryOnlyKey, allNonAdminKey } = await startTestForgeServer();

    for (const key of [telemetryOnlyKey, allNonAdminKey]) {
      const result = await runCli(['seed', '--url', baseUrl, '--api-key', key]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('admin');
      expect(result.stderr).toContain('INSUFFICIENT_SCOPE');

      const store = getForgeStore();
      expect(store.listMachines({}).machines).toHaveLength(0);
      expect(store.listStorage({}).summary.volumeCount).toBe(0);
      expect(store.listWorkloads({ page: 1, limit: 200 }).total).toBe(0);
      expect(store.listJobs({ page: 1, limit: 200 }).total).toBe(0);
      expect(store.listSubscriptions({ includeDisabled: true }).subscriptions).toHaveLength(0);
    }
  }, 30_000);

  test('forge seed does not hijack or lease pre-existing high-priority user jobs (U5)', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();

    const userJob = getForgeStore().enqueueJob(
      {
        title: 'Pre-existing User Critical Job',
        type: 'noop',
        priority: 100,
        payload: { critical: true },
        maxRetries: 3,
      },
      'user:operator',
    );

    const seeded = await runCli(['seed', '--url', baseUrl, '--api-key', adminKey, '--json']);
    expect(seeded.code, seeded.stderr).toBe(0);

    const after = getForgeStore().getJobDetail(userJob.id).job;
    expect(after.status).toBe('queued');
    expect(after.attempts).toBe(0);
    expect(after.assignedMachineId).toBeNull();
    expect(after.assignedWorkerId).toBeNull();
  }, 30_000);

  test('forge seed paginates beyond 200 queued jobs to protect user jobs and preserve idempotency (U5-REM)', async () => {
    const { baseUrl, adminKey } = await startTestForgeServer();
    const store = getForgeStore();

    for (let i = 0; i < 200; i++) {
      store.enqueueJob(
        {
          title: `Unrelated Priority-100 Job #${i + 1}`,
          type: 'noop',
          priority: 100,
          requiredTags: ['unrelated-only'],
          payload: { index: i + 1 },
          maxRetries: 1,
        },
        'user:operator',
      );
    }

    const victimJob = store.enqueueJob(
      {
        title: 'Eligible Priority-99 User Job Past Page 1',
        type: 'noop',
        priority: 99,
        requiredTags: [],
        targetMachineId: null,
        payload: { critical: true },
        maxRetries: 1,
      },
      'user:operator',
    );

    const first = await runCli(['seed', '--url', baseUrl, '--api-key', adminKey, '--json']);
    expect(first.code, first.stderr).toBe(0);
    const firstSummary = JSON.parse(first.stdout) as { jobsCreated: number; jobsSkipped: number };
    expect(firstSummary.jobsCreated).toBe(8);
    expect(firstSummary.jobsSkipped).toBe(0);

    const victimAfterFirst = store.getJobDetail(victimJob.id).job;
    expect(victimAfterFirst.status).toBe('queued');
    expect(victimAfterFirst.attempts).toBe(0);
    expect(victimAfterFirst.assignedMachineId).toBeNull();
    expect(victimAfterFirst.assignedWorkerId).toBeNull();

    const second = await runCli(['seed', '--url', baseUrl, '--api-key', adminKey, '--json']);
    expect(second.code, second.stderr).toBe(0);
    const secondSummary = JSON.parse(second.stdout) as { jobsCreated: number; jobsSkipped: number };
    expect(secondSummary.jobsCreated).toBe(0);
    expect(secondSummary.jobsSkipped).toBe(8);

    const victimAfterSecond = store.getJobDetail(victimJob.id).job;
    expect(victimAfterSecond.status).toBe('queued');
    expect(victimAfterSecond.attempts).toBe(0);
    expect(victimAfterSecond.assignedMachineId).toBeNull();
    expect(victimAfterSecond.assignedWorkerId).toBeNull();
    expect(store.listJobs({ page: 1, limit: 200 }).total).toBe(209);
  }, 30_000);
});
