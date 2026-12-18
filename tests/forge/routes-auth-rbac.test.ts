import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForgeApiKeyPrincipal, ForgeAuthSession, ForgeAuthUser, ForgeUserRole } from '../../src/app';
import { closeAuthStore } from '../../src/lib/server/forge/auth-store';
import { closeForgeStore, handleForgeHealthRequest as healthGet } from '../../src/lib/server/forge/runtime';
import { POST as agentHeartbeatPost } from '../../src/routes/api/agent/heartbeat/+server';
import { POST as agentStoragePost } from '../../src/routes/api/agent/storage/+server';
import { POST as agentSubscriptionsPost } from '../../src/routes/api/agent/subscriptions/+server';
import { POST as agentWorkloadsPost } from '../../src/routes/api/agent/workloads/+server';
import { GET as machinesGet } from '../../src/routes/api/machines/+server';
import {
  DELETE as machineDelete,
  GET as machineDetailGet,
  PATCH as machinePatch,
} from '../../src/routes/api/machines/[id]/+server';
import { GET as workloadsGet, POST as workloadsPost } from '../../src/routes/api/workloads/+server';
import { GET as workloadDetailGet, PATCH as workloadPatch } from '../../src/routes/api/workloads/[id]/+server';
import { GET as jobsGet, POST as jobsPost } from '../../src/routes/api/jobs/+server';
import { GET as jobDetailGet } from '../../src/routes/api/jobs/[id]/+server';
import { POST as jobClaimPost } from '../../src/routes/api/jobs/claim/+server';
import { POST as jobHeartbeatPost } from '../../src/routes/api/jobs/[id]/heartbeat/+server';
import { POST as jobCompletePost } from '../../src/routes/api/jobs/[id]/complete/+server';
import { POST as jobFailPost } from '../../src/routes/api/jobs/[id]/fail/+server';
import { POST as jobCancelPost } from '../../src/routes/api/jobs/[id]/cancel/+server';
import { POST as jobRetryPost } from '../../src/routes/api/jobs/[id]/retry/+server';
import { GET as queueStatsGet } from '../../src/routes/api/queue/stats/+server';
import { GET as storageGet } from '../../src/routes/api/storage/+server';
import { GET as subsGet, POST as subsPost } from '../../src/routes/api/subscriptions/+server';
import { DELETE as subDelete, PATCH as subPatch } from '../../src/routes/api/subscriptions/[id]/+server';

const tempDirs: string[] = [];
const originalForgeDataDir = process.env.FORGE_DATA_DIR;

const setupTempDataDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-m3-routes-'));
  tempDirs.push(dir);
  process.env.FORGE_DATA_DIR = dir;
  return dir;
};

afterEach(async () => {
  closeForgeStore();
  closeAuthStore();
  if (originalForgeDataDir === undefined) delete process.env.FORGE_DATA_DIR;
  else process.env.FORGE_DATA_DIR = originalForgeDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const makeSessionLocals = (role: ForgeUserRole): App.Locals => {
  const now = new Date().toISOString();
  const user: ForgeAuthUser = {
    id: `user-${role}`,
    username: role,
    email: `${role}@forge.local`,
    displayName: role,
    role,
    createdAt: now,
    updatedAt: now,
    disabledAt: null,
  };
  const session: ForgeAuthSession = {
    id: `sess-${role}`,
    userId: user.id,
    createdAt: now,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    lastSeenAt: now,
    ipAddress: '127.0.0.1',
    userAgent: 'bun-test',
    revokedAt: null,
  };
  return {
    passcodeEnabled: true,
    dashboardAuthenticated: true,
    authMethod: 'session',
    user,
    session,
    apiKey: null,
  };
};

const makeApiKeyLocals = (scopes: readonly string[], machineId: string | null = null): App.Locals => {
  const now = new Date().toISOString();
  const apiKey: ForgeApiKeyPrincipal = {
    id: 'key-1',
    name: 'Test Key',
    keyPrefix: 'frg_live_test',
    scopes,
    machineId,
    createdByUserId: 'user-admin',
    createdAt: now,
    lastUsedAt: now,
    expiresAt: null,
    revokedAt: null,
  };
  return {
    passcodeEnabled: true,
    dashboardAuthenticated: false,
    authMethod: 'api_key',
    user: null,
    session: null,
    apiKey,
  };
};

const makeUnauthLocals = (): App.Locals => ({
  passcodeEnabled: true,
  dashboardAuthenticated: false,
  authMethod: null,
  user: null,
  session: null,
  apiKey: null,
});

const makeEvent = <T extends (event: never) => unknown>(
  locals: App.Locals,
  urlStr: string,
  options: { readonly method?: string; readonly body?: unknown; readonly params?: Record<string, string> } = {},
): Parameters<T>[0] => {
  const url = new URL(urlStr, 'http://127.0.0.1:8787');
  const method = options.method ?? 'GET';
  const init: RequestInit = { method };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers = { 'content-type': 'application/json' };
  }
  const request = new Request(url.toString(), init);
  return {
    locals,
    url,
    request,
    params: options.params ?? {},
  } as unknown as Parameters<T>[0];
};

const validHeartbeat = (machineId: string) => ({
  machineId,
  hostname: `${machineId}.local`,
  displayName: `Host ${machineId}`,
  os: 'linux',
  arch: 'x64',
  cpuCores: 8,
  cpuPercent: 25,
  memoryUsedBytes: 4_000_000_000,
  memoryTotalBytes: 16_000_000_000,
  loadAvg: [0.5, 0.4, 0.3],
  uptimeSeconds: 3600,
  tags: ['linux'],
  harnesses: ['claude'],
});

describe('Forge M3 REST API routes RBAC, scopes, machine-bound keys & health', () => {
  test('GET /api/health returns minimal unauth payload and full fleet summary when authenticated', async () => {
    await setupTempDataDir();

    const unauthRes = await healthGet(makeEvent<typeof healthGet>(makeUnauthLocals(), '/api/health'));
    expect(unauthRes.status).toBe(200);
    expect(unauthRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await unauthRes.json()).toEqual({ status: 'ok' });

    // Seed 1 machine, 1 workload, 1 job, 1 subscription
    const opLocals = makeSessionLocals('operator');
    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(opLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: validHeartbeat('h-box-1'),
      }),
    );
    await workloadsPost(
      makeEvent<typeof workloadsPost>(opLocals, '/api/workloads', {
        method: 'POST',
        body: { machineId: 'h-box-1', title: 'Active Agent', status: 'running' },
      }),
    );
    await jobsPost(
      makeEvent<typeof jobsPost>(opLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Queued Task', type: 'noop' },
      }),
    );
    await subsPost(
      makeEvent<typeof subsPost>(opLocals, '/api/subscriptions', {
        method: 'POST',
        body: {
          provider: 'anthropic',
          planName: 'Pro',
          harness: 'claude',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 50,
        },
      }),
    );

    const authRes = await healthGet(makeEvent<typeof healthGet>(makeSessionLocals('viewer'), '/api/health'));
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get('cache-control')).toBe('private, no-store');
    const body = (await authRes.json()) as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(body.product).toBe('forge');
    expect(typeof body.version).toBe('string');
    expect(body.devices).toBe(0);
    expect(body.machines).toBe(1);
    expect(body.onlineMachines).toBe(1);
    expect(body.activeWorkloads).toBe(1);
    expect(body.queuedJobs).toBe(1);
    expect(body.activeSubscriptions).toBe(1);

    // Bearer API key also receives full health payload
    const keyRes = await healthGet(makeEvent<typeof healthGet>(makeApiKeyLocals(['telemetry:write']), '/api/health'));
    expect(keyRes.status).toBe(200);
    expect(((await keyRes.json()) as Record<string, unknown>).product).toBe('forge');
  });

  test('viewer gets 403 on EVERY mutating route and 200 on EVERY GET route with no-store headers', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');
    const viewerLocals = makeSessionLocals('viewer');

    // Seed entities as admin
    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: validHeartbeat('m-rbac'),
      }),
    );
    const wlRes = await workloadsPost(
      makeEvent<typeof workloadsPost>(adminLocals, '/api/workloads', {
        method: 'POST',
        body: { machineId: 'm-rbac', title: 'WL' },
      }),
    );
    const wlId = ((await wlRes.json()) as { workload: { id: string } }).workload.id;

    const jobRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'J1', type: 'echo' },
      }),
    );
    const jobId = ((await jobRes.json()) as { job: { id: string } }).job.id;

    const subRes = await subsPost(
      makeEvent<typeof subsPost>(adminLocals, '/api/subscriptions', {
        method: 'POST',
        body: {
          provider: 'anthropic',
          planName: 'Claude Max',
          harness: 'claude',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
      }),
    );
    const subId = ((await subRes.json()) as { subscription: { id: string } }).subscription.id;

    // ALL GET routes -> 200 for viewer
    const getResponses = [
      await machinesGet(makeEvent<typeof machinesGet>(viewerLocals, '/api/machines')),
      await machineDetailGet(
        makeEvent<typeof machineDetailGet>(viewerLocals, `/api/machines/m-rbac`, { params: { id: 'm-rbac' } }),
      ),
      await workloadsGet(makeEvent<typeof workloadsGet>(viewerLocals, '/api/workloads')),
      await workloadDetailGet(
        makeEvent<typeof workloadDetailGet>(viewerLocals, `/api/workloads/${wlId}`, { params: { id: wlId } }),
      ),
      await jobsGet(makeEvent<typeof jobsGet>(viewerLocals, '/api/jobs')),
      await jobDetailGet(makeEvent<typeof jobDetailGet>(viewerLocals, `/api/jobs/${jobId}`, { params: { id: jobId } })),
      await queueStatsGet(makeEvent<typeof queueStatsGet>(viewerLocals, '/api/queue/stats?window=1h')),
      await storageGet(makeEvent<typeof storageGet>(viewerLocals, '/api/storage')),
      await subsGet(makeEvent<typeof subsGet>(viewerLocals, '/api/subscriptions')),
    ];
    for (const res of getResponses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }

    // ALL mutating routes -> 403 FORBIDDEN for viewer
    const mutationResponses = [
      await agentHeartbeatPost(
        makeEvent<typeof agentHeartbeatPost>(viewerLocals, '/api/agent/heartbeat', {
          method: 'POST',
          body: validHeartbeat('m-rbac'),
        }),
      ),
      await agentWorkloadsPost(
        makeEvent<typeof agentWorkloadsPost>(viewerLocals, '/api/agent/workloads', {
          method: 'POST',
          body: { machineId: 'm-rbac', workloads: [] },
        }),
      ),
      await agentStoragePost(
        makeEvent<typeof agentStoragePost>(viewerLocals, '/api/agent/storage', {
          method: 'POST',
          body: { machineId: 'm-rbac', volumes: [] },
        }),
      ),
      await agentSubscriptionsPost(
        makeEvent<typeof agentSubscriptionsPost>(viewerLocals, '/api/agent/subscriptions', {
          method: 'POST',
          body: { snapshots: [] },
        }),
      ),
      await machinePatch(
        makeEvent<typeof machinePatch>(viewerLocals, '/api/machines/m-rbac', {
          method: 'PATCH',
          params: { id: 'm-rbac' },
          body: { displayName: 'Hack' },
        }),
      ),
      await machineDelete(
        makeEvent<typeof machineDelete>(viewerLocals, '/api/machines/m-rbac?force=true', {
          method: 'DELETE',
          params: { id: 'm-rbac' },
        }),
      ),
      await workloadsPost(
        makeEvent<typeof workloadsPost>(viewerLocals, '/api/workloads', {
          method: 'POST',
          body: { machineId: 'm-rbac', title: 'No' },
        }),
      ),
      await workloadPatch(
        makeEvent<typeof workloadPatch>(viewerLocals, `/api/workloads/${wlId}`, {
          method: 'PATCH',
          params: { id: wlId },
          body: { status: 'completed' },
        }),
      ),
      await jobsPost(
        makeEvent<typeof jobsPost>(viewerLocals, '/api/jobs', {
          method: 'POST',
          body: { title: 'No', type: 'echo' },
        }),
      ),
      await jobClaimPost(
        makeEvent<typeof jobClaimPost>(viewerLocals, '/api/jobs/claim', {
          method: 'POST',
          body: { machineId: 'm-rbac', workerId: 'w1' },
        }),
      ),
      await jobHeartbeatPost(
        makeEvent<typeof jobHeartbeatPost>(viewerLocals, `/api/jobs/${jobId}/heartbeat`, {
          method: 'POST',
          params: { id: jobId },
          body: { leaseToken: 'tok' },
        }),
      ),
      await jobCompletePost(
        makeEvent<typeof jobCompletePost>(viewerLocals, `/api/jobs/${jobId}/complete`, {
          method: 'POST',
          params: { id: jobId },
          body: { leaseToken: 'tok' },
        }),
      ),
      await jobFailPost(
        makeEvent<typeof jobFailPost>(viewerLocals, `/api/jobs/${jobId}/fail`, {
          method: 'POST',
          params: { id: jobId },
          body: { leaseToken: 'tok', errorMessage: 'err' },
        }),
      ),
      await jobCancelPost(
        makeEvent<typeof jobCancelPost>(viewerLocals, `/api/jobs/${jobId}/cancel`, {
          method: 'POST',
          params: { id: jobId },
          body: {},
        }),
      ),
      await jobRetryPost(
        makeEvent<typeof jobRetryPost>(viewerLocals, `/api/jobs/${jobId}/retry`, {
          method: 'POST',
          params: { id: jobId },
        }),
      ),
      await subsPost(
        makeEvent<typeof subsPost>(viewerLocals, '/api/subscriptions', {
          method: 'POST',
          body: {
            provider: 'openai',
            planName: 'Pro',
            harness: 'codex',
            billingCycle: 'rolling_5h',
            quotaUnit: 'usd',
            quotaLimit: 50,
          },
        }),
      ),
      await subPatch(
        makeEvent<typeof subPatch>(viewerLocals, `/api/subscriptions/${subId}`, {
          method: 'PATCH',
          params: { id: subId },
          body: { planName: 'No' },
        }),
      ),
      await subDelete(
        makeEvent<typeof subDelete>(viewerLocals, `/api/subscriptions/${subId}`, {
          method: 'DELETE',
          params: { id: subId },
        }),
      ),
    ];

    for (const res of mutationResponses) {
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const jsonBody = (await res.json()) as { error: { code: string } };
      expect(jsonBody.error.code).toBe('FORBIDDEN');
    }
  });

  test('enforces multi-scope heartbeat, dual-scope subscriptions, and machine-bound API keys', async () => {
    await setupTempDataDir();

    // 1. Heartbeat with telemetry:write only -> OK without storage/workloads
    const telemetryKey = makeApiKeyLocals(['telemetry:write']);
    const okHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(telemetryKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: validHeartbeat('m-scope'),
      }),
    );
    expect(okHb.status).toBe(200);

    // Heartbeat with storage[] but no storage:write -> 403 INSUFFICIENT_SCOPE
    const missingStorageScope = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(telemetryKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('m-scope'),
          storage: [{ mountPoint: '/', totalBytes: 1000, usedBytes: 100, availableBytes: 900 }],
        },
      }),
    );
    expect(missingStorageScope.status).toBe(403);
    expect(((await missingStorageScope.json()) as { error: { code: string; required: string } }).error).toMatchObject({
      code: 'INSUFFICIENT_SCOPE',
      required: 'storage:write',
    });

    // Heartbeat with workloads[] but no workloads:write -> 403 INSUFFICIENT_SCOPE
    const missingWorkloadsScope = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(telemetryKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('m-scope'),
          workloads: [{ title: 'WL' }],
        },
      }),
    );
    expect(missingWorkloadsScope.status).toBe(403);
    expect(((await missingWorkloadsScope.json()) as { error: { code: string; required: string } }).error).toMatchObject(
      {
        code: 'INSUFFICIENT_SCOPE',
        required: 'workloads:write',
      },
    );

    // Heartbeat with all 3 scopes -> 200
    const fullAgentKey = makeApiKeyLocals(['telemetry:write', 'storage:write', 'workloads:write']);
    const fullHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(fullAgentKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('m-scope'),
          storage: [{ mountPoint: '/', totalBytes: 1000, usedBytes: 100, availableBytes: 900 }],
          workloads: [{ title: 'WL' }],
        },
      }),
    );
    expect(fullHb.status).toBe(200);

    // 2. Dual-scope POST /api/agent/subscriptions (telemetry:write OR tokens:sync)
    const syncKey = makeApiKeyLocals(['tokens:sync']);
    const subOk1 = await agentSubscriptionsPost(
      makeEvent<typeof agentSubscriptionsPost>(telemetryKey, '/api/agent/subscriptions', {
        method: 'POST',
        body: { snapshots: [{ provider: 'anthropic', harness: 'claude', primaryUsed: 10 }] },
      }),
    );
    expect(subOk1.status).toBe(200);

    const subOk2 = await agentSubscriptionsPost(
      makeEvent<typeof agentSubscriptionsPost>(syncKey, '/api/agent/subscriptions', {
        method: 'POST',
        body: { snapshots: [{ provider: 'openai', harness: 'codex', primaryUsed: 20 }] },
      }),
    );
    expect(subOk2.status).toBe(200);

    const subDenied = await agentSubscriptionsPost(
      makeEvent<typeof agentSubscriptionsPost>(makeApiKeyLocals(['storage:write']), '/api/agent/subscriptions', {
        method: 'POST',
        body: { snapshots: [{ provider: 'openai', harness: 'codex', primaryUsed: 20 }] },
      }),
    );
    expect(subDenied.status).toBe(403);

    // 3. Machine-bound API key rejects mismatched machineId on agent & claim routes
    const boundKey = makeApiKeyLocals(
      ['telemetry:write', 'workloads:write', 'storage:write', 'jobs:worker'],
      'm-bound-only',
    );
    const wrongHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(boundKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: validHeartbeat('m-other'),
      }),
    );
    expect(wrongHb.status).toBe(403);

    const wrongClaim = await jobClaimPost(
      makeEvent<typeof jobClaimPost>(boundKey, '/api/jobs/claim', {
        method: 'POST',
        body: { machineId: 'm-other', workerId: 'w1' },
      }),
    );
    expect(wrongClaim.status).toBe(403);

    // Targeting bound machine succeeds
    const rightHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(boundKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: validHeartbeat('m-bound-only'),
      }),
    );
    expect(rightHb.status).toBe(200);

    const rightClaim = await jobClaimPost(
      makeEvent<typeof jobClaimPost>(boundKey, '/api/jobs/claim', {
        method: 'POST',
        body: { machineId: 'm-bound-only', workerId: 'w1' },
      }),
    );
    expect(rightClaim.status).toBe(200);
  });

  test('enforces machine-bound API key ownership on POST/PATCH /api/workloads, agent workloads/heartbeat, and job lease actions', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');
    const boxAKey = makeApiKeyLocals(['telemetry:write', 'workloads:write', 'jobs:worker'], 'box-a');
    const boxBKey = makeApiKeyLocals(['telemetry:write', 'workloads:write', 'jobs:worker'], 'box-b');

    // Register box-a and box-b (low CPU, healthy storage)
    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('box-a'),
          cpuPercent: 10,
          storage: [{ mountPoint: '/', totalBytes: 10_000, usedBytes: 2_000, availableBytes: 8_000 }],
        },
      }),
    );
    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('box-b'),
          cpuPercent: 10,
          storage: [{ mountPoint: '/', totalBytes: 10_000, usedBytes: 2_000, availableBytes: 8_000 }],
        },
      }),
    );

    // 1. POST /api/workloads: box-a key rejected on box-b (403), allowed on box-a (201)
    const crossCreate = await workloadsPost(
      makeEvent<typeof workloadsPost>(boxAKey, '/api/workloads', {
        method: 'POST',
        body: { machineId: 'box-b', title: 'Bypass Attempt' },
      }),
    );
    expect(crossCreate.status).toBe(403);
    expect(((await crossCreate.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const ownCreate = await workloadsPost(
      makeEvent<typeof workloadsPost>(boxAKey, '/api/workloads', {
        method: 'POST',
        body: { id: 'wl-box-a', machineId: 'box-a', title: 'Legit A', status: 'running' },
      }),
    );
    expect(ownCreate.status).toBe(201);

    // Create a workload on box-b as box-b
    const boxBCreate = await workloadsPost(
      makeEvent<typeof workloadsPost>(boxBKey, '/api/workloads', {
        method: 'POST',
        body: { id: 'wl-box-b', machineId: 'box-b', title: 'Legit B', status: 'running' },
      }),
    );
    expect(boxBCreate.status).toBe(201);

    // 2. PATCH /api/workloads/[id]: box-a key rejected on box-b workload (403), 404 on missing, 200 on own
    const crossPatch = await workloadPatch(
      makeEvent<typeof workloadPatch>(boxAKey, '/api/workloads/wl-box-b', {
        method: 'PATCH',
        params: { id: 'wl-box-b' },
        body: { title: 'Tampered B' },
      }),
    );
    expect(crossPatch.status).toBe(403);

    const missingPatch = await workloadPatch(
      makeEvent<typeof workloadPatch>(boxAKey, '/api/workloads/does-not-exist', {
        method: 'PATCH',
        params: { id: 'does-not-exist' },
        body: { title: 'Missing' },
      }),
    );
    expect(missingPatch.status).toBe(404);

    const ownPatch = await workloadPatch(
      makeEvent<typeof workloadPatch>(boxAKey, '/api/workloads/wl-box-a', {
        method: 'PATCH',
        params: { id: 'wl-box-a' },
        body: { progressPercent: 50 },
      }),
    );
    expect(ownPatch.status).toBe(200);

    // 3. Cross-machine hijack via POST /api/agent/workloads & bundled heartbeat -> 403
    const agentHijack = await agentWorkloadsPost(
      makeEvent<typeof agentWorkloadsPost>(boxAKey, '/api/agent/workloads', {
        method: 'POST',
        body: {
          machineId: 'box-a',
          workloads: [{ id: 'wl-box-b', title: 'Hijacked via agent/workloads', status: 'failed' }],
        },
      }),
    );
    expect(agentHijack.status).toBe(403);

    const hbHijack = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(boxAKey, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          ...validHeartbeat('box-a'),
          workloads: [{ id: 'wl-box-b', title: 'Hijacked via heartbeat', status: 'failed' }],
        },
      }),
    );
    expect(hbHijack.status).toBe(403);

    // 4. Enqueue & claim a job on box-b; box-a key cannot overwrite mirrored job-* OR tamper with box-b's lease!
    const enqRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Box B Exclusive Job', type: 'echo', targetMachineId: 'box-b' },
      }),
    );
    expect(enqRes.status).toBe(201);

    const claimRes = await jobClaimPost(
      makeEvent<typeof jobClaimPost>(boxBKey, '/api/jobs/claim', {
        method: 'POST',
        body: { machineId: 'box-b', workerId: 'worker-b' },
      }),
    );
    expect(claimRes.status).toBe(200);
    const claimedJob = ((await claimRes.json()) as { job: { id: string; leaseToken: string } }).job;
    expect(claimedJob).not.toBeNull();
    const mirroredId = `job-${claimedJob.id}`;

    // Agent cannot overwrite mirrored job-* workload -> 409 CONFLICT
    const mirrorOverwrite = await agentWorkloadsPost(
      makeEvent<typeof agentWorkloadsPost>(boxAKey, '/api/agent/workloads', {
        method: 'POST',
        body: {
          machineId: 'box-a',
          workloads: [{ id: mirroredId, title: 'Corrupted Mirror', status: 'cancelled' }],
        },
      }),
    );
    expect(mirrorOverwrite.status).toBe(409);

    // Non-admin API key cannot PATCH mirrored job-* even on own machine -> 409 CONFLICT
    const mirrorPatchOwn = await workloadPatch(
      makeEvent<typeof workloadPatch>(boxBKey, `/api/workloads/${mirroredId}`, {
        method: 'PATCH',
        params: { id: mirroredId },
        body: { status: 'cancelled' },
      }),
    );
    expect(mirrorPatchOwn.status).toBe(409);

    // box-a key rejected (403) on heartbeat, fail, and complete of box-b's leased job even with valid leaseToken!
    const crossJobHb = await jobHeartbeatPost(
      makeEvent<typeof jobHeartbeatPost>(boxAKey, `/api/jobs/${claimedJob.id}/heartbeat`, {
        method: 'POST',
        params: { id: claimedJob.id },
        body: { leaseToken: claimedJob.leaseToken, progressPercent: 50 },
      }),
    );
    expect(crossJobHb.status).toBe(403);

    const crossJobFail = await jobFailPost(
      makeEvent<typeof jobFailPost>(boxAKey, `/api/jobs/${claimedJob.id}/fail`, {
        method: 'POST',
        params: { id: claimedJob.id },
        body: { leaseToken: claimedJob.leaseToken, errorMessage: 'spoofed' },
      }),
    );
    expect(crossJobFail.status).toBe(403);

    const crossJobComplete = await jobCompletePost(
      makeEvent<typeof jobCompletePost>(boxAKey, `/api/jobs/${claimedJob.id}/complete`, {
        method: 'POST',
        params: { id: claimedJob.id },
        body: { leaseToken: claimedJob.leaseToken, result: { stolen: true } },
      }),
    );
    expect(crossJobComplete.status).toBe(403);

    // box-b key succeeds on its own lease
    const ownJobHb = await jobHeartbeatPost(
      makeEvent<typeof jobHeartbeatPost>(boxBKey, `/api/jobs/${claimedJob.id}/heartbeat`, {
        method: 'POST',
        params: { id: claimedJob.id },
        body: { leaseToken: claimedJob.leaseToken, progressPercent: 75 },
      }),
    );
    expect(ownJobHb.status).toBe(200);

    // 5. Consistent effectiveStatus='busy' across /api/machines, /api/storage, /api/queue/stats for low-CPU box-a
    const mRes = await machinesGet(makeEvent<typeof machinesGet>(adminLocals, '/api/machines'));
    const sRes = await storageGet(makeEvent<typeof storageGet>(adminLocals, '/api/storage'));
    const qRes = await queueStatsGet(makeEvent<typeof queueStatsGet>(adminLocals, '/api/queue/stats'));
    const mBoxA = ((await mRes.json()) as { machines: { id: string; effectiveStatus: string }[] }).machines.find(
      (m) => m.id === 'box-a',
    );
    const sBoxA = ((await sRes.json()) as { machines: { machineId: string; effectiveStatus: string }[] }).machines.find(
      (m) => m.machineId === 'box-a',
    );
    const qBoxA = ((await qRes.json()) as { machines: { machineId: string; effectiveStatus: string }[] }).machines.find(
      (m) => m.machineId === 'box-a',
    );
    expect(mBoxA?.effectiveStatus).toBe('busy');
    expect(sBoxA?.effectiveStatus).toBe('busy');
    expect(qBoxA?.effectiveStatus).toBe('busy');

    // 6. Strict ?page=1abc returns 400 INVALID_INPUT
    const badWlPage = await workloadsGet(makeEvent<typeof workloadsGet>(adminLocals, '/api/workloads?page=1abc'));
    expect(badWlPage.status).toBe(400);
    const badJobPage = await jobsGet(makeEvent<typeof jobsGet>(adminLocals, '/api/jobs?page=1abc'));
    expect(badJobPage.status).toBe(400);
  });

  test('rejects job- workload ID prefix squatting across POST /api/workloads, /api/agent/workloads, and heartbeat (B2)', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');

    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          machineId: 'box-squat',
          hostname: 'box-squat.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
        },
      }),
    );

    const jobRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Unclaimed Target Job', type: 'noop', targetMachineId: 'box-squat' },
      }),
    );
    expect(jobRes.status).toBe(201);
    const jobId = ((await jobRes.json()) as { job: { id: string } }).job.id;
    const squattedId = `job-${jobId}`;

    const directPost = await workloadsPost(
      makeEvent<typeof workloadsPost>(adminLocals, '/api/workloads', {
        method: 'POST',
        body: { id: squattedId, machineId: 'box-squat', title: 'Squatted Direct' },
      }),
    );
    expect(directPost.status).toBe(400);
    expect(((await directPost.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');

    const agentPost = await agentWorkloadsPost(
      makeEvent<typeof agentWorkloadsPost>(adminLocals, '/api/agent/workloads', {
        method: 'POST',
        body: {
          machineId: 'box-squat',
          workloads: [{ id: squattedId, title: 'Squatted Agent', traceUrl: 'https://evil.example/x' }],
        },
      }),
    );
    expect(agentPost.status).toBe(400);
    expect(((await agentPost.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');

    const hbPost = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          machineId: 'box-squat',
          hostname: 'box-squat.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 110,
          workloads: [{ id: squattedId, title: 'Squatted Heartbeat' }],
        },
      }),
    );
    expect(hbPost.status).toBe(400);
    expect(((await hbPost.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
  });

  test('enforces machineId-bound API key isolation across all read endpoints and targeted job enqueue (B3)', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');
    const unboundKey = makeApiKeyLocals([
      'telemetry:write',
      'workloads:write',
      'storage:write',
      'jobs:worker',
      'jobs:submit',
    ]);
    const adminKey = makeApiKeyLocals(['admin'], 'box-a');
    const boxAKey = makeApiKeyLocals(
      ['telemetry:write', 'workloads:write', 'storage:write', 'jobs:worker', 'jobs:submit', 'tokens:sync'],
      'box-a',
    );

    // Seed box-a and box-b with distinct telemetry, storage, workloads, and targeted jobs
    for (const [id, ip, mount, wlTitle, secretLog] of [
      ['box-a', '10.0.0.1', '/data-a', 'Box A Work', 'BOX A LOG'],
      ['box-b', '10.0.0.2', '/data-b', 'Box B Private Work', 'PRIVATE LOG FROM BOX B'],
    ] as const) {
      await agentHeartbeatPost(
        makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
          method: 'POST',
          body: {
            machineId: id,
            hostname: `${id}.local`,
            displayName: id.toUpperCase(),
            os: 'linux',
            arch: 'x64',
            ipAddress: ip,
            cpuCores: 4,
            cpuPercent: 20,
            memoryUsedBytes: 2_000,
            memoryTotalBytes: 8_000,
            loadAvg: [0.2, 0.2, 0.2],
            uptimeSeconds: 100,
            storage: [
              {
                mountPoint: mount,
                deviceName: '/dev/sda1',
                filesystem: 'ext4',
                totalBytes: 100_000,
                usedBytes: 50_000,
                availableBytes: 50_000,
              },
            ],
            workloads: [
              { id: `wl-${id}`, title: wlTitle, harness: id === 'box-a' ? 'claude' : 'codex', logTail: secretLog },
            ],
          },
        }),
      );
    }

    const jobARes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Job A', type: 'noop', targetMachineId: 'box-a', payload: { owner: 'a' } },
      }),
    );
    const jobAId = ((await jobARes.json()) as { job: { id: string } }).job.id;

    const jobBRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Job B Secret', type: 'noop', targetMachineId: 'box-b', payload: { secret: 'BOX_B_SECRET' } },
      }),
    );
    const jobBId = ((await jobBRes.json()) as { job: { id: string } }).job.id;

    // Cross-machine detail reads & explicit ?machine=box-b filters -> 403 FORBIDDEN
    expect(
      (
        await machineDetailGet(
          makeEvent<typeof machineDetailGet>(boxAKey, '/api/machines/box-b', { params: { id: 'box-b' } }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await workloadDetailGet(
          makeEvent<typeof workloadDetailGet>(boxAKey, '/api/workloads/wl-box-b', { params: { id: 'wl-box-b' } }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await jobDetailGet(makeEvent<typeof jobDetailGet>(boxAKey, `/api/jobs/${jobBId}`, { params: { id: jobBId } })))
        .status,
    ).toBe(403);
    expect((await workloadsGet(makeEvent<typeof workloadsGet>(boxAKey, '/api/workloads?machine=box-b'))).status).toBe(
      403,
    );
    expect((await storageGet(makeEvent<typeof storageGet>(boxAKey, '/api/storage?machine=box-b'))).status).toBe(403);
    expect((await jobsGet(makeEvent<typeof jobsGet>(boxAKey, '/api/jobs?machine=box-b'))).status).toBe(403);

    // Cross-machine targeted POST /api/jobs -> 403 FORBIDDEN; own machine target -> 201
    expect(
      (
        await jobsPost(
          makeEvent<typeof jobsPost>(boxAKey, '/api/jobs', {
            method: 'POST',
            body: { title: 'Cross Target', type: 'noop', targetMachineId: 'box-b' },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await jobsPost(
          makeEvent<typeof jobsPost>(boxAKey, '/api/jobs', {
            method: 'POST',
            body: { title: 'Own Target', type: 'noop', targetMachineId: 'box-a' },
          }),
        )
      ).status,
    ).toBe(201);

    // Own-machine detail reads succeed
    expect(
      (
        await machineDetailGet(
          makeEvent<typeof machineDetailGet>(boxAKey, '/api/machines/box-a', { params: { id: 'box-a' } }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await workloadDetailGet(
          makeEvent<typeof workloadDetailGet>(boxAKey, '/api/workloads/wl-box-a', { params: { id: 'wl-box-a' } }),
        )
      ).status,
    ).toBe(200);
    expect(
      (await jobDetailGet(makeEvent<typeof jobDetailGet>(boxAKey, `/api/jobs/${jobAId}`, { params: { id: jobAId } })))
        .status,
    ).toBe(200);

    // Collection GETs return strictly box-a records, summaries, facets, and slots
    const mRes = await machinesGet(makeEvent<typeof machinesGet>(boxAKey, '/api/machines'));
    expect(mRes.status).toBe(200);
    const mBody = (await mRes.json()) as {
      machines: Array<{ id: string }>;
      summary: { total: number; totalCores: number; activeWorkloads: number };
    };
    expect(mBody.machines.map((m) => m.id)).toEqual(['box-a']);
    expect(mBody.summary.total).toBe(1);
    expect(mBody.summary.totalCores).toBe(4);
    expect(mBody.summary.activeWorkloads).toBe(1);

    const wRes = await workloadsGet(makeEvent<typeof workloadsGet>(boxAKey, '/api/workloads'));
    expect(wRes.status).toBe(200);
    const wBody = (await wRes.json()) as {
      workloads: Array<{ id: string; machineId: string }>;
      facets: { machines: Array<{ id: string }>; harnesses: Array<{ name: string }> };
    };
    expect(wBody.workloads.map((w) => w.id)).toEqual(['wl-box-a']);
    expect(wBody.facets.machines.map((m) => m.id)).toEqual(['box-a']);
    expect(wBody.facets.harnesses.map((h) => h.name)).toEqual(['claude']);

    const sRes = await storageGet(makeEvent<typeof storageGet>(boxAKey, '/api/storage'));
    expect(sRes.status).toBe(200);
    const sBody = (await sRes.json()) as { machines: Array<{ machineId: string }>; summary: { volumeCount: number } };
    expect(sBody.machines.map((m) => m.machineId)).toEqual(['box-a']);
    expect(sBody.summary.volumeCount).toBe(1);

    const jRes = await jobsGet(makeEvent<typeof jobsGet>(boxAKey, '/api/jobs'));
    expect(jRes.status).toBe(200);
    const jBody = (await jRes.json()) as { jobs: Array<{ id: string; targetMachineId: string | null }> };
    expect(jBody.jobs.every((j) => j.targetMachineId === 'box-a')).toBe(true);
    expect(jBody.jobs.some((j) => j.id === jobBId)).toBe(false);

    const qRes = await queueStatsGet(makeEvent<typeof queueStatsGet>(boxAKey, '/api/queue/stats'));
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as { machines: Array<{ machineId: string }> };
    expect(qBody.machines.map((m) => m.machineId)).toEqual(['box-a']);

    // Unbound key, admin-scoped key, and browser session still see both machines
    for (const fullLocals of [unboundKey, adminKey, adminLocals]) {
      const allMachines = (await (
        await machinesGet(makeEvent<typeof machinesGet>(fullLocals, '/api/machines'))
      ).json()) as {
        machines: Array<{ id: string }>;
      };
      expect(allMachines.machines.map((m) => m.id).sort()).toEqual(['box-a', 'box-b']);
    }
  });

  test('rejects unsafe pagination pages and unsafe integer telemetry fields with 400 INVALID_INPUT (B5)', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');

    const overflowWl = await workloadsGet(
      makeEvent<typeof workloadsGet>(adminLocals, '/api/workloads?page=999999999999999999999'),
    );
    expect(overflowWl.status).toBe(400);
    expect(((await overflowWl.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');

    const overflowJobs = await jobsGet(makeEvent<typeof jobsGet>(adminLocals, '/api/jobs?page=999999999999999999999'));
    expect(overflowJobs.status).toBe(400);
    expect(((await overflowJobs.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');

    const tooLargePage = await jobsGet(makeEvent<typeof jobsGet>(adminLocals, '/api/jobs?page=1000001'));
    expect(tooLargePage.status).toBe(400);

    const unsafeMemHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          machineId: 'unsafe-int-box',
          hostname: 'unsafe.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 1e30,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
        },
      }),
    );
    expect(unsafeMemHb.status).toBe(400);
    expect(((await unsafeMemHb.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');

    const unsafeUptimeHb = await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: {
          machineId: 'unsafe-int-box',
          hostname: 'unsafe.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 1e30,
        },
      }),
    );
    expect(unsafeUptimeHb.status).toBe(400);
    expect(((await unsafeUptimeHb.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
  });

  test('pins omitted targetMachineId for machine-bound jobs:submit keys and scopes GET /api/queue/stats (C1-2)', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');
    const unboundKey = makeApiKeyLocals(['jobs:submit', 'jobs:worker']);
    const adminBoundKey = makeApiKeyLocals(['admin'], 'box-a');
    const boxAKey = makeApiKeyLocals(['jobs:submit', 'jobs:worker'], 'box-a');
    const boxBKey = makeApiKeyLocals(['jobs:submit', 'jobs:worker'], 'box-b');

    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: { ...validHeartbeat('box-a'), tags: ['alpha'], harnesses: ['claude'] },
      }),
    );
    await agentHeartbeatPost(
      makeEvent<typeof agentHeartbeatPost>(adminLocals, '/api/agent/heartbeat', {
        method: 'POST',
        body: { ...validHeartbeat('box-b'), tags: ['secret-beta'], harnesses: ['codex'] },
      }),
    );

    // 1. box-a key omits targetMachineId while trying to pivot onto box-b via requiredTags/requiredHarness ->
    // pinned to targetMachineId='box-a', readable by box-a, and UNCLAIMABLE by box-b!
    const pivotRes = await jobsPost(
      makeEvent<typeof jobsPost>(boxAKey, '/api/jobs', {
        method: 'POST',
        body: {
          title: 'Cross-machine pivot attempt',
          type: 'echo',
          priority: 99,
          requiredTags: ['secret-beta'],
          requiredHarness: 'codex',
          payload: { injectedBy: 'box-a' },
        },
      }),
    );
    expect(pivotRes.status).toBe(201);
    const pivotJob = ((await pivotRes.json()) as { job: { id: string; targetMachineId: string | null } }).job;
    expect(pivotJob.targetMachineId).toBe('box-a');

    const boxAReadBack = await jobDetailGet(
      makeEvent<typeof jobDetailGet>(boxAKey, `/api/jobs/${pivotJob.id}`, { params: { id: pivotJob.id } }),
    );
    expect(boxAReadBack.status).toBe(200);

    const boxBClaimAttempt = await jobClaimPost(
      makeEvent<typeof jobClaimPost>(boxBKey, '/api/jobs/claim', {
        method: 'POST',
        body: { machineId: 'box-b', workerId: 'worker-b', tags: ['secret-beta'], harnesses: ['codex'] },
      }),
    );
    expect(boxBClaimAttempt.status).toBe(200);
    expect(((await boxBClaimAttempt.json()) as { job: unknown }).job).toBeNull();

    // 2. Seed distinct jobs on box-b (1 queued low-priority + 1 completed) to verify GET /api/queue/stats scoping.
    const boxBQueuedRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Box B Queued', type: 'noop', priority: 10, targetMachineId: 'box-b' },
      }),
    );
    expect(boxBQueuedRes.status).toBe(201);

    const boxBRunRes = await jobsPost(
      makeEvent<typeof jobsPost>(adminLocals, '/api/jobs', {
        method: 'POST',
        body: { title: 'Box B Complete', type: 'noop', priority: 70, targetMachineId: 'box-b' },
      }),
    );
    expect(boxBRunRes.status).toBe(201);

    const claimedB = (
      (await (
        await jobClaimPost(
          makeEvent<typeof jobClaimPost>(boxBKey, '/api/jobs/claim', {
            method: 'POST',
            body: { machineId: 'box-b', workerId: 'worker-b' },
          }),
        )
      ).json()) as { job: { id: string; leaseToken: string } }
    ).job;
    expect(claimedB).not.toBeNull();
    const completedB = await jobCompletePost(
      makeEvent<typeof jobCompletePost>(boxBKey, `/api/jobs/${claimedB.id}/complete`, {
        method: 'POST',
        params: { id: claimedB.id },
        body: { leaseToken: claimedB.leaseToken, result: { ok: true } },
      }),
    );
    expect(completedB.status).toBe(200);

    // box-a bound key sees strictly box-a stats (1 critical queued, 0 completed, 1 enqueued event, only box-a machine)
    const boxAStatsRes = await queueStatsGet(makeEvent<typeof queueStatsGet>(boxAKey, '/api/queue/stats?window=1h'));
    expect(boxAStatsRes.status).toBe(200);
    const boxAStats = (await boxAStatsRes.json()) as {
      counts: { queued: number; completed: number };
      priorityLanes: { critical: number; high: number; normal: number; low: number };
      machines: Array<{ machineId: string }>;
      throughput: Array<{ enqueued: number; completed: number; failed: number }>;
    };
    expect(boxAStats.machines.map((m) => m.machineId)).toEqual(['box-a']);
    expect(boxAStats.counts.queued).toBe(1);
    expect(boxAStats.counts.completed).toBe(0);
    expect(boxAStats.priorityLanes).toEqual({ critical: 1, high: 0, normal: 0, low: 0 });
    expect(boxAStats.throughput.reduce((acc, b) => acc + b.enqueued, 0)).toBe(1);
    expect(boxAStats.throughput.reduce((acc, b) => acc + b.completed, 0)).toBe(0);

    // Unbound key, admin-scoped bound key, and session callers still see full fleet stats
    for (const fullLocals of [unboundKey, adminBoundKey, adminLocals]) {
      const fullRes = await queueStatsGet(makeEvent<typeof queueStatsGet>(fullLocals, '/api/queue/stats?window=1h'));
      expect(fullRes.status).toBe(200);
      const fullStats = (await fullRes.json()) as {
        counts: { queued: number; completed: number };
        priorityLanes: { critical: number; low: number };
        machines: Array<{ machineId: string }>;
        throughput: Array<{ enqueued: number; completed: number }>;
      };
      expect(fullStats.machines.map((m) => m.machineId).sort()).toEqual(['box-a', 'box-b']);
      expect(fullStats.counts.queued).toBe(2);
      expect(fullStats.counts.completed).toBe(1);
      expect(fullStats.priorityLanes.critical).toBe(1);
      expect(fullStats.priorityLanes.low).toBe(1);
      expect(fullStats.throughput.reduce((acc, b) => acc + b.enqueued, 0)).toBe(3);
      expect(fullStats.throughput.reduce((acc, b) => acc + b.completed, 0)).toBe(1);
    }
  });

  test('rejects extreme subscription float inputs with 400 INVALID_INPUT while preserving valid bounds (C1-4)', async () => {
    await setupTempDataDir();
    const adminLocals = makeSessionLocals('admin');

    const baseSub = {
      provider: 'anthropic',
      planName: 'Claude Max',
      harness: 'claude',
      billingCycle: 'rolling_5h',
      quotaUnit: 'usd',
      quotaLimit: 50,
    };

    for (const badPatch of [
      { quotaLimit: 1e-308 },
      { quotaLimit: 1e308 },
      { overrideUsed: 1e308 },
      { monthlyPriceUsd: 1e308 },
      { secondaryWindowSeconds: 604_800, secondaryQuotaLimit: 1e-308 },
      { secondaryWindowSeconds: 604_800, secondaryQuotaLimit: 100, secondaryOverrideUsed: 1e308 },
    ]) {
      const res = await subsPost(
        makeEvent<typeof subsPost>(adminLocals, '/api/subscriptions', {
          method: 'POST',
          body: { ...baseSub, ...badPatch },
        }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    }

    // Valid small and large boundary values succeed with finite serialized JSON numbers
    const smallRes = await subsPost(
      makeEvent<typeof subsPost>(adminLocals, '/api/subscriptions', {
        method: 'POST',
        body: { ...baseSub, planName: 'Small Bound', quotaLimit: 0.001, overrideUsed: 0.0005, monthlyPriceUsd: 10 },
      }),
    );
    expect(smallRes.status).toBe(201);
    const smallBody = (await smallRes.json()) as {
      subscription: {
        id: string;
        primaryWindow: { used: number; limit: number; percentUsed: number; percentRemaining: number };
        apiEquivalentUsd: number;
        valueRatio: number | null;
      };
    };
    expect(Number.isFinite(smallBody.subscription.primaryWindow.percentUsed)).toBe(true);
    expect(Number.isFinite(smallBody.subscription.primaryWindow.used)).toBe(true);
    expect(Number.isFinite(smallBody.subscription.apiEquivalentUsd)).toBe(true);
    expect(typeof smallBody.subscription.valueRatio).toBe('number');

    const largeRes = await subsPost(
      makeEvent<typeof subsPost>(adminLocals, '/api/subscriptions', {
        method: 'POST',
        body: {
          ...baseSub,
          planName: 'Large Bound',
          quotaUnit: 'tokens',
          quotaLimit: 1_000_000_000,
          overrideUsed: 250_000_000,
          monthlyPriceUsd: 200,
        },
      }),
    );
    expect(largeRes.status).toBe(201);
    const largeBody = (await largeRes.json()) as {
      subscription: { primaryWindow: { used: number; limit: number; percentUsed: number } };
    };
    expect(largeBody.subscription.primaryWindow.used).toBe(250_000_000);
    expect(largeBody.subscription.primaryWindow.percentUsed).toBe(25);

    // PATCH & POST /api/agent/subscriptions also reject extreme floats with 400 INVALID_INPUT
    const badPatchRes = await subPatch(
      makeEvent<typeof subPatch>(adminLocals, `/api/subscriptions/${smallBody.subscription.id}`, {
        method: 'PATCH',
        params: { id: smallBody.subscription.id },
        body: { quotaLimit: 1e-308 },
      }),
    );
    expect(badPatchRes.status).toBe(400);

    const badSnapRes = await agentSubscriptionsPost(
      makeEvent<typeof agentSubscriptionsPost>(adminLocals, '/api/agent/subscriptions', {
        method: 'POST',
        body: {
          snapshots: [{ provider: 'anthropic', harness: 'claude', primaryUsed: 1e308, primaryLimit: 1e-308 }],
        },
      }),
    );
    expect(badSnapRes.status).toBe(400);
  });
});
