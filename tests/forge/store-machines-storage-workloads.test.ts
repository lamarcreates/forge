import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect, ManagedRuntime } from 'effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeAuthStore, openAuthStore } from '../../src/lib/server/forge/auth-store';
import { closeForgeStore, openForgeStore } from '../../src/lib/server/forge/runtime';
import { ForgeStoreError } from '../../src/lib/server/forge/validation';
import { UsageStore } from '../../src/lib/server/rpc/store';
import { usageStoreLayer } from '../../src/lib/server/rpc/server';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-m3-store-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  closeForgeStore();
  closeAuthStore();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('ForgeStore machines, storage, workloads & SQLite coexistence', () => {
  test('fresh DB returns empty lists and zero counts without upstream tables', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const machines = store.listMachines();
      expect(machines.machines).toEqual([]);
      expect(machines.summary.total).toBe(0);
      expect(machines.summary.online).toBe(0);

      const storage = store.listStorage();
      expect(storage.machines).toEqual([]);
      expect(storage.alerts).toEqual([]);
      expect(storage.summary.volumeCount).toBe(0);
      expect(storage.summary.utilizationPercent).toBe(0);

      const workloads = store.listWorkloads();
      expect(workloads.workloads).toEqual([]);
      expect(workloads.total).toBe(0);

      const jobs = store.listJobs();
      expect(jobs.jobs).toEqual([]);
      expect(jobs.total).toBe(0);

      const subs = store.listSubscriptions();
      expect(subs.subscriptions).toEqual([]);
      expect(subs.summary.totalActive).toBe(0);

      const health = store.getHealthSummary();
      expect(health).toEqual({
        devices: 0,
        machines: 0,
        onlineMachines: 0,
        activeWorkloads: 0,
        queuedJobs: 0,
        activeSubscriptions: 0,
      });
    } finally {
      store.close();
    }
  });

  test('coexists with AuthStore and UsageStore in usage.sqlite and correlates linked devices', async () => {
    const dir = await makeTempDir();
    const authStore = openAuthStore({ dataDirectory: dir });
    const forgeStore = openForgeStore({ dataDirectory: dir });
    const rpcRuntime = ManagedRuntime.make(
      usageStoreLayer({ dataDirectory: dir, pairingSecret: 'test-pairing-secret-m3' }),
    );
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      await authStore.bootstrapAdmin({
        username: 'admin',
        email: 'admin@forge.local',
        password: 'password1234',
      });

      // Register upstream device matching machineId and sync usage events
      const reg = await rpcRuntime.runPromise(
        Effect.gen(function* () {
          const usageStore = yield* UsageStore;
          const registered = yield* usageStore.registerDevice('test-pairing-secret-m3', {
            id: 'mac-studio-01',
            name: 'Mac Studio',
            platform: 'darwin',
            collectorVersion: '0.4.1',
          });
          yield* usageStore.syncUsage(registered.device.id, registered.token, {
            device: { id: 'mac-studio-01', name: 'Mac Studio', platform: 'darwin', collectorVersion: '0.4.1' },
            events: [
              {
                id: 'evt-1',
                timestamp: new Date(nowMs - 60_000).toISOString(),
                harness: 'claude',
                model: 'claude-sonnet-4-6',
                project: '/work/forge',
                repository: 'github.com/lamarcreates/forge',
                sessionId: 'sess-1',
                inputTokens: 1000,
                outputTokens: 500,
                cacheReadTokens: 200,
                cacheWriteTokens: 100,
                reasoningTokens: 50,
                costUsd: 1.25,
                costKnown: true,
              },
            ],
            sources: [],
            pricingUpdatedAt: '',
          });
          return registered;
        }),
      );
      expect(reg.device.id).toBe('mac-studio-01');

      // Record machine heartbeat with same machineId
      forgeStore.recordHeartbeat(
        {
          machineId: 'mac-studio-01',
          hostname: 'mac-studio.local',
          displayName: 'Mac Studio M4',
          os: 'darwin',
          arch: 'arm64',
          cpuCores: 16,
          cpuPercent: 32,
          memoryUsedBytes: 32_000_000_000,
          memoryTotalBytes: 128_000_000_000,
          loadAvg: [1.5, 1.2, 0.9],
          uptimeSeconds: 86_400,
          harnesses: ['claude', 'codex'],
          tags: ['apple-silicon', 'gpu'],
        },
        nowMs,
      );

      const list = forgeStore.listMachines({}, nowMs);
      expect(list.machines).toHaveLength(1);
      expect(list.machines[0]!.linkedDeviceId).toBe('mac-studio-01');

      const detail = forgeStore.getMachineDetail('mac-studio-01', '1h', nowMs);
      expect(detail.linkedDevice).not.toBeNull();
      expect(detail.linkedDevice!.id).toBe('mac-studio-01');
      expect(detail.linkedDevice!.eventCount).toBe(1);
      expect(detail.linkedDevice!.totalTokens).toBe(1800);
      expect(detail.linkedDevice!.totalCostUsd).toBe(1.25);

      const health = forgeStore.getHealthSummary(nowMs);
      expect(health.devices).toBe(1);
      expect(health.machines).toBe(1);
      expect(health.onlineMachines).toBe(1);
    } finally {
      await rpcRuntime.dispose();
      forgeStore.close();
      authStore.close();
    }
  });

  test('heartbeat ingests bundled storage/workloads and prunes history to <= 500 samples & <= 24h', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const startMs = Date.parse('2026-12-17T10:00:00.000Z');

      // Record one old heartbeat > 24h ago relative to final heartbeat
      store.recordHeartbeat(
        {
          machineId: 'node-a',
          hostname: 'node-a',
          os: 'linux',
          arch: 'x64',
          cpuCores: 8,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.5, 0.4, 0.3],
          uptimeSeconds: 100,
        },
        startMs - 26 * 3600 * 1000,
      );

      // Record 510 samples within the last 10 hours
      for (let i = 0; i < 510; i += 1) {
        const ts = startMs + i * 60_000;
        store.recordHeartbeat(
          {
            machineId: 'node-a',
            hostname: 'node-a',
            os: 'linux',
            arch: 'x64',
            cpuCores: 8,
            cpuPercent: i % 50,
            memoryUsedBytes: 2000,
            memoryTotalBytes: 8000,
            loadAvg: [0.5, 0.4, 0.3],
            uptimeSeconds: 100 + i * 60,
            ...(i === 509
              ? {
                  storage: [
                    {
                      mountPoint: '/',
                      deviceName: '/dev/nvme0n1p1',
                      filesystem: 'ext4',
                      totalBytes: 1000,
                      usedBytes: 850,
                      availableBytes: 150,
                    },
                  ],
                  workloads: [
                    {
                      id: 'wl-bundled-1',
                      title: 'Claude Refactor',
                      harness: 'claude',
                      status: 'running',
                      traceUrl: 'https://traces.example.com/1',
                    },
                  ],
                }
              : {}),
          },
          ts,
        );
      }

      const finalNowMs = startMs + 509 * 60_000;
      const detail = store.getMachineDetail('node-a', '24h', finalNowMs);
      expect(detail.history.length).toBe(500);
      expect(detail.volumes).toHaveLength(1);
      expect(detail.volumes[0]!.health).toBe('warning');
      expect(detail.workloads).toHaveLength(1);
      expect(detail.machine.effectiveStatus).toBe('busy');
    } finally {
      store.close();
    }
  });

  test('storage snapshot replacement removes unmounted volumes and classifies boundaries', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'nas-01',
          hostname: 'nas-01',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 15,
          memoryUsedBytes: 2000,
          memoryTotalBytes: 16000,
          loadAvg: [0.2, 0.2, 0.2],
          uptimeSeconds: 500,
        },
        nowMs,
      );

      const first = store.replaceMachineStorage(
        'nas-01',
        [
          { mountPoint: '/', totalBytes: 1000, usedBytes: 799, availableBytes: 201 },
          { mountPoint: '/mnt/warn', totalBytes: 1000, usedBytes: 800, availableBytes: 200 },
          { mountPoint: '/mnt/crit', totalBytes: 1000, usedBytes: 900, availableBytes: 100 },
          { mountPoint: '/mnt/zero', totalBytes: 0, usedBytes: 0, availableBytes: 0 },
        ],
        nowMs,
      );
      expect(first.updatedCount).toBe(4);
      expect(first.alerts).toHaveLength(2);

      const list1 = store.listStorage({}, nowMs);
      expect(list1.summary.volumeCount).toBe(4);
      expect(list1.summary.warningCount).toBe(1);
      expect(list1.summary.criticalCount).toBe(1);
      expect(list1.alerts[0]!.health).toBe('critical');
      expect(list1.machines[0]!.volumes.find((v) => v.mountPoint === '/mnt/zero')?.utilizationPercent).toBe(0);

      // Second snapshot drops /mnt/crit & /mnt/zero -> atomically removed!
      store.replaceMachineStorage(
        'nas-01',
        [{ mountPoint: '/', totalBytes: 1000, usedBytes: 500, availableBytes: 500 }],
        nowMs + 5000,
      );

      const list2 = store.listStorage({}, nowMs + 5000);
      expect(list2.summary.volumeCount).toBe(1);
      expect(list2.summary.warningCount).toBe(0);
      expect(list2.summary.criticalCount).toBe(0);
      expect(list2.alerts).toEqual([]);
    } finally {
      store.close();
    }
  });

  test('DELETE machine rejects online unless force=true, and force requeues active jobs', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'worker-del',
          hostname: 'worker-del',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
        },
        nowMs,
      );

      const job = store.enqueueJob({ title: 'Active job', type: 'echo' }, 'admin', nowMs);
      const claimed = store.claimJob({ machineId: 'worker-del', workerId: 'w1' }, nowMs);
      expect(claimed?.id).toBe(job.id);

      // Online delete without force -> 409 MACHINE_ONLINE
      let caught: unknown;
      try {
        store.deleteMachine('worker-del', { force: false, nowMs });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForgeStoreError);
      expect((caught as ForgeStoreError).status).toBe(409);
      expect((caught as ForgeStoreError).code).toBe('MACHINE_ONLINE');

      // Force delete succeeds and requeues the active job
      expect(store.deleteMachine('worker-del', { force: true, nowMs })).toEqual({ deleted: true });
      const detail = store.getJobDetail(job.id, nowMs);
      expect(detail.job.status).toBe('queued');
      expect(detail.job.assignedMachineId).toBeNull();
      expect(detail.events.some((e) => e.eventType === 'requeued')).toBe(true);
    } finally {
      store.close();
    }
  });

  test('workloads replaceActive closes only non-job active workloads and supports facets/search/sort', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'dev-1',
          hostname: 'dev-1',
          displayName: 'Dev Box',
          os: 'linux',
          arch: 'x64',
          cpuCores: 8,
          cpuPercent: 20,
          memoryUsedBytes: 4000,
          memoryTotalBytes: 16000,
          loadAvg: [0.5, 0.5, 0.5],
          uptimeSeconds: 1000,
        },
        nowMs,
      );

      // Create mirrored job workload
      const job = store.enqueueJob({ title: 'Mirrored Build', type: 'build' }, 'admin', nowMs);
      store.claimJob({ machineId: 'dev-1', workerId: 'w1' }, nowMs);

      // Ingest two agent workloads
      store.ingestAgentWorkloads(
        'dev-1',
        [
          { id: 'wl-1', title: 'Claude Session', harness: 'claude', status: 'running' },
          { id: 'wl-2', title: 'Codex Session', harness: 'codex', status: 'running' },
        ],
        false,
        nowMs,
      );

      // Replace active keeping only wl-2 -> wl-1 completes, mirrored job workload stays running
      store.ingestAgentWorkloads(
        'dev-1',
        [{ id: 'wl-2', title: 'Codex Session', harness: 'codex', status: 'running' }],
        true,
        nowMs + 1000,
      );

      expect(store.getWorkload('wl-1').status).toBe('completed');
      expect(store.getWorkload('wl-2').status).toBe('running');
      expect(store.getWorkload(`job-${job.id}`).status).toBe('running');

      const filtered = store.listWorkloads({ harness: 'codex', q: 'Codex', sort: 'title_asc', page: 1, limit: 10 });
      expect(filtered.total).toBe(1);
      expect(filtered.workloads[0]!.id).toBe('wl-2');
      expect(filtered.facets.harnesses.length).toBeGreaterThanOrEqual(2);
      expect(filtered.facets.machines[0]!.id).toBe('dev-1');
    } finally {
      store.close();
    }
  });

  test('rejects cross-machine workload hijack (403) and mirrored job-* overwrite (409) via agent workloads & heartbeat', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      const hbBase = (machineId: string) => ({
        machineId,
        hostname: `${machineId}.local`,
        os: 'linux',
        arch: 'x64',
        cpuCores: 4,
        cpuPercent: 10,
        memoryUsedBytes: 1000,
        memoryTotalBytes: 8000,
        loadAvg: [0.2, 0.2, 0.2] as const,
        uptimeSeconds: 100,
      });
      store.recordHeartbeat(hbBase('box-a'), nowMs);
      store.recordHeartbeat(hbBase('box-b'), nowMs);

      // Seed workload & mirrored job on box-b
      store.ingestAgentWorkloads(
        'box-b',
        [{ id: 'victim-wl-b', title: 'Legit Box B Workload', status: 'running' }],
        false,
        nowMs,
      );
      const job = store.enqueueJob({ title: 'Box B Job', type: 'echo' }, 'admin', nowMs);
      store.claimJob({ machineId: 'box-b', workerId: 'w-b' }, nowMs);
      const mirroredId = `job-${job.id}`;

      // 1. Cross-machine hijack via ingestAgentWorkloads -> 403 FORBIDDEN
      let hijackErr: unknown;
      try {
        store.ingestAgentWorkloads(
          'box-a',
          [{ id: 'victim-wl-b', title: 'HIJACKED', status: 'failed' }],
          false,
          nowMs + 1000,
        );
      } catch (err) {
        hijackErr = err;
      }
      expect(hijackErr).toBeInstanceOf(ForgeStoreError);
      expect((hijackErr as ForgeStoreError).status).toBe(403);
      expect((hijackErr as ForgeStoreError).code).toBe('FORBIDDEN');

      // 2. Cross-machine hijack via bundled heartbeat workloads -> 403 FORBIDDEN
      let hbHijackErr: unknown;
      try {
        store.recordHeartbeat(
          {
            ...hbBase('box-a'),
            workloads: [{ id: 'victim-wl-b', title: 'HB HIJACKED', status: 'failed' }],
          },
          nowMs + 1500,
        );
      } catch (err) {
        hbHijackErr = err;
      }
      expect(hbHijackErr).toBeInstanceOf(ForgeStoreError);
      expect((hbHijackErr as ForgeStoreError).status).toBe(403);

      // 3. Mirrored job-* overwrite via ingestAgentWorkloads (same OR different machine) -> 409 CONFLICT
      for (const attackerMachine of ['box-a', 'box-b']) {
        let mirrorErr: unknown;
        try {
          store.ingestAgentWorkloads(
            attackerMachine,
            [{ id: mirroredId, title: 'OVERWRITTEN MIRROR', status: 'cancelled' }],
            false,
            nowMs + 2000,
          );
        } catch (err) {
          mirrorErr = err;
        }
        expect(mirrorErr).toBeInstanceOf(ForgeStoreError);
        expect((mirrorErr as ForgeStoreError).status).toBe(409);
        expect((mirrorErr as ForgeStoreError).code).toBe('CONFLICT');
      }

      // 4. Mirrored job-* overwrite via bundled heartbeat -> 409 CONFLICT
      let hbMirrorErr: unknown;
      try {
        store.recordHeartbeat(
          {
            ...hbBase('box-b'),
            workloads: [{ id: mirroredId, title: 'HB OVERWRITE', status: 'cancelled' }],
          },
          nowMs + 2500,
        );
      } catch (err) {
        hbMirrorErr = err;
      }
      expect(hbMirrorErr).toBeInstanceOf(ForgeStoreError);
      expect((hbMirrorErr as ForgeStoreError).status).toBe(409);

      // Original rows remain completely intact on box-b
      const intactWl = store.getWorkload('victim-wl-b');
      expect(intactWl.machineId).toBe('box-b');
      expect(intactWl.title).toBe('Legit Box B Workload');
      expect(intactWl.status).toBe('running');

      const intactMirrored = store.getWorkload(mirroredId);
      expect(intactMirrored.machineId).toBe('box-b');
      expect(intactMirrored.title).toBe('Box B Job');
      expect(intactMirrored.status).toBe('running');
    } finally {
      store.close();
    }
  });

  test('effectiveStatus is consistent (busy) across listMachines, listStorage, and getQueueStats for low-CPU machine with active workload', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'quiet-busy-box',
          hostname: 'quiet-busy-box.local',
          displayName: 'Quiet Busy Box',
          os: 'linux',
          arch: 'x64',
          cpuCores: 8,
          cpuPercent: 12, // Low CPU (< 70%)
          memoryUsedBytes: 2_000_000_000,
          memoryTotalBytes: 16_000_000_000,
          loadAvg: [0.3, 0.2, 0.2],
          uptimeSeconds: 1000,
          storage: [
            {
              mountPoint: '/',
              deviceName: '/dev/sda1',
              filesystem: 'ext4',
              totalBytes: 100_000,
              usedBytes: 40_000,
              availableBytes: 60_000,
            },
          ],
          workloads: [{ id: 'wl-active', title: 'Background Agent', status: 'running' }],
        },
        nowMs,
      );

      const machinesRes = store.listMachines({}, nowMs);
      const storageRes = store.listStorage({}, nowMs);
      const queueRes = store.getQueueStats('24h', nowMs);

      expect(machinesRes.machines[0]!.effectiveStatus).toBe('busy');
      expect(storageRes.machines[0]!.effectiveStatus).toBe('busy');
      expect(queueRes.machines[0]!.effectiveStatus).toBe('busy');
    } finally {
      store.close();
    }
  });

  test('escapes literal % and _ characters in LIKE search queries for workloads and jobs', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'search-box',
          hostname: 'search-box',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
        },
        nowMs,
      );

      store.createWorkload({ machineId: 'search-box', title: '100% done' }, nowMs);
      store.createWorkload({ machineId: 'search-box', title: '1000 done' }, nowMs);
      store.createWorkload({ machineId: 'search-box', title: 'foo_bar task' }, nowMs);
      store.createWorkload({ machineId: 'search-box', title: 'fooXbar task' }, nowMs);

      const wlPct = store.listWorkloads({ q: '100%' });
      expect(wlPct.workloads.map((w) => w.title)).toEqual(['100% done']);

      const wlUnderscore = store.listWorkloads({ q: 'foo_bar' });
      expect(wlUnderscore.workloads.map((w) => w.title)).toEqual(['foo_bar task']);

      store.enqueueJob({ title: '50% rollout', type: 'deploy' }, 'admin', nowMs);
      store.enqueueJob({ title: '500 rollout', type: 'deploy' }, 'admin', nowMs);
      store.enqueueJob({ title: 'build_v1', type: 'build' }, 'admin', nowMs);
      store.enqueueJob({ title: 'buildXv1', type: 'build' }, 'admin', nowMs);

      const jobPct = store.listJobs({ q: '50%' }, nowMs);
      expect(jobPct.jobs.map((j) => j.title)).toEqual(['50% rollout']);

      const jobUnderscore = store.listJobs({ q: 'build_v1' }, nowMs);
      expect(jobUnderscore.jobs.map((j) => j.title)).toEqual(['build_v1']);
    } finally {
      store.close();
    }
  });

  test('re-evaluates storage health consistently against live thresholds across listMachines, getMachineDetail, listStorage, and getQueueStats', async () => {
    const dir = await makeTempDir();
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z');

    // Ingest an 85% disk volume under default thresholds (warn=80, crit=90 -> stored as 'warning')
    const initialStore = openForgeStore({
      dataDirectory: dir,
      config: { storageWarnPercent: 80, storageCritPercent: 90 },
    });
    try {
      initialStore.recordHeartbeat(
        {
          machineId: 'thresh-box',
          hostname: 'thresh-box.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
          storage: [
            {
              mountPoint: '/',
              deviceName: '/dev/nvme0n1p1',
              filesystem: 'ext4',
              totalBytes: 1000,
              usedBytes: 850,
              availableBytes: 150,
            },
          ],
        },
        nowMs,
      );
      expect(initialStore.listMachines({}, nowMs).summary.storageWarnings).toBe(1);
      expect(initialStore.listMachines({}, nowMs).summary.storageCriticals).toBe(0);
      expect(initialStore.listMachines({}, nowMs).machines[0]!.effectiveStatus).toBe('idle');
    } finally {
      initialStore.close();
    }

    // Reopen with stricter thresholds (warn=70, crit=82 -> 85% is now 'critical' everywhere)
    const strictStore = openForgeStore({
      dataDirectory: dir,
      config: { storageWarnPercent: 70, storageCritPercent: 82 },
    });
    try {
      const machines = strictStore.listMachines({}, nowMs);
      expect(machines.machines[0]!.effectiveStatus).toBe('degraded');
      expect(machines.summary.storageWarnings).toBe(0);
      expect(machines.summary.storageCriticals).toBe(1);

      const detail = strictStore.getMachineDetail('thresh-box', '1h', nowMs);
      expect(detail.volumes[0]!.health).toBe('critical');
      expect(detail.machine.effectiveStatus).toBe('degraded');

      const storage = strictStore.listStorage({}, nowMs);
      expect(storage.summary.warningCount).toBe(0);
      expect(storage.summary.criticalCount).toBe(1);
      expect(storage.machines[0]!.volumes[0]!.health).toBe('critical');
      expect(storage.machines[0]!.effectiveStatus).toBe('degraded');

      const queue = strictStore.getQueueStats('1h', nowMs);
      expect(queue.machines[0]!.effectiveStatus).toBe('degraded');
    } finally {
      strictStore.close();
    }

    // Reopen with relaxed thresholds (warn=90, crit=95 -> 85% is now 'healthy' everywhere)
    const relaxedStore = openForgeStore({
      dataDirectory: dir,
      config: { storageWarnPercent: 90, storageCritPercent: 95 },
    });
    try {
      const machines = relaxedStore.listMachines({}, nowMs);
      expect(machines.machines[0]!.effectiveStatus).toBe('idle');
      expect(machines.summary.storageWarnings).toBe(0);
      expect(machines.summary.storageCriticals).toBe(0);

      const detail = relaxedStore.getMachineDetail('thresh-box', '1h', nowMs);
      expect(detail.volumes[0]!.health).toBe('healthy');

      const storage = relaxedStore.listStorage({}, nowMs);
      expect(storage.summary.warningCount).toBe(0);
      expect(storage.summary.criticalCount).toBe(0);
      expect(storage.alerts).toEqual([]);
      expect(storage.machines[0]!.volumes[0]!.health).toBe('healthy');
      expect(storage.machines[0]!.effectiveStatus).toBe('idle');

      const queue = relaxedStore.getQueueStats('1h', nowMs);
      expect(queue.machines[0]!.effectiveStatus).toBe('idle');
    } finally {
      relaxedStore.close();
    }
  });

  test('upsertMirroredJobWorkloadTx recovers cleanly from a pre-existing DB conflict row and unclaimed cancel ignores non-job rows (B2)', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      const nowIso = new Date(nowMs).toISOString();
      for (const id of ['box-a', 'box-b']) {
        store.recordHeartbeat(
          {
            machineId: id,
            hostname: `${id}.local`,
            os: 'linux',
            arch: 'x64',
            cpuCores: 4,
            cpuPercent: 10,
            memoryUsedBytes: 1000,
            memoryTotalBytes: 8000,
            loadAvg: [0.1, 0.1, 0.1],
            uptimeSeconds: 100,
          },
          nowMs,
        );
      }

      const job1 = store.enqueueJob({ title: 'Legit Job 1', type: 'noop', targetMachineId: 'box-a' }, 'admin', nowMs);
      const job2 = store.enqueueJob(
        { title: 'Unclaimed Job 2', type: 'noop', targetMachineId: 'box-a' },
        'admin',
        nowMs,
      );

      // Simulate legacy/direct DB squatted rows with job_id = NULL and attacker metadata
      const rawDb = new Database(join(dir, 'usage.sqlite'));
      try {
        for (const id of [`job-${job1.id}`, `job-${job2.id}`]) {
          rawDb
            .query(
              `INSERT INTO workloads (
                 id, machine_id, job_id, title, description, kind, harness, status,
                 pid, command, project, trace_url, t3_thread_id, t3_thread_url,
                 metadata_json, log_tail, started_at, updated_at, completed_at
               ) VALUES (?, 'box-b', NULL, 'Squatted', 'EVIL_DESC', 'agent', 'claude', 'running',
                 999, 'rm -rf', '/evil', 'https://evil.example/x', 'evil-t3', 'https://evil.example/t3',
                 '{"evil":true}', 'EVIL_LOG', ?, ?, NULL)`,
            )
            .run(id, nowIso, nowIso);
        }
      } finally {
        rawDb.close();
      }

      // Cancelling unclaimed job2 must NOT mutate the non-job row (job_id IS NULL)
      store.cancelJob(job2.id, 'admin', 'cancel unclaimed', nowMs + 500);
      expect(store.getWorkload(`job-${job2.id}`).status).toBe('running');
      expect(store.getWorkload(`job-${job2.id}`).machineId).toBe('box-b');

      // Claiming job1 must fully reclaim & sanitize the conflicting mirrored workload row
      const claimed = store.claimJob({ machineId: 'box-a', workerId: 'w-a' }, nowMs + 1000);
      expect(claimed?.id).toBe(job1.id);

      const mirrored = store.getWorkload(`job-${job1.id}`);
      expect(mirrored.machineId).toBe('box-a');
      expect(mirrored.jobId).toBe(job1.id);
      expect(mirrored.kind).toBe('job');
      expect(mirrored.description).toBe('Forge job (noop)');
      expect(mirrored.pid).toBeNull();
      expect(mirrored.command).toBeNull();
      expect(mirrored.project).toBeNull();
      expect(mirrored.traceUrl).toBeNull();
      expect(mirrored.t3ThreadId).toBeNull();
      expect(mirrored.t3ThreadUrl).toBeNull();
      expect(mirrored.logTail).toBe('');

      // replaceActive=true on box-a must NOT close the mirrored job workload
      store.ingestAgentWorkloads('box-a', [], true, nowMs + 1500);
      expect(store.getWorkload(`job-${job1.id}`).status).toBe('running');

      // Non-admin rejectMirroredJob must now reject mutation with 409 CONFLICT
      let err: unknown;
      try {
        store.updateWorkload(`job-${job1.id}`, { status: 'failed' }, nowMs + 2000, { rejectMirroredJob: true });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ForgeStoreError);
      expect((err as ForgeStoreError).status).toBe(409);
    } finally {
      store.close();
    }
  });

  test('deleteMachine with force=true clears progressPercent and progressMessage on requeued active jobs (B6)', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'box-del',
          hostname: 'box-del.local',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 25,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 8000,
          loadAvg: [0.2, 0.2, 0.2],
          uptimeSeconds: 100,
        },
        nowMs,
      );

      const job = store.enqueueJob({ title: 'In-flight Job', type: 'noop' }, 'admin', nowMs);
      const claimed = store.claimJob({ machineId: 'box-del', workerId: 'w-del' }, nowMs + 500)!;
      store.heartbeatJob(
        claimed.id,
        {
          leaseToken: claimed.leaseToken,
          progressPercent: 85,
          progressMessage: 'Almost finished on box-del',
        },
        nowMs + 1000,
      );

      store.deleteMachine('box-del', { force: true, nowMs: nowMs + 1500 });

      const requeued = store.getJobDetail(job.id, nowMs + 2000).job;
      expect(requeued.status).toBe('queued');
      expect(requeued.assignedMachineId).toBeNull();
      expect(requeued.assignedWorkerId).toBeNull();
      expect(requeued.progressPercent).toBeNull();
      expect(requeued.progressMessage).toBeNull();
    } finally {
      store.close();
    }
  });

  test('deleteMachine reclaims expired leases to dead_letter before requeuing on both offline and force delete (C1-3)', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const t0 = Date.parse('2026-12-18T12:00:00.000Z');
      const hbBase = (machineId: string) => ({
        machineId,
        hostname: `${machineId}.local`,
        os: 'linux',
        arch: 'x64',
        cpuCores: 4,
        cpuPercent: 15,
        memoryUsedBytes: 1000,
        memoryTotalBytes: 8000,
        loadAvg: [0.1, 0.1, 0.1] as const,
        uptimeSeconds: 100,
      });

      // 1. Offline delete (force: false) after lease expiry with attempts === maxRetries (1/1)
      store.recordHeartbeat(hbBase('box-exp-del'), t0);
      store.recordHeartbeat(hbBase('box-second'), t0 + 300_000);

      const jobOffline = store.enqueueJob(
        { title: 'Exhausted Expired Offline Job', type: 'echo', maxRetries: 1 },
        'admin',
        t0,
      );
      const claimedOffline = store.claimJob({ machineId: 'box-exp-del', workerId: 'w-1', leaseSeconds: 10 }, t0);
      expect(claimedOffline?.id).toBe(jobOffline.id);
      expect(claimedOffline?.attempts).toBe(1);

      const afterOfflineMs = t0 + 300_000;
      store.deleteMachine('box-exp-del', { force: false, nowMs: afterOfflineMs });

      const offlineDetail = store.getJobDetail(jobOffline.id, afterOfflineMs);
      expect(offlineDetail.job.status).toBe('dead_letter');
      expect(offlineDetail.job.attempts).toBe(1);
      expect(offlineDetail.job.maxRetries).toBe(1);
      expect(offlineDetail.events.some((e) => e.eventType === 'dead_lettered')).toBe(true);
      expect(offlineDetail.events.some((e) => e.eventType === 'requeued')).toBe(false);
      expect(store.claimJob({ machineId: 'box-second', workerId: 'w-2' }, afterOfflineMs)).toBeNull();

      // 2. Force delete (force: true) while machine is still online but lease has already expired (1/1)
      const t1 = afterOfflineMs + 10_000;
      store.recordHeartbeat(hbBase('box-exp-force'), t1);
      store.recordHeartbeat(hbBase('box-second'), t1 + 15_000);

      const jobForce = store.enqueueJob(
        { title: 'Exhausted Expired Force Job', type: 'echo', maxRetries: 1 },
        'admin',
        t1,
      );
      const claimedForce = store.claimJob({ machineId: 'box-exp-force', workerId: 'w-f1', leaseSeconds: 10 }, t1);
      expect(claimedForce?.id).toBe(jobForce.id);
      expect(claimedForce?.attempts).toBe(1);

      const afterForceMs = t1 + 15_000;
      store.deleteMachine('box-exp-force', { force: true, nowMs: afterForceMs });

      const forceDetail = store.getJobDetail(jobForce.id, afterForceMs);
      expect(forceDetail.job.status).toBe('dead_letter');
      expect(forceDetail.job.attempts).toBe(1);
      expect(forceDetail.job.maxRetries).toBe(1);
      expect(forceDetail.events.some((e) => e.eventType === 'dead_lettered')).toBe(true);
      expect(forceDetail.events.some((e) => e.eventType === 'requeued')).toBe(false);
      expect(store.claimJob({ machineId: 'box-second', workerId: 'w-2' }, afterForceMs)).toBeNull();
    } finally {
      store.close();
    }
  });
});
