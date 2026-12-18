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
});
