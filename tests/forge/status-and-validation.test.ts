import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_JOB_LEASE_SECONDS,
  DEFAULT_STORAGE_CRIT_PERCENT,
  DEFAULT_STORAGE_WARN_PERCENT,
  MAX_JOB_PAYLOAD_BYTES,
  MAX_LOG_TAIL_BYTES,
  safeTraceUrl,
  safeWebUrl,
} from '../../src/lib/shared/forge';
import { getForgeConfig, openForgeStore } from '../../src/lib/server/forge/runtime';
import {
  classifyStorageHealth,
  computeMachineStatus,
  computeStorageUtilization,
} from '../../src/lib/server/forge/status';
import {
  ForgeStoreError,
  capLogTail,
  parsePagination,
  validateHeartbeatBody,
  validateJobClaimBody,
  validateJobCreateBody,
  validateStorageVolumeInput,
  validateSubscriptionCreateBody,
  validateWorkloadCreateBody,
  validateWorkloadPatchBody,
} from '../../src/lib/server/forge/validation';

const defaultConfig = {
  heartbeatStaleSeconds: DEFAULT_HEARTBEAT_STALE_SECONDS,
  heartbeatOfflineSeconds: DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
};

describe('Forge status & staleness engine', () => {
  const baseNowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const heartbeatAtOffset = (secondsAgo: number) => new Date(baseNowMs - secondsAgo * 1000).toISOString();

  test('staleness boundaries: 0s, 59s, 60s, 120s, 121s', () => {
    const base = {
      reportedStatus: 'online' as const,
      draining: false,
      cpuPercent: 25,
      memoryUsedBytes: 4_000,
      memoryTotalBytes: 16_000,
      activeWorkloadsCount: 0,
      runningJobsCount: 0,
      hasCriticalDisk: false,
    };

    const s0 = computeMachineStatus({ ...base, lastHeartbeatAt: heartbeatAtOffset(0) }, defaultConfig, baseNowMs);
    expect(s0.effectiveStatus).toBe('idle');
    expect(s0.staleSeconds).toBe(0);
    expect(s0.isOnline).toBe(true);

    const s59 = computeMachineStatus({ ...base, lastHeartbeatAt: heartbeatAtOffset(59) }, defaultConfig, baseNowMs);
    expect(s59.effectiveStatus).toBe('idle');
    expect(s59.staleSeconds).toBe(59);
    expect(s59.isOnline).toBe(true);

    const s60 = computeMachineStatus({ ...base, lastHeartbeatAt: heartbeatAtOffset(60) }, defaultConfig, baseNowMs);
    expect(s60.effectiveStatus).toBe('degraded');
    expect(s60.staleSeconds).toBe(60);
    expect(s60.isOnline).toBe(true);

    const s120 = computeMachineStatus({ ...base, lastHeartbeatAt: heartbeatAtOffset(120) }, defaultConfig, baseNowMs);
    expect(s120.effectiveStatus).toBe('degraded');
    expect(s120.staleSeconds).toBe(120);
    expect(s120.isOnline).toBe(true);

    const s121 = computeMachineStatus({ ...base, lastHeartbeatAt: heartbeatAtOffset(121) }, defaultConfig, baseNowMs);
    expect(s121.effectiveStatus).toBe('offline');
    expect(s121.staleSeconds).toBe(121);
    expect(s121.isOnline).toBe(false);
  });

  test('exact-millisecond staleness boundaries for short (2s/4s) and default (60s/120s) thresholds', () => {
    const base = {
      reportedStatus: 'online' as const,
      draining: false,
      cpuPercent: 10,
      memoryUsedBytes: 1_000,
      memoryTotalBytes: 16_000,
      activeWorkloadsCount: 0,
      runningJobsCount: 0,
      hasCriticalDisk: false,
    };
    const atMsAgo = (ms: number) => new Date(baseNowMs - ms).toISOString();

    const shortConfig = { heartbeatStaleSeconds: 2, heartbeatOfflineSeconds: 4 };
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(0) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'idle',
      isOnline: true,
      staleSeconds: 0,
    });
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(1_999) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'idle',
      isOnline: true,
      staleSeconds: 1,
    });
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(2_000) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'degraded',
      isOnline: true,
      staleSeconds: 2,
    });
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(4_000) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'degraded',
      isOnline: true,
      staleSeconds: 4,
    });
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(4_001) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'offline',
      isOnline: false,
      staleSeconds: 4,
    });
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(4_610) }, shortConfig, baseNowMs)).toMatchObject({
      effectiveStatus: 'offline',
      isOnline: false,
      staleSeconds: 4,
    });

    // Default 60s/120s exact millisecond edges
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(59_999) }, defaultConfig, baseNowMs)).toMatchObject(
      {
        effectiveStatus: 'idle',
        isOnline: true,
      },
    );
    expect(computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(60_000) }, defaultConfig, baseNowMs)).toMatchObject(
      {
        effectiveStatus: 'degraded',
        isOnline: true,
      },
    );
    expect(
      computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(120_000) }, defaultConfig, baseNowMs),
    ).toMatchObject({
      effectiveStatus: 'degraded',
      isOnline: true,
    });
    expect(
      computeMachineStatus({ ...base, lastHeartbeatAt: atMsAgo(120_001) }, defaultConfig, baseNowMs),
    ).toMatchObject({
      effectiveStatus: 'offline',
      isOnline: false,
      staleSeconds: 120,
    });
  });

  test('effective status precedence: offline > degraded > busy > idle with orthogonal draining', () => {
    const fresh = heartbeatAtOffset(5);

    // Degraded overrides busy (critical CPU >= 95)
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'online',
          draining: true,
          cpuPercent: 95,
          memoryUsedBytes: 100,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 2,
          runningJobsCount: 1,
          hasCriticalDisk: false,
        },
        defaultConfig,
        baseNowMs,
      ),
    ).toMatchObject({ effectiveStatus: 'degraded', isOnline: true, draining: true });

    // Degraded by RAM >= 95%
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'online',
          draining: false,
          cpuPercent: 10,
          memoryUsedBytes: 950,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        defaultConfig,
        baseNowMs,
      ).effectiveStatus,
    ).toBe('degraded');

    // Degraded by critical disk
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'online',
          draining: false,
          cpuPercent: 10,
          memoryUsedBytes: 100,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: true,
        },
        defaultConfig,
        baseNowMs,
      ).effectiveStatus,
    ).toBe('degraded');

    // Degraded by reportedStatus
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'degraded',
          draining: false,
          cpuPercent: 10,
          memoryUsedBytes: 100,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        defaultConfig,
        baseNowMs,
      ).effectiveStatus,
    ).toBe('degraded');

    // Busy by CPU >= 70%
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'online',
          draining: false,
          cpuPercent: 70,
          memoryUsedBytes: 100,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        defaultConfig,
        baseNowMs,
      ).effectiveStatus,
    ).toBe('busy');

    // Busy by activeWorkloads > 0 or runningJobs > 0
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: fresh,
          reportedStatus: 'draining',
          draining: false,
          cpuPercent: 5,
          memoryUsedBytes: 100,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 1,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        defaultConfig,
        baseNowMs,
      ),
    ).toMatchObject({ effectiveStatus: 'busy', isOnline: true, draining: true });

    // Offline beats degraded & busy
    expect(
      computeMachineStatus(
        {
          lastHeartbeatAt: heartbeatAtOffset(200),
          reportedStatus: 'degraded',
          draining: true,
          cpuPercent: 99,
          memoryUsedBytes: 990,
          memoryTotalBytes: 1000,
          activeWorkloadsCount: 3,
          runningJobsCount: 2,
          hasCriticalDisk: true,
        },
        defaultConfig,
        baseNowMs,
      ),
    ).toMatchObject({ effectiveStatus: 'offline', isOnline: false, draining: true });
  });

  test('storage utilization zero-byte safety and threshold boundaries', () => {
    expect(computeStorageUtilization(0, 0)).toBe(0);
    expect(computeStorageUtilization(100, 0)).toBe(0);
    expect(computeStorageUtilization(-50, 1000)).toBe(0);
    expect(computeStorageUtilization(799, 1000)).toBe(79.9);
    expect(computeStorageUtilization(800, 1000)).toBe(80);
    expect(computeStorageUtilization(899, 1000)).toBe(89.9);
    expect(computeStorageUtilization(900, 1000)).toBe(90);

    const thresholds = { warnPercent: DEFAULT_STORAGE_WARN_PERCENT, critPercent: DEFAULT_STORAGE_CRIT_PERCENT };
    expect(classifyStorageHealth(0, thresholds)).toBe('healthy');
    expect(classifyStorageHealth(79.9, thresholds)).toBe('healthy');
    expect(classifyStorageHealth(80.0, thresholds)).toBe('warning');
    expect(classifyStorageHealth(89.9, thresholds)).toBe('warning');
    expect(classifyStorageHealth(90.0, thresholds)).toBe('critical');
    expect(classifyStorageHealth(100, thresholds)).toBe('critical');
  });
});

describe('Forge validation & runtime config', () => {
  test('safeWebUrl allows http/https and rejects unsafe schemes, credentials, and control chars', () => {
    expect(safeWebUrl('https://forge.example.com/traces/123?tab=logs')).toBe(
      'https://forge.example.com/traces/123?tab=logs',
    );
    expect(safeWebUrl('http://127.0.0.1:8787/activity')).toBe('http://127.0.0.1:8787/activity');

    expect(safeWebUrl('javascript:alert(1)')).toBeNull();
    expect(safeWebUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeWebUrl('file:///etc/passwd')).toBeNull();
    expect(safeWebUrl('ftp://files.example.com/a')).toBeNull();
    expect(safeWebUrl('https://user:pass@example.com/path')).toBeNull();
    expect(safeWebUrl('https://user@example.com/path')).toBeNull();
    expect(safeWebUrl('https://example.com/a\nb')).toBeNull();
    expect(safeWebUrl('https://example.com/a\tb')).toBeNull();
    expect(safeWebUrl('/relative/path')).toBeNull();
    expect(safeWebUrl('')).toBeNull();
    expect(safeWebUrl(`https://example.com/${'a'.repeat(2100)}`)).toBeNull();
  });

  test('safeTraceUrl allows http/https and safe root-relative paths while rejecting open redirects and unsafe schemes', () => {
    expect(safeTraceUrl('https://forge.example.com/traces/123?tab=logs')).toBe(
      'https://forge.example.com/traces/123?tab=logs',
    );
    expect(safeTraceUrl('http://127.0.0.1:8787/activity')).toBe('http://127.0.0.1:8787/activity');
    expect(safeTraceUrl('/tokens?range=7d')).toBe('/tokens?range=7d');
    expect(safeTraceUrl('/machines/box-1#metrics')).toBe('/machines/box-1#metrics');
    expect(safeTraceUrl('/')).toBe('/');

    expect(safeTraceUrl('//evil.com/phish')).toBeNull();
    expect(safeTraceUrl('///evil.com/phish')).toBeNull();
    expect(safeTraceUrl('/\\evil.com/phish')).toBeNull();
    expect(safeTraceUrl('/foo/..//evil.com')).toBeNull();
    expect(safeTraceUrl('javascript:alert(1)')).toBeNull();
    expect(safeTraceUrl('JAVASCRIPT:fetch("https://evil.test")')).toBeNull();
    expect(safeTraceUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeTraceUrl('vbscript:msgbox(1)')).toBeNull();
    expect(safeTraceUrl('file:///etc/passwd')).toBeNull();
    expect(safeTraceUrl('ftp://files.example.com/a')).toBeNull();
    expect(safeTraceUrl('relative/no-slash')).toBeNull();
    expect(safeTraceUrl('/tokens?a=1 b=2')).toBeNull();
    expect(safeTraceUrl('/tokens\nfoo')).toBeNull();
    expect(safeTraceUrl('/tokens\tfoo')).toBeNull();
    expect(safeTraceUrl('https://user:pass@example.com/path')).toBeNull();
    expect(safeTraceUrl('')).toBeNull();
    expect(safeTraceUrl(`/${'a'.repeat(2100)}`)).toBeNull();

    const created = validateWorkloadCreateBody({
      machineId: 'm1',
      title: 'Internal Trace Link',
      traceUrl: '/tokens?range=7d',
    });
    expect(created.traceUrl).toBe('/tokens?range=7d');

    const patched = validateWorkloadPatchBody({
      traceUrl: '/machines/m1?window=24h',
    });
    expect(patched.traceUrl).toBe('/machines/m1?window=24h');

    for (const bad of [
      '//evil.com/x',
      '/\\evil.com/x',
      'javascript:alert(1)',
      'data:text/html,<svg>',
      'relative/path',
    ]) {
      expect(() =>
        validateWorkloadCreateBody({
          machineId: 'm1',
          title: 'Bad Trace',
          traceUrl: bad,
        }),
      ).toThrow(ForgeStoreError);
      expect(() => validateWorkloadPatchBody({ traceUrl: bad })).toThrow(ForgeStoreError);
    }
  });

  test('capLogTail preserves newest <= 64 KB UTF-8 bytes without splitting multibyte chars or surrogate pairs', () => {
    const short = 'hello world';
    expect(capLogTail(short)).toBe(short);

    // 4-byte emoji (surrogate pair in UTF-16) repeated > 64 KB
    const emoji = '🔥';
    const bigEmoji = emoji.repeat(20_000); // 80,000 UTF-8 bytes
    const capped = capLogTail(bigEmoji, MAX_LOG_TAIL_BYTES);
    expect(Buffer.byteLength(capped, 'utf8')).toBeLessThanOrEqual(MAX_LOG_TAIL_BYTES);
    expect(Buffer.byteLength(capped, 'utf8')).toBe(65_536);
    expect(capped.startsWith(emoji)).toBe(true);
    expect(capped.endsWith(emoji)).toBe(true);

    // Mixed ASCII + 3-byte CJK keeping tail marker intact
    const prefix = '漢'.repeat(25_000); // 75,000 bytes
    const suffix = 'END-MARKER-42';
    const cappedMixed = capLogTail(prefix + suffix, MAX_LOG_TAIL_BYTES);
    expect(Buffer.byteLength(cappedMixed, 'utf8')).toBeLessThanOrEqual(MAX_LOG_TAIL_BYTES);
    expect(cappedMixed.endsWith(suffix)).toBe(true);
    // Verify valid UTF-8 round-trip (no replacement character U+FFFD)
    expect(Buffer.from(cappedMixed, 'utf8').toString('utf8')).toBe(cappedMixed);
  });

  test('validates heartbeat, workload, job payload cap, and subscription inputs strictly', () => {
    expect(() =>
      validateHeartbeatBody({
        machineId: 'm1',
        hostname: 'box',
        os: 'linux',
        arch: 'x64',
        cpuCores: 8,
        cpuPercent: 101,
        memoryUsedBytes: 100,
        memoryTotalBytes: 200,
        loadAvg: [1, 1, 1],
        uptimeSeconds: 10,
      }),
    ).toThrow(ForgeStoreError);

    expect(() =>
      validateHeartbeatBody({
        machineId: 'm1',
        hostname: 'box',
        os: 'linux',
        arch: 'x64',
        cpuCores: 8,
        cpuPercent: 20,
        memoryUsedBytes: 300,
        memoryTotalBytes: 200,
        loadAvg: [1, 1, 1],
        uptimeSeconds: 10,
      }),
    ).toThrow(ForgeStoreError);

    expect(() =>
      validateWorkloadCreateBody({
        machineId: 'm1',
        title: 'Bad Trace',
        traceUrl: 'javascript:alert(1)',
      }),
    ).toThrow(ForgeStoreError);

    expect(() =>
      validateJobCreateBody({
        title: 'Oversized job',
        type: 'echo',
        payload: { data: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES + 10) },
      }),
    ).toThrow(ForgeStoreError);

    expect(() =>
      validateSubscriptionCreateBody({
        provider: 'anthropic',
        planName: 'Pro',
        harness: 'claude',
        billingCycle: 'rolling_5h',
        quotaUnit: 'usd',
        quotaLimit: 0,
      }),
    ).toThrow(ForgeStoreError);

    expect(() =>
      validateSubscriptionCreateBody({
        provider: 'anthropic',
        planName: 'Pro',
        harness: 'claude',
        billingCycle: 'custom',
        quotaUnit: 'usd',
        quotaLimit: 50,
      }),
    ).toThrow(ForgeStoreError);
  });

  test('getForgeConfig parses env overrides and enforces invariants', () => {
    const defaults = getForgeConfig({});
    expect(defaults).toEqual({
      heartbeatStaleSeconds: DEFAULT_HEARTBEAT_STALE_SECONDS,
      heartbeatOfflineSeconds: DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
      storageWarnPercent: DEFAULT_STORAGE_WARN_PERCENT,
      storageCritPercent: DEFAULT_STORAGE_CRIT_PERCENT,
      jobLeaseSeconds: DEFAULT_JOB_LEASE_SECONDS,
    });

    const custom = getForgeConfig({
      FORGE_HEARTBEAT_STALE_SECONDS: '90',
      FORGE_HEARTBEAT_OFFLINE_SECONDS: '50', // must clamp >= stale + 1
      FORGE_STORAGE_WARN_PERCENT: '85',
      FORGE_STORAGE_CRIT_PERCENT: '70', // must clamp >= warn
      FORGE_JOB_LEASE_SECONDS: '120',
    });
    expect(custom.heartbeatStaleSeconds).toBe(90);
    expect(custom.heartbeatOfflineSeconds).toBe(91);
    expect(custom.storageWarnPercent).toBe(85);
    expect(custom.storageCritPercent).toBe(85);
    expect(custom.jobLeaseSeconds).toBe(120);
  });

  test('parsePagination rejects non-numeric suffixes and invalid numbers with 400 INVALID_INPUT', () => {
    expect(parsePagination(new URL('http://127.0.0.1:8787/api/workloads'))).toEqual({ page: 1, limit: 50 });
    expect(parsePagination(new URL('http://127.0.0.1:8787/api/workloads?page=2&limit=25'))).toEqual({
      page: 2,
      limit: 25,
    });

    for (const query of ['?page=1abc', '?limit=10px', '?page=-1', '?page=0', '?limit=0', '?limit=999']) {
      let caught: unknown;
      try {
        parsePagination(new URL(`http://127.0.0.1:8787/api/workloads${query}`));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForgeStoreError);
      expect((caught as ForgeStoreError).status).toBe(400);
      expect((caught as ForgeStoreError).code).toBe('INVALID_INPUT');
    }
  });

  test('FORGE_JOB_LEASE_SECONDS honors values down to 1s while falling back on invalid values and keeping claim body 10..600', async () => {
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: '2' }).jobLeaseSeconds).toBe(2);
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: '1' }).jobLeaseSeconds).toBe(1);
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: '0' }).jobLeaseSeconds).toBe(DEFAULT_JOB_LEASE_SECONDS);
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: '-5' }).jobLeaseSeconds).toBe(DEFAULT_JOB_LEASE_SECONDS);
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: 'abc' }).jobLeaseSeconds).toBe(DEFAULT_JOB_LEASE_SECONDS);
    expect(getForgeConfig({ FORGE_JOB_LEASE_SECONDS: '999' }).jobLeaseSeconds).toBe(600);

    // Request-body leaseSeconds still enforces 10..600 per PROJECT.md § 3
    let bodyErr: unknown;
    try {
      validateJobClaimBody({ machineId: 'm1', workerId: 'w1', leaseSeconds: 5 });
    } catch (err) {
      bodyErr = err;
    }
    expect(bodyErr).toBeInstanceOf(ForgeStoreError);
    expect((bodyErr as ForgeStoreError).status).toBe(400);
    expect((bodyErr as ForgeStoreError).code).toBe('INVALID_INPUT');

    // ForgeStore honors jobLeaseSeconds: 2 when claim omits leaseSeconds
    const dir = await mkdtemp(join(tmpdir(), 'forge-lease-env-'));
    const store = openForgeStore({ dataDirectory: dir, config: { jobLeaseSeconds: 2 } });
    try {
      expect(store.config.jobLeaseSeconds).toBe(2);
      const t0 = Date.parse('2026-12-18T12:00:00.000Z');
      store.recordHeartbeat(
        {
          machineId: 'lease-m1',
          hostname: 'lease-m1',
          os: 'linux',
          arch: 'x64',
          cpuCores: 4,
          cpuPercent: 10,
          memoryUsedBytes: 1000,
          memoryTotalBytes: 4000,
          loadAvg: [0.1, 0.1, 0.1],
          uptimeSeconds: 100,
        },
        t0,
      );
      const created = store.enqueueJob({ title: 'Short lease job', type: 'noop', maxRetries: 2 }, 'admin', t0);
      const claim1 = store.claimJob({ machineId: 'lease-m1', workerId: 'w1' }, t0);
      expect(claim1?.id).toBe(created.id);
      expect(claim1?.leaseExpiresAt).toBe(new Date(t0 + 2_000).toISOString());

      // After 2.5s, lease has expired and is reclaimed by next worker
      const claim2 = store.claimJob({ machineId: 'lease-m1', workerId: 'w2' }, t0 + 2_500);
      expect(claim2?.id).toBe(created.id);
      expect(claim2?.attempts).toBe(2);
      expect(claim2?.leaseToken).not.toBe(claim1?.leaseToken);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('validateHeartbeatBody requires cpuCores >= 1', () => {
    let zeroErr: unknown;
    try {
      validateHeartbeatBody({
        machineId: 'm1',
        hostname: 'box',
        os: 'linux',
        arch: 'x64',
        cpuCores: 0,
        cpuPercent: 10,
        memoryUsedBytes: 100,
        memoryTotalBytes: 200,
        loadAvg: [0.5, 0.5, 0.5],
        uptimeSeconds: 10,
      });
    } catch (err) {
      zeroErr = err;
    }
    expect(zeroErr).toBeInstanceOf(ForgeStoreError);
    expect((zeroErr as ForgeStoreError).status).toBe(400);
    expect((zeroErr as ForgeStoreError).code).toBe('INVALID_INPUT');

    const valid = validateHeartbeatBody({
      machineId: 'm1',
      hostname: 'box',
      os: 'linux',
      arch: 'x64',
      cpuCores: 1,
      cpuPercent: 10,
      memoryUsedBytes: 100,
      memoryTotalBytes: 200,
      loadAvg: [0.5, 0.5, 0.5],
      uptimeSeconds: 10,
    });
    expect(valid.cpuCores).toBe(1);
  });

  test('validateStorageVolumeInput enforces usedBytes <= totalBytes even when totalBytes === 0', () => {
    const emptyVol = validateStorageVolumeInput(
      { mountPoint: '/mnt/empty', totalBytes: 0, usedBytes: 0, availableBytes: 0 },
      0,
    );
    expect(emptyVol.totalBytes).toBe(0);
    expect(emptyVol.usedBytes).toBe(0);

    let invalidErr: unknown;
    try {
      validateStorageVolumeInput({ mountPoint: '/mnt/empty', totalBytes: 0, usedBytes: 1, availableBytes: 0 }, 0);
    } catch (err) {
      invalidErr = err;
    }
    expect(invalidErr).toBeInstanceOf(ForgeStoreError);
    expect((invalidErr as ForgeStoreError).status).toBe(400);
    expect((invalidErr as ForgeStoreError).code).toBe('INVALID_INPUT');
  });
});
