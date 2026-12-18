import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ForgeApiKeyPrincipal } from '../../src/app';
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
  test('missing URL/API key and invalid API key exit non-zero without leaking secret', async () => {
    const missingUrl = await runCli(['queue', 'list']);
    expect(missingUrl.code).not.toBe(0);
    expect(missingUrl.stdout + missingUrl.stderr).toContain('Missing Forge URL');

    const { baseUrl } = await startTestForgeServer();
    const missingKey = await runCli(['queue', 'list', '--url', baseUrl]);
    expect(missingKey.code).not.toBe(0);
    expect(missingKey.stdout + missingKey.stderr).toContain('Missing Forge API key');

    const bogusKey = 'frg_live_invalid_secret_token_should_not_echo';
    const invalidAuth = await runCli(['queue', 'list', '--url', baseUrl, '--api-key', bogusKey]);
    expect(invalidAuth.code).not.toBe(0);
    expect(invalidAuth.stdout + invalidAuth.stderr).toContain('UNAUTHORIZED');
    expect(invalidAuth.stdout + invalidAuth.stderr).not.toContain(bogusKey);
  });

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
  });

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
  }, 20_000);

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
  });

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
  });
});
