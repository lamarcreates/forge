import { describe, expect, test } from 'bun:test';
import type { SubscriptionListResponse, SubscriptionView } from '../../src/lib/shared/forge';
import {
  formatQuotaValue,
  formatResetCountdown,
  formatSubscriptionsReport,
  renderProgressBar,
} from '../../src/cli/subs';

const makeSub = (overrides: Partial<SubscriptionView> = {}): SubscriptionView => ({
  id: 'sub-1',
  provider: 'anthropic',
  planName: 'Claude Max',
  accountLabel: 'Primary',
  harness: 'claude',
  billingCycle: 'rolling_5h',
  quotaUnit: 'usd',
  monthlyPriceUsd: 200,
  enabled: true,
  primaryWindow: {
    label: '5h Rolling',
    windowSeconds: 18_000,
    used: 36,
    limit: 45,
    remaining: 9,
    percentUsed: 80,
    percentRemaining: 20,
    status: 'warning',
    resetAt: '2026-12-18T12:15:00.000Z',
    resetsInSeconds: 8100,
    source: 'override',
  },
  secondaryWindow: {
    label: 'Weekly',
    windowSeconds: 604_800,
    used: 150,
    limit: 250,
    remaining: 100,
    percentUsed: 60,
    percentRemaining: 40,
    status: 'healthy',
    resetAt: '2026-12-22T16:00:00.000Z',
    resetsInSeconds: 367_200,
    source: 'usage_events',
  },
  apiEquivalentUsd: 342.1,
  valueRatio: 1.71,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
  ...overrides,
});

describe('subs terminal formatting', () => {
  test('renderProgressBar handles 0%, partial, 100%, >100%, negative, and NaN', () => {
    expect(renderProgressBar(0)).toBe('[░░░░░░░░░░]');
    expect(renderProgressBar(50)).toBe('[█████░░░░░]');
    expect(renderProgressBar(80)).toBe('[████████░░]');
    expect(renderProgressBar(100)).toBe('[██████████]');
    expect(renderProgressBar(145)).toBe('[██████████]');
    expect(renderProgressBar(-25)).toBe('[░░░░░░░░░░]');
    expect(renderProgressBar(Number.NaN)).toBe('[░░░░░░░░░░]');
    expect(renderProgressBar(50, 4)).toBe('[██░░]');
  });

  test('formatQuotaValue formats all 4 quota units cleanly', () => {
    expect(formatQuotaValue(36, 'usd')).toBe('$36.00');
    expect(formatQuotaValue(1_500_000, 'tokens')).toBe('1.5M tok');
    expect(formatQuotaValue(250, 'requests')).toBe('250 req');
    expect(formatQuotaValue(78.5, 'percent')).toBe('78.5%');
  });

  test('formatResetCountdown formats days, hours, minutes, seconds, and past timestamps', () => {
    const now = Date.parse('2026-12-18T10:00:00.000Z');
    expect(formatResetCountdown('2026-12-22T16:00:00.000Z', now)).toBe('4d 6h');
    expect(formatResetCountdown('2026-12-18T12:15:00.000Z', now)).toBe('2h 15m');
    expect(formatResetCountdown('2026-12-18T10:05:09.000Z', now)).toBe('5m 09s');
    expect(formatResetCountdown('2026-12-18T10:00:42.000Z', now)).toBe('42s');
    expect(formatResetCountdown('2026-12-18T09:59:00.000Z', now)).toBe('resetting…');
  });

  test('formatSubscriptionsReport renders actionable empty state when no plans exist', () => {
    const empty: SubscriptionListResponse = {
      subscriptions: [],
      summary: {
        totalActive: 0,
        totalMonthlyCostUsd: 0,
        totalApiEquivalentUsd: 0,
        warningCount: 0,
        criticalCount: 0,
        exhaustedCount: 0,
      },
    };
    const text = formatSubscriptionsReport(empty);
    expect(text).toContain('No active subscriptions configured.');
    expect(text).toContain('forge subs add');
  });

  test('formatSubscriptionsReport renders T3-style bars, dual windows, value ratio, and countdowns', () => {
    const now = Date.parse('2026-12-18T10:00:00.000Z');
    const response: SubscriptionListResponse = {
      subscriptions: [makeSub()],
      summary: {
        totalActive: 1,
        totalMonthlyCostUsd: 200,
        totalApiEquivalentUsd: 342.1,
        warningCount: 1,
        criticalCount: 0,
        exhaustedCount: 0,
      },
    };
    const text = formatSubscriptionsReport(response, now);
    expect(text).toContain('Forge Subscriptions · 1 active plan · $200.00/mo · API equiv $342.10 · 1 warning');
    expect(text).toContain('Claude Max [Primary] (anthropic · claude) [warning]');
    expect(text).toContain('1.71x value');
    expect(text).toContain('[████████░░]');
    expect(text).toContain('80% used ·  20% left');
    expect(text).toContain('$36.00 / $45.00');
    expect(text).toContain('resets in 2h 15m');
    expect(text).toContain('[██████░░░░]');
    expect(text).toContain('resets in 4d 6h');
  });
});
