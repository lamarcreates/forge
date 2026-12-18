import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeForgeStore, openForgeStore, type ForgeStore } from '../../src/lib/server/forge/runtime';
import { ForgeStoreError } from '../../src/lib/server/forge/validation';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-m3-jobs-'));
  tempDirs.push(dir);
  return dir;
};

const registerMachine = (
  store: ForgeStore,
  machineId: string,
  overrides: {
    readonly maxConcurrency?: number;
    readonly tags?: readonly string[];
    readonly harnesses?: readonly string[];
    readonly status?: 'online' | 'degraded' | 'draining';
  } = {},
  nowMs = Date.parse('2026-12-18T12:00:00.000Z'),
) => {
  store.recordHeartbeat(
    {
      machineId,
      hostname: `${machineId}.local`,
      displayName: machineId,
      os: 'linux',
      arch: 'x64',
      cpuCores: 8,
      cpuPercent: 15,
      memoryUsedBytes: 4000,
      memoryTotalBytes: 16000,
      loadAvg: [0.5, 0.5, 0.5],
      uptimeSeconds: 1000,
      maxConcurrency: overrides.maxConcurrency ?? 8,
      tags: overrides.tags ?? [],
      harnesses: overrides.harnesses ?? [],
      status: overrides.status ?? 'online',
    },
    nowMs,
  );
};

afterEach(async () => {
  closeForgeStore();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Forge distributed job queue & atomic leasing', () => {
  test('N=20 concurrent claims across separate SQLite connections produce zero double-claims', async () => {
    const dir = await makeTempDir();
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
    const primary = openForgeStore({ dataDirectory: dir });
    const workerStores: ForgeStore[] = [];

    try {
      const totalJobs = 12;
      const totalWorkers = 20;

      for (let w = 0; w < totalWorkers; w += 1) {
        registerMachine(primary, `worker-box-${w}`, { maxConcurrency: 4 }, nowMs);
      }
      for (let j = 0; j < totalJobs; j += 1) {
        primary.enqueueJob({ title: `Concurrent Job ${j}`, type: 'noop', priority: 50 }, 'admin', nowMs + j);
      }

      for (let w = 0; w < totalWorkers; w += 1) {
        workerStores.push(openForgeStore({ dataDirectory: dir }));
      }

      const results = await Promise.all(
        workerStores.map(
          (store, idx) =>
            new Promise<ReturnType<ForgeStore['claimJob']>>((resolve) => {
              setTimeout(() => {
                resolve(store.claimJob({ machineId: `worker-box-${idx}`, workerId: `worker-${idx}` }, nowMs + 1000));
              }, 0);
            }),
        ),
      );

      const claimed = results.filter((job): job is NonNullable<typeof job> => job !== null);
      expect(claimed).toHaveLength(totalJobs);
      const uniqueIds = new Set(claimed.map((j) => j.id));
      expect(uniqueIds.size).toBe(totalJobs);

      // Every claimed job has a unique leaseToken, and GET /api/jobs never leaks leaseToken
      const uniqueTokens = new Set(claimed.map((j) => j.leaseToken));
      expect(uniqueTokens.size).toBe(totalJobs);

      const listed = primary.listJobs({}, nowMs + 1000);
      for (const job of listed.jobs) {
        expect('leaseToken' in job).toBe(false);
      }
    } finally {
      for (const ws of workerStores) ws.close();
      primary.close();
    }
  });

  test('enforces priority DESC + FIFO, tags, harness, targetMachineId, scheduledFor, maxConcurrency, and draining', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'gpu-box', { maxConcurrency: 2, tags: ['gpu', 'linux'], harnesses: ['claude'] }, nowMs);
      registerMachine(store, 'cpu-box', { maxConcurrency: 2, tags: ['linux'], harnesses: ['codex'] }, nowMs);
      registerMachine(store, 'draining-box', { maxConcurrency: 2, status: 'draining' }, nowMs);

      const jLow = store.enqueueJob({ title: 'Low', type: 'echo', priority: 20 }, 'admin', nowMs + 1);
      const jHigh1 = store.enqueueJob({ title: 'High 1', type: 'echo', priority: 80 }, 'admin', nowMs + 2);
      const jHigh2 = store.enqueueJob({ title: 'High 2', type: 'echo', priority: 80 }, 'admin', nowMs + 3);
      const jGpu = store.enqueueJob(
        { title: 'GPU Only', type: 'train', priority: 95, requiredTags: ['gpu'], requiredHarness: 'claude' },
        'admin',
        nowMs + 4,
      );
      const jTarget = store.enqueueJob(
        { title: 'Targeted', type: 'echo', priority: 99, targetMachineId: 'cpu-box' },
        'admin',
        nowMs + 5,
      );
      const jFuture = store.enqueueJob(
        { title: 'Future', type: 'echo', priority: 100, scheduledFor: new Date(nowMs + 60_000).toISOString() },
        'admin',
        nowMs + 6,
      );

      // Draining machine gets 409 MACHINE_DRAINING
      let drainingError: unknown;
      try {
        store.claimJob({ machineId: 'draining-box', workerId: 'w-drain' }, nowMs + 10);
      } catch (err) {
        drainingError = err;
      }
      expect(drainingError).toBeInstanceOf(ForgeStoreError);
      expect((drainingError as ForgeStoreError).status).toBe(409);
      expect((drainingError as ForgeStoreError).code).toBe('MACHINE_DRAINING');

      // gpu-box claims GPU job first (priority 95; jFuture is in future, jTarget is for cpu-box)
      const c1 = store.claimJob({ machineId: 'gpu-box', workerId: 'w-gpu', leaseSeconds: 120 }, nowMs + 10);
      expect(c1?.id).toBe(jGpu.id);

      // gpu-box next claims jHigh1 (FIFO tie-break over jHigh2)
      const c2 = store.claimJob({ machineId: 'gpu-box', workerId: 'w-gpu', leaseSeconds: 120 }, nowMs + 11);
      expect(c2?.id).toBe(jHigh1.id);

      // gpu-box now at maxConcurrency=2 -> returns null
      expect(store.claimJob({ machineId: 'gpu-box', workerId: 'w-gpu' }, nowMs + 12)).toBeNull();

      // cpu-box claims jTarget (priority 99) then jHigh2 (priority 80)
      const c3 = store.claimJob({ machineId: 'cpu-box', workerId: 'w-cpu' }, nowMs + 13);
      expect(c3?.id).toBe(jTarget.id);
      const c4 = store.claimJob({ machineId: 'cpu-box', workerId: 'w-cpu', leaseSeconds: 120 }, nowMs + 14);
      expect(c4?.id).toBe(jHigh2.id);

      // Complete c3 so cpu-box has a free slot; advance past jFuture scheduledFor
      store.completeJob(c3!.id, { leaseToken: c3!.leaseToken, result: { ok: true } }, nowMs + 15);
      const c5 = store.claimJob({ machineId: 'cpu-box', workerId: 'w-cpu' }, nowMs + 61_000);
      expect(c5?.id).toBe(jFuture.id);

      // Complete c4 so cpu-box can claim jLow
      store.completeJob(c4!.id, { leaseToken: c4!.leaseToken }, nowMs + 61_001);
      const c6 = store.claimJob({ machineId: 'cpu-box', workerId: 'w-cpu' }, nowMs + 61_002);
      expect(c6?.id).toBe(jLow.id);
    } finally {
      store.close();
    }
  });

  test('lease heartbeat, STALE_LEASE, expiry reclamation, backoff, dead_letter, cancel, retry & queue stats', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'm1', { maxConcurrency: 4 }, nowMs);

      // 1. Heartbeat + complete + STALE_LEASE on wrong token
      const j1 = store.enqueueJob({ title: 'Run 1', type: 'echo', priority: 90, maxRetries: 2 }, 'admin', nowMs);
      const claimed1 = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 30 }, nowMs)!;
      expect(claimed1.status).toBe('leased');
      expect(store.getWorkload(`job-${j1.id}`).status).toBe('running');

      expect(() => store.heartbeatJob(j1.id, { leaseToken: 'wrong-token', progressPercent: 50 }, nowMs + 5000)).toThrow(
        ForgeStoreError,
      );

      const hb = store.heartbeatJob(
        j1.id,
        { leaseToken: claimed1.leaseToken, progressPercent: 50, progressMessage: 'Halfway' },
        nowMs + 10_000,
      );
      expect(hb.status).toBe('running');
      expect(hb.progressPercent).toBe(50);
      expect('leaseToken' in hb).toBe(false);

      const completed = store.completeJob(
        j1.id,
        { leaseToken: claimed1.leaseToken, result: { sum: 42 } },
        nowMs + 20_000,
      );
      expect(completed.status).toBe('completed');
      expect(completed.result).toEqual({ sum: 42 });
      expect(store.getWorkload(`job-${j1.id}`).status).toBe('completed');

      // Cancel on completed -> 409 INVALID_STATE
      expect(() => store.cancelJob(j1.id, 'too late', 'admin', nowMs + 21_000)).toThrow(ForgeStoreError);
      // Retry on completed -> 409 INVALID_STATE
      expect(() => store.retryJob(j1.id, 'admin', nowMs + 21_000)).toThrow(ForgeStoreError);

      // 2. Retryable fail with exponential backoff -> dead_letter after maxRetries
      const j2 = store.enqueueJob(
        { title: 'Flaky', type: 'echo', priority: 70, maxRetries: 2 },
        'admin',
        nowMs + 22_000,
      );
      const c2a = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 30 }, nowMs + 22_000)!;
      const f2a = store.failJob(
        j2.id,
        { leaseToken: c2a.leaseToken, errorMessage: 'transient 1', retryable: true },
        nowMs + 23_000,
      );
      expect(f2a.status).toBe('queued');
      expect(f2a.scheduledFor).toBe(new Date(nowMs + 23_000 + 5_000).toISOString()); // 5s backoff

      // Not claimable before backoff elapses
      expect(store.claimJob({ machineId: 'm1', workerId: 'w1' }, nowMs + 24_000)).toBeNull();

      // Claimable after 5s backoff -> attempt 2 fails -> dead_letter (attempts 2 >= maxRetries 2)
      const c2b = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 30 }, nowMs + 29_000)!;
      expect(c2b.attempts).toBe(2);
      const f2b = store.failJob(
        j2.id,
        { leaseToken: c2b.leaseToken, errorMessage: 'transient 2', retryable: true },
        nowMs + 30_000,
      );
      expect(f2b.status).toBe('dead_letter');

      // Manual retry resets attempts to 0 and status to queued
      const retried = store.retryJob(j2.id, 'admin', nowMs + 31_000);
      expect(retried.status).toBe('queued');
      expect(retried.attempts).toBe(0);

      // Non-retryable fail -> failed immediately
      const c2c = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 30 }, nowMs + 32_000)!;
      const f2c = store.failJob(
        j2.id,
        { leaseToken: c2c.leaseToken, errorMessage: 'fatal bug', retryable: false },
        nowMs + 33_000,
      );
      expect(f2c.status).toBe('failed');

      // 3. Lease expiry reclamation (requeue then dead_letter) & cancel invalidating lease
      const j3 = store.enqueueJob(
        { title: 'Expiring', type: 'echo', priority: 50, maxRetries: 2 },
        'admin',
        nowMs + 34_000,
      );
      const c3a = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 10 }, nowMs + 34_000)!;
      // Expired at +45s -> heartbeat fails with STALE_LEASE
      let staleErr: unknown;
      try {
        store.heartbeatJob(j3.id, { leaseToken: c3a.leaseToken }, nowMs + 45_000);
      } catch (err) {
        staleErr = err;
      }
      expect((staleErr as ForgeStoreError).code).toBe('STALE_LEASE');

      // Claiming at +45s reclaims expired lease and awards attempt 2
      const c3b = store.claimJob({ machineId: 'm1', workerId: 'w2', leaseSeconds: 10 }, nowMs + 45_000)!;
      expect(c3b.id).toBe(j3.id);
      expect(c3b.attempts).toBe(2);

      // Expire again at +60s -> attempts 2 >= maxRetries 2 -> dead_letter!
      expect(store.claimJob({ machineId: 'm1', workerId: 'w2', leaseSeconds: 10 }, nowMs + 60_000)).toBeNull();
      const j3Detail = store.getJobDetail(j3.id, nowMs + 60_000);
      expect(j3Detail.job.status).toBe('dead_letter');
      expect(j3Detail.events.map((e) => e.eventType)).toContain('dead_lettered');

      // Cancel leased job immediately invalidates worker lease
      const j4 = store.enqueueJob({ title: 'Cancel Me', type: 'echo', priority: 10 }, 'admin', nowMs + 61_000);
      const c4 = store.claimJob({ machineId: 'm1', workerId: 'w1', leaseSeconds: 60 }, nowMs + 61_000)!;
      const cancelled = store.cancelJob(j4.id, 'operator stop', 'admin', nowMs + 62_000);
      expect(cancelled.status).toBe('cancelled');
      expect(() => store.completeJob(j4.id, { leaseToken: c4.leaseToken }, nowMs + 63_000)).toThrow(ForgeStoreError);

      // Queue stats check
      const stats = store.getQueueStats('24h', nowMs + 65_000);
      expect(stats.counts.completed).toBe(1);
      expect(stats.counts.failed).toBe(1);
      expect(stats.counts.deadLetter).toBe(1);
      expect(stats.counts.cancelled).toBe(1);
      expect(stats.throughput).toHaveLength(24);
      expect(stats.machines).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('retryJob reclaims an expired lease eligible for dead_letter so it can be retried directly', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'm-retry', { maxConcurrency: 2 }, nowMs);

      const job = store.enqueueJob({ title: 'Expire Then Retry', type: 'echo', maxRetries: 1 }, 'admin', nowMs);
      const claimed = store.claimJob({ machineId: 'm-retry', workerId: 'w1', leaseSeconds: 10 }, nowMs);
      expect(claimed?.id).toBe(job.id);
      expect(claimed?.attempts).toBe(1);

      // Without calling any read/claim first, invoke retryJob after lease expires (> 10s).
      // retryJob must reclaim expired lease (attempts 1 >= maxRetries 1 -> dead_letter) and requeue it!
      const retried = store.retryJob(job.id, 'admin', nowMs + 15_000);
      expect(retried.status).toBe('queued');
      expect(retried.attempts).toBe(0);
      expect(retried.assignedMachineId).toBeNull();

      const detail = store.getJobDetail(job.id, nowMs + 15_000);
      expect(detail.events.map((e) => e.eventType)).toContain('dead_lettered');
      expect(detail.events.map((e) => e.eventType)).toContain('retried');
    } finally {
      store.close();
    }
  });

  test('claimJob preserves strict FIFO insertion order (rowid ASC) for equal-priority jobs enqueued in the same millisecond', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const sameMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'fifo-box', { maxConcurrency: 25 }, sameMs);

      const enqueuedIds: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const job = store.enqueueJob({ title: `Same-ms Job ${i}`, type: 'noop', priority: 50 }, 'admin', sameMs);
        enqueuedIds.push(job.id);
      }

      const claimedIds: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const claimed = store.claimJob({ machineId: 'fifo-box', workerId: `w-${i}` }, sameMs);
        expect(claimed).not.toBeNull();
        claimedIds.push(claimed!.id);
      }

      expect(claimedIds).toEqual(enqueuedIds);
    } finally {
      store.close();
    }
  });

  test('listWorkloads, getWorkload, and cancelJob reclaim expired leases consistently', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'reclaim-box', { maxConcurrency: 4 }, nowMs);

      // 1. Expired retryable lease is reclaimed by listWorkloads
      const jList = store.enqueueJob(
        { title: 'Expire ListWL', type: 'echo', priority: 50, maxRetries: 2 },
        'admin',
        nowMs,
      );
      const claimedList = store.claimJob({ machineId: 'reclaim-box', workerId: 'w1', leaseSeconds: 10 }, nowMs);
      expect(claimedList?.id).toBe(jList.id);
      const listRes = store.listWorkloads({ machine: 'reclaim-box' }, nowMs + 15_000);
      const listWl = listRes.workloads.find((w) => w.id === `job-${jList.id}`);
      expect(listWl?.status).toBe('queued');
      expect(store.getJobDetail(jList.id, nowMs + 15_000).job.status).toBe('queued');

      // 2. Expired dead-lettered lease is reclaimed by getWorkload
      const jGet = store.enqueueJob(
        { title: 'Expire GetWL', type: 'echo', priority: 60, maxRetries: 1 },
        'admin',
        nowMs + 20_000,
      );
      const claimedGet = store.claimJob({ machineId: 'reclaim-box', workerId: 'w1', leaseSeconds: 10 }, nowMs + 20_000);
      expect(claimedGet?.id).toBe(jGet.id);
      const getWl = store.getWorkload(`job-${jGet.id}`, nowMs + 35_000);
      expect(getWl.status).toBe('failed');
      expect(store.getJobDetail(jGet.id, nowMs + 35_000).job.status).toBe('dead_letter');

      // 3. Expired dead-lettered lease is reclaimed by cancelJob -> 409 INVALID_STATE
      const jCancel = store.enqueueJob(
        { title: 'Expire Cancel', type: 'echo', priority: 70, maxRetries: 1 },
        'admin',
        nowMs + 40_000,
      );
      const claimedCancel = store.claimJob(
        { machineId: 'reclaim-box', workerId: 'w1', leaseSeconds: 10 },
        nowMs + 40_000,
      );
      expect(claimedCancel?.id).toBe(jCancel.id);
      let cancelErr: unknown;
      try {
        store.cancelJob(jCancel.id, 'too late', 'admin', nowMs + 55_000);
      } catch (err) {
        cancelErr = err;
      }
      expect(cancelErr).toBeInstanceOf(ForgeStoreError);
      expect((cancelErr as ForgeStoreError).status).toBe(409);
      expect((cancelErr as ForgeStoreError).code).toBe('INVALID_STATE');
      expect(store.getJobDetail(jCancel.id, nowMs + 55_000).job.status).toBe('dead_letter');
    } finally {
      store.close();
    }
  });

  test('requeueing via lease expiry or retryable fail clears stale progress before next attempt', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      registerMachine(store, 'progress-box', { maxConcurrency: 4 }, nowMs);

      // A. Lease expiry requeue resets progress
      const jExpire = store.enqueueJob({ title: 'Expire Progress', type: 'echo', maxRetries: 2 }, 'admin', nowMs);
      const c1 = store.claimJob({ machineId: 'progress-box', workerId: 'w1', leaseSeconds: 10 }, nowMs)!;
      expect(c1.progressPercent).toBe(0);
      expect(c1.progressMessage).toBeNull();
      store.heartbeatJob(
        jExpire.id,
        { leaseToken: c1.leaseToken, progressPercent: 80, progressMessage: 'Almost done on attempt 1' },
        nowMs + 2_000,
      );

      // Reclaim after lease expiry (2_000 + 60_000 default lease in heartbeatJob)
      const afterExpire = store.getJobDetail(jExpire.id, nowMs + 70_000).job;
      expect(afterExpire.status).toBe('queued');
      expect(afterExpire.progressPercent).toBeNull();
      expect(afterExpire.progressMessage).toBeNull();
      expect(store.getWorkload(`job-${jExpire.id}`, nowMs + 70_000).progressPercent).toBe(0);

      const c2 = store.claimJob({ machineId: 'progress-box', workerId: 'w2', leaseSeconds: 30 }, nowMs + 71_000)!;
      expect(c2.id).toBe(jExpire.id);
      expect(c2.attempts).toBe(2);
      expect(c2.progressPercent).toBe(0);
      expect(c2.progressMessage).toBeNull();
      expect(store.getWorkload(`job-${jExpire.id}`, nowMs + 71_000).progressPercent).toBe(0);

      // B. Retryable failJob requeue resets progress
      const jFail = store.enqueueJob({ title: 'Fail Progress', type: 'echo', maxRetries: 2 }, 'admin', nowMs + 80_000);
      const f1 = store.claimJob({ machineId: 'progress-box', workerId: 'w1', leaseSeconds: 30 }, nowMs + 80_000)!;
      store.heartbeatJob(
        jFail.id,
        { leaseToken: f1.leaseToken, progressPercent: 65, progressMessage: 'Mid-flight' },
        nowMs + 81_000,
      );
      const failedRequeued = store.failJob(
        jFail.id,
        { leaseToken: f1.leaseToken, errorMessage: 'transient hiccup', retryable: true },
        nowMs + 82_000,
      );
      expect(failedRequeued.status).toBe('queued');
      expect(failedRequeued.progressPercent).toBeNull();
      expect(failedRequeued.progressMessage).toBeNull();
      expect(store.getWorkload(`job-${jFail.id}`, nowMs + 82_000).progressPercent).toBe(0);

      const f2 = store.claimJob({ machineId: 'progress-box', workerId: 'w2', leaseSeconds: 30 }, nowMs + 90_000)!;
      expect(f2.id).toBe(jFail.id);
      expect(f2.progressPercent).toBe(0);
      expect(f2.progressMessage).toBeNull();
      expect(store.getWorkload(`job-${jFail.id}`, nowMs + 90_000).progressPercent).toBe(0);
    } finally {
      store.close();
    }
  });
});
