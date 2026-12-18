import { describe, expect, test } from 'bun:test';
import { createRequestGuard } from '../../src/lib/client/forge-api';
import {
  buildMachineHistoryModel,
  buildQueueThroughputModel,
  buildSparklinePath,
} from '../../src/lib/client/forge-charts';
import {
  buildTokensDeviceHref,
  clampPercent,
  datetimeLocalToIso,
  formatBytes,
  formatDurationMs,
  formatDurationSeconds,
  formatLiveDuration,
  formatPercent,
  formatQuotaValue,
  formatResetCountdown,
  isoToDatetimeLocal,
  normalizeFormText,
  parseActivityFilters,
  parseMachineFilters,
  parseMachineHistoryWindow,
  parseOptionalFiniteNumber,
  parseQueueFilters,
  parseStorageFilters,
  priorityToLane,
  providerSeriesColor,
  resolveEditedResetAt,
  serializeActivityFilters,
  serializeMachineFilters,
  serializeQueueFilters,
  serializeStorageFilters,
  SUBSCRIPTION_PRESETS,
  thresholdTone,
  worstSubscriptionStatus,
} from '../../src/lib/client/forge-format';
import { validateSubscriptionCreateBody } from '../../src/lib/server/forge/validation';
import { safeWebUrl, type MachineMetricsSample, type QueueThroughputBucket } from '../../src/lib/shared/forge';

describe('forge-format helpers', () => {
  test('clamps percentages and formats values cleanly', () => {
    expect(clampPercent(135)).toBe(100);
    expect(clampPercent(-12)).toBe(0);
    expect(clampPercent(Number.NaN)).toBe(0);
    expect(clampPercent(42.5)).toBe(42.5);

    expect(formatPercent(87.4, 1)).toBe('87.4%');
    expect(formatPercent(87.0, 1)).toBe('87%');
    expect(formatPercent(112.6, 0)).toBe('113%');
  });

  test('formats bytes, durations, live durations, and reset countdowns', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024 * 1024 * 16)).toBe('16 MiB');
    expect(formatBytes(1024 ** 3 * 32.5)).toBe('32.5 GiB');

    expect(formatDurationSeconds(45)).toBe('45s');
    expect(formatDurationSeconds(125)).toBe('2m 5s');
    expect(formatDurationSeconds(3665)).toBe('1h 1m');
    expect(formatDurationSeconds(90_000)).toBe('1d 1h');
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(5400)).toBe('5s');

    const start = '2026-12-18T00:00:00.000Z';
    const end = '2026-12-18T00:03:20.000Z';
    expect(formatLiveDuration(start, end, Date.parse('2026-12-18T01:00:00.000Z'))).toBe('3m 20s');
    expect(formatLiveDuration(start, null, Date.parse('2026-12-18T00:01:05.000Z'))).toBe('1m 5s');

    const now = Date.parse('2026-12-18T00:00:00.000Z');
    expect(formatResetCountdown('2026-12-18T00:00:00.000Z', now)).toBe('Resetting…');
    expect(formatResetCountdown('2026-12-18T00:00:45.000Z', now)).toBe('45s');
    expect(formatResetCountdown('2026-12-18T00:12:05.000Z', now)).toBe('12m 05s');
    expect(formatResetCountdown('2026-12-18T03:07:00.000Z', now)).toBe('3h 07m');
    expect(formatResetCountdown('2026-12-20T05:00:00.000Z', now)).toBe('2d 5h');
  });

  test('formats all 4 subscription quota units and priority lanes', () => {
    expect(formatQuotaValue(12.5, 'usd')).toBe('$12.50');
    expect(formatQuotaValue(2_500_000, 'tokens')).toBe('2.5M tok');
    expect(formatQuotaValue(142, 'requests')).toBe('142 req');
    expect(formatQuotaValue(68.4, 'percent')).toBe('68.4%');

    expect(priorityToLane(95)).toBe('critical');
    expect(priorityToLane(80)).toBe('critical');
    expect(priorityToLane(65)).toBe('high');
    expect(priorityToLane(50)).toBe('normal');
    expect(priorityToLane(10)).toBe('low');

    expect(thresholdTone(40)).toBe('healthy');
    expect(thresholdTone(75)).toBe('warning');
    expect(thresholdTone(92)).toBe('critical');
    expect(providerSeriesColor('anthropic', 'claude')).toBe('var(--series-claude)');
    expect(providerSeriesColor('unknown', 'cursor')).toBe('var(--series-cursor)');
  });

  test('computes worstSubscriptionStatus across single-window and dual-window combinations', () => {
    expect(worstSubscriptionStatus({ primaryWindow: { status: 'healthy' } })).toBe('healthy');
    expect(worstSubscriptionStatus({ primaryWindow: { status: 'warning' } })).toBe('warning');
    expect(worstSubscriptionStatus({ primaryWindow: { status: 'critical' } })).toBe('critical');
    expect(worstSubscriptionStatus({ primaryWindow: { status: 'exhausted' } })).toBe('exhausted');
    expect(worstSubscriptionStatus({ primaryWindow: { status: 'healthy' }, secondaryWindow: undefined })).toBe(
      'healthy',
    );

    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'healthy' },
        secondaryWindow: { status: 'healthy' },
      }),
    ).toBe('healthy');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'healthy' },
        secondaryWindow: { status: 'warning' },
      }),
    ).toBe('warning');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'warning' },
        secondaryWindow: { status: 'healthy' },
      }),
    ).toBe('warning');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'warning' },
        secondaryWindow: { status: 'critical' },
      }),
    ).toBe('critical');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'critical' },
        secondaryWindow: { status: 'warning' },
      }),
    ).toBe('critical');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'healthy' },
        secondaryWindow: { status: 'exhausted' },
      }),
    ).toBe('exhausted');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'exhausted' },
        secondaryWindow: { status: 'healthy' },
      }),
    ).toBe('exhausted');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'critical' },
        secondaryWindow: { status: 'exhausted' },
      }),
    ).toBe('exhausted');
    expect(
      worstSubscriptionStatus({
        primaryWindow: { status: 'exhausted' },
        secondaryWindow: { status: 'critical' },
      }),
    ).toBe('exhausted');
  });

  test('converts datetime-local values to ISO-8601 UTC and builds /tokens deep links', () => {
    const iso = datetimeLocalToIso('2026-12-18T14:30');
    expect(iso).not.toBeNull();
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(datetimeLocalToIso('')).toBeNull();
    expect(datetimeLocalToIso('not-a-date')).toBeNull();

    const localBack = isoToDatetimeLocal(iso);
    expect(localBack).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    expect(buildTokensDeviceHref('dev-studio-1')).toBe('/tokens?devices=dev-studio-1');
    expect(buildTokensDeviceHref('dev,with,comma')).toContain('/tokens?devices=');
  });

  test('normalizes Svelte 5 numeric and nullable form inputs without throwing .trim() errors', () => {
    expect(normalizeFormText('  hello  ')).toBe('hello');
    expect(normalizeFormText('   ')).toBe('');
    expect(normalizeFormText('')).toBe('');
    expect(normalizeFormText(0)).toBe('0');
    expect(normalizeFormText(36)).toBe('36');
    expect(normalizeFormText(38.5)).toBe('38.5');
    expect(normalizeFormText(null)).toBe('');
    expect(normalizeFormText(undefined)).toBe('');

    expect(parseOptionalFiniteNumber('')).toBeNull();
    expect(parseOptionalFiniteNumber('   ')).toBeNull();
    expect(parseOptionalFiniteNumber(null)).toBeNull();
    expect(parseOptionalFiniteNumber(undefined)).toBeNull();
    expect(parseOptionalFiniteNumber(0)).toBe(0);
    expect(parseOptionalFiniteNumber('0')).toBe(0);
    expect(parseOptionalFiniteNumber(36)).toBe(36);
    expect(parseOptionalFiniteNumber(' 38.5 ')).toBe(38.5);
    expect(Number.isNaN(parseOptionalFiniteNumber('abc'))).toBe(true);
    expect(Number.isNaN(parseOptionalFiniteNumber(Number.POSITIVE_INFINITY))).toBe(true);
  });

  test('resolves edited reset timestamps without overwriting unanchored reset_at when unchanged', () => {
    // Unchanged prefilled value returns undefined so PATCH omits resetAt and preserves NULL/precision
    expect(resolveEditedResetAt('2026-12-18T14:30', '2026-12-18T14:30')).toBeUndefined();
    expect(resolveEditedResetAt('  2026-12-18T14:30  ', '2026-12-18T14:30')).toBeUndefined();
    expect(resolveEditedResetAt('', '')).toBeUndefined();
    expect(resolveEditedResetAt(null, '')).toBeUndefined();

    // Explicitly cleared returns null so PATCH clears reset_at
    expect(resolveEditedResetAt('', '2026-12-18T14:30')).toBeNull();
    expect(resolveEditedResetAt('   ', '2026-12-18T14:30')).toBeNull();

    // Changed valid datetime returns ISO-8601 UTC string
    const changed = resolveEditedResetAt('2026-12-19T09:15', '2026-12-18T14:30');
    expect(changed).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(changed).toBe(datetimeLocalToIso('2026-12-19T09:15'));

    // Invalid modified datetime returns null
    expect(resolveEditedResetAt('not-a-date', '2026-12-18T14:30')).toBeNull();
  });

  test('sanitizes and round-trips URL filters across /, /activity, /queue, and /storage', () => {
    const mParsed = parseMachineFilters(new URLSearchParams('status=busy&tag=gpu&os=linux&q=studio'));
    expect(mParsed).toEqual({ status: 'busy', tag: 'gpu', os: 'linux', q: 'studio' });
    expect(serializeMachineFilters(mParsed)).toBe('?status=busy&tag=gpu&os=linux&q=studio');
    expect(parseMachineFilters(new URLSearchParams('status=bogus')).status).toBe('all');
    expect(parseMachineHistoryWindow(new URLSearchParams('window=24h'))).toBe('24h');
    expect(parseMachineHistoryWindow(new URLSearchParams('window=999d'))).toBe('1h');

    const aParsed = parseActivityFilters(
      new URLSearchParams('machine=m-1&status=running&harness=claude&q=deploy&sort=started_asc&page=3'),
    );
    expect(aParsed).toEqual({
      machine: 'm-1',
      status: 'running',
      harness: 'claude',
      q: 'deploy',
      sort: 'started_asc',
      page: 3,
      limit: 25,
    });
    expect(serializeActivityFilters(aParsed)).toBe(
      '?machine=m-1&status=running&harness=claude&q=deploy&sort=started_asc&page=3',
    );
    expect(parseActivityFilters(new URLSearchParams('status=invalid&sort=nope&page=-5'))).toEqual({
      machine: '',
      status: 'all',
      harness: '',
      q: '',
      sort: 'updated_desc',
      page: 1,
      limit: 25,
    });

    const qParsed = parseQueueFilters(
      new URLSearchParams('window=6h&status=failed&priority=critical&machine=m-2&q=sync&page=2&job=job-9'),
    );
    expect(serializeQueueFilters(qParsed)).toBe(
      '?window=6h&status=failed&priority=critical&machine=m-2&q=sync&page=2&job=job-9',
    );
    expect(parseQueueFilters(new URLSearchParams('window=bad&priority=extreme')).window).toBe('24h');

    // Storage health MUST reject 'healthy' (backend only accepts all|warning|critical)
    expect(parseStorageFilters(new URLSearchParams('health=healthy')).health).toBe('all');
    const sParsed = parseStorageFilters(new URLSearchParams('machine=m-1&health=critical&q=nvme'));
    expect(serializeStorageFilters(sParsed)).toBe('?machine=m-1&health=critical&q=nvme');
  });

  test('enforces safeWebUrl guard for Activity drawer trace & T3 links', () => {
    expect(safeWebUrl('https://traces.example.com/run/42')).toBe('https://traces.example.com/run/42');
    expect(safeWebUrl('http://127.0.0.1:8787/t3/thread/1')).toBe('http://127.0.0.1:8787/t3/thread/1');
    expect(safeWebUrl('javascript:alert(1)')).toBeNull();
    expect(safeWebUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeWebUrl('https://user:pass@example.com/secret')).toBeNull();
  });
});

describe('SUBSCRIPTION_PRESETS backend validation alignment', () => {
  test('all 7 provider presets pass validateSubscriptionCreateBody cleanly', () => {
    expect(SUBSCRIPTION_PRESETS).toHaveLength(7);
    for (const preset of SUBSCRIPTION_PRESETS) {
      const validated = validateSubscriptionCreateBody({
        provider: preset.provider,
        planName: preset.planName,
        harness: preset.harness,
        billingCycle: preset.billingCycle,
        windowSeconds: preset.windowSeconds,
        quotaUnit: preset.quotaUnit,
        quotaLimit: preset.quotaLimit,
        monthlyPriceUsd: preset.monthlyPriceUsd,
        ...(preset.secondaryWindowSeconds !== undefined && preset.secondaryQuotaLimit !== undefined
          ? {
              secondaryWindowLabel: preset.secondaryWindowLabel,
              secondaryWindowSeconds: preset.secondaryWindowSeconds,
              secondaryQuotaLimit: preset.secondaryQuotaLimit,
            }
          : {}),
      });
      expect(validated.provider).toBe(preset.provider);
      expect(validated.harness).toBe(preset.harness);
      expect(validated.quotaLimit).toBe(preset.quotaLimit);
    }
  });
});

describe('forge-charts D3 geometry builders', () => {
  test('buildQueueThroughputModel handles empty and populated buckets across windows', () => {
    const emptyBuckets: QueueThroughputBucket[] = Array.from({ length: 12 }, (_, idx) => ({
      bucket: new Date(Date.UTC(2026, 11, 18, idx, 0, 0)).toISOString(),
      completed: 0,
      failed: 0,
      enqueued: 0,
    }));
    const emptyModel = buildQueueThroughputModel(emptyBuckets, '1h', 340, 220);
    expect(emptyModel.peak).toBe(0);
    expect(emptyModel.bars).toHaveLength(12);
    expect(emptyModel.xTicks.length).toBeLessThanOrEqual(4);
    expect(emptyModel.enqueuedLinePath.startsWith('M')).toBe(true);

    const populated: QueueThroughputBucket[] = [
      { bucket: '2026-12-12T00:00:00.000Z', completed: 10, failed: 2, enqueued: 14 },
      { bucket: '2026-12-13T00:00:00.000Z', completed: 5, failed: 0, enqueued: 6 },
      { bucket: '2026-12-14T00:00:00.000Z', completed: 8, failed: 1, enqueued: 9 },
    ];
    const popModel = buildQueueThroughputModel(populated, '7d', 720, 220);
    expect(popModel.peak).toBe(14);
    expect(popModel.bars[0]!.completedHeight).toBeGreaterThan(0);
    expect(popModel.bars[0]!.failedHeight).toBeGreaterThan(0);
    expect(popModel.bars[0]!.failedY).toBeLessThan(popModel.bars[0]!.completedY);
    expect(popModel.yTicks.length).toBeGreaterThanOrEqual(2);
  });

  test('buildMachineHistoryModel handles 0, 1 (degenerate timestamp padding), and multiple samples', () => {
    const empty = buildMachineHistoryModel([], '1h', 640, 220);
    expect(empty.points).toHaveLength(0);
    expect(empty.cpuLinePath).toBe('');
    expect(empty.yTicks).toHaveLength(5);

    const sample1: MachineMetricsSample = {
      id: 1,
      machineId: 'm-1',
      recordedAt: '2026-12-18T02:00:00.000Z',
      cpuPercent: 45,
      memoryUsedBytes: 8_000_000_000,
      memoryTotalBytes: 16_000_000_000,
      loadAvg1m: 1.2,
      activeWorkloads: 2,
      activeSlots: 1,
    };
    const single = buildMachineHistoryModel([sample1], '1h', 640, 220);
    expect(single.points).toHaveLength(1);
    expect(Number.isFinite(single.points[0]!.x)).toBe(true);
    expect(single.points[0]!.memPercent).toBe(50);

    const sample2: MachineMetricsSample = {
      ...sample1,
      id: 2,
      recordedAt: '2026-12-18T02:05:00.000Z',
      cpuPercent: 72,
      memoryUsedBytes: 12_000_000_000,
    };
    const multi = buildMachineHistoryModel([sample2, sample1], '24h', 640, 220);
    expect(multi.points).toHaveLength(2);
    expect(multi.points[0]!.sample.id).toBe(1);
    expect(multi.points[1]!.sample.id).toBe(2);
    expect(multi.cpuLinePath.startsWith('M')).toBe(true);
    expect(multi.memLinePath.startsWith('M')).toBe(true);
  });

  test('buildSparklinePath handles empty, single, and clamped multi-point arrays', () => {
    expect(buildSparklinePath([]).linePath).toBe('');
    const one = buildSparklinePath([50]);
    expect(one.linePath.startsWith('M')).toBe(true);
    expect(one.lastPoint).not.toBeNull();

    const many = buildSparklinePath([-5, 25, 50, 120]);
    expect(many.linePath.startsWith('M')).toBe(true);
    expect(many.areaPath.startsWith('M')).toBe(true);
    expect(many.lastPoint).not.toBeNull();
  });
});

describe('createRequestGuard stale/aborted fetch race protection (U3)', () => {
  test('prevents slower aborted request from overwriting newer state or clearing newer loading flag', async () => {
    const guard = createRequestGuard();
    let committed = 'initial';
    let refreshing = false;

    const deferredA = Promise.withResolvers<string>();
    const deferredB = Promise.withResolvers<string>();

    const run = async (payloadPromise: Promise<string>) => {
      const controller = guard.begin();
      refreshing = true;
      try {
        // Simulate secondary .catch(() => null) or late body resolution where abort does not throw
        const result = await payloadPromise;
        if (!guard.isCurrent(controller)) return;
        committed = result;
      } finally {
        if (guard.release(controller)) {
          refreshing = false;
        }
      }
    };

    const reqA = run(deferredA.promise);
    const reqB = run(deferredB.promise);

    // Request B resolves first with filtered result
    deferredB.resolve('filtered-B');
    await reqB;
    expect(committed).toBe('filtered-B');
    expect(refreshing).toBe(false);

    // Stale Request A resolves later with unfiltered result -> must NOT overwrite committed state
    deferredA.resolve('stale-unfiltered-A');
    await reqA;
    expect(committed).toBe('filtered-B');
    expect(refreshing).toBe(false);
  });

  test('abort() on unmount prevents in-flight response from committing state', async () => {
    const guard = createRequestGuard();
    const controller = guard.begin();
    expect(guard.isCurrent(controller)).toBe(true);

    guard.abort();
    expect(controller.signal.aborted).toBe(true);
    expect(guard.isCurrent(controller)).toBe(false);
    expect(guard.release(controller)).toBe(false);
  });
});
