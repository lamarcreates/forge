import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type {
  SubscriptionBillingCycle,
  SubscriptionCreateInput,
  SubscriptionHealthStatus,
  SubscriptionListResponse,
  SubscriptionPatchInput,
  SubscriptionQuotaUnit,
  SubscriptionSnapshotInput,
  SubscriptionSnapshotUpsertResponse,
  SubscriptionView,
  SubscriptionWindowView,
} from '#lib/shared/forge';
import { ForgeStoreError, resolveDefaultWindowSeconds } from './validation';

export interface SubscriptionRow {
  readonly id: string;
  readonly provider: string;
  readonly plan_name: string;
  readonly account_label: string;
  readonly harness: string;
  readonly billing_cycle: SubscriptionBillingCycle;
  readonly window_seconds: number;
  readonly reset_at: string | null;
  readonly quota_unit: SubscriptionQuotaUnit;
  readonly quota_limit: number;
  readonly monthly_price_usd: number;
  readonly override_used: number | null;
  readonly override_updated_at: string | null;
  readonly secondary_window_label: string | null;
  readonly secondary_window_seconds: number | null;
  readonly secondary_quota_limit: number | null;
  readonly secondary_override_used: number | null;
  readonly secondary_reset_at: string | null;
  readonly enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface UsageEventAggregate {
  readonly costUsd: number;
  readonly tokens: number;
  readonly requests: number;
  readonly earliestTimestampMs: number | null;
}

interface RawUsageEventRow {
  readonly device_id: string;
  readonly id: string;
  readonly timestamp: string;
  readonly payload: string;
}

interface ParsedEventMetrics {
  readonly deviceId: string;
  readonly tokenTotal: number;
  readonly costUsd: number;
  readonly requests: number;
  readonly timestampMs: number;
}

const OVERRIDE_FUTURE_SKEW_MS = 60_000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const hasTable = (db: Database, tableName: string): boolean =>
  db
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) !== null;

const defaultPrimaryWindowLabel = (cycle: SubscriptionBillingCycle): string => {
  switch (cycle) {
    case 'rolling_5h':
      return '5h Rolling';
    case 'rolling_24h':
      return '24h Rolling';
    case 'weekly':
      return 'Weekly';
    case 'monthly':
      return 'Monthly';
    case 'custom':
      return 'Custom';
  }
};

const formatDurationLabel = (windowSeconds: number): string => {
  if (windowSeconds === 18_000) return '5h Window';
  if (windowSeconds === 86_400) return '24h Window';
  if (windowSeconds === 604_800) return 'Weekly';
  if (windowSeconds === 2_592_000) return 'Monthly';
  if (windowSeconds % 86_400 === 0) return `${windowSeconds / 86_400}d Window`;
  if (windowSeconds % 3_600 === 0) return `${windowSeconds / 3_600}h Window`;
  return `${windowSeconds}s Window`;
};

const MAX_FINITE_PERCENT = 1_000_000;

const roundScaled = (value: number, scale: number): number => {
  if (!Number.isFinite(value)) return 0;
  const scaled = value * scale;
  if (!Number.isFinite(scaled)) return value;
  return Math.round(scaled) / scale;
};

const roundUsageValue = (value: number, unit: SubscriptionQuotaUnit): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (unit === 'tokens' || unit === 'requests') {
    const rounded = Math.round(value);
    return Number.isFinite(rounded) ? rounded : value;
  }
  return roundScaled(value, 10_000);
};

const computePercentUsed = (used: number, limit: number): number => {
  if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(limit) || limit <= 0) return 0;
  const scaled = (used / limit) * 1000;
  if (!Number.isFinite(scaled)) return MAX_FINITE_PERCENT;
  return Math.max(0, Math.round(scaled) / 10);
};

const computePercentRemaining = (used: number, limit: number): number => {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return 0;
  if (used >= limit) return 0;
  if (used <= 0) return 100;
  const scaled = ((limit - used) / limit) * 1000;
  if (!Number.isFinite(scaled)) return 0;
  return Math.min(100, Math.max(0, Math.round(scaled) / 10));
};

const classifySubscriptionStatus = (percentUsed: number): SubscriptionHealthStatus => {
  if (percentUsed >= 100) return 'exhausted';
  if (percentUsed >= 90) return 'critical';
  if (percentUsed >= 80) return 'warning';
  return 'healthy';
};

const statusSeverity = (status: SubscriptionHealthStatus): number => {
  switch (status) {
    case 'healthy':
      return 0;
    case 'warning':
      return 1;
    case 'critical':
      return 2;
    case 'exhausted':
      return 3;
  }
};

const addUtcMonthsClamped = (baseMs: number, deltaMonths: number): number => {
  const d = new Date(baseMs);
  const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d.getUTCDate(), maxDay);
  return Date.UTC(
    targetYear,
    targetMonth,
    clampedDay,
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds(),
  );
};

const resolveWindowBounds = (
  cycle: SubscriptionBillingCycle | 'secondary',
  windowSeconds: number,
  explicitResetAt: string | null,
  nowMs: number,
): { readonly windowStartMs: number; readonly resetMs: number; readonly isRollingUnanchored: boolean } => {
  const windowMs = windowSeconds * 1000;

  if (explicitResetAt !== null) {
    const anchorMs = Date.parse(explicitResetAt);
    if (Number.isFinite(anchorMs)) {
      if (cycle === 'monthly') {
        let step = 0;
        let resetMs = anchorMs;
        if (resetMs <= nowMs) {
          const anchorDate = new Date(anchorMs);
          const nowDate = new Date(nowMs);
          const approxMonths =
            (nowDate.getUTCFullYear() - anchorDate.getUTCFullYear()) * 12 +
            (nowDate.getUTCMonth() - anchorDate.getUTCMonth());
          step = Math.max(0, approxMonths - 1);
          resetMs = addUtcMonthsClamped(anchorMs, step);
          while (resetMs <= nowMs) {
            step += 1;
            resetMs = addUtcMonthsClamped(anchorMs, step);
          }
        }
        const calendarStartMs = addUtcMonthsClamped(anchorMs, step - 1);
        const windowStartMs = calendarStartMs <= nowMs ? calendarStartMs : nowMs - windowMs;
        return {
          windowStartMs,
          resetMs,
          isRollingUnanchored: false,
        };
      }

      let resetMs = anchorMs;
      if (resetMs <= nowMs) {
        const periods = Math.floor((nowMs - resetMs) / windowMs) + 1;
        resetMs += periods * windowMs;
      }
      let windowStartMs = resetMs - windowMs;
      if (windowStartMs > nowMs) {
        windowStartMs = nowMs - windowMs;
      }
      return {
        windowStartMs,
        resetMs,
        isRollingUnanchored: false,
      };
    }
  }

  if (cycle === 'weekly') {
    const now = new Date(nowMs);
    const daysSinceMonday = (now.getUTCDay() + 6) % 7;
    const windowStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceMonday);
    return {
      windowStartMs,
      resetMs: windowStartMs + 7 * 86_400_000,
      isRollingUnanchored: false,
    };
  }

  if (cycle === 'monthly') {
    const now = new Date(nowMs);
    const windowStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const resetMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    return {
      windowStartMs,
      resetMs,
      isRollingUnanchored: false,
    };
  }

  return {
    windowStartMs: nowMs - windowMs,
    resetMs: nowMs + windowMs,
    isRollingUnanchored: true,
  };
};

/**
 * Aggregates deduplicated `usage_events` for a harness within `[startMs, endMs]`.
 * Mirrors upstream `uniqueEvents()` deduplication by `(harness, id)` keeping max `tokenTotal`.
 */
export const aggregateUsageEventsForHarness = (
  db: Database,
  harness: string,
  startMs: number,
  endMs: number,
): UsageEventAggregate => {
  if (!hasTable(db, 'usage_events')) {
    return { costUsd: 0, tokens: 0, requests: 0, earliestTimestampMs: null };
  }

  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();
  const targetHarness = harness.toLowerCase();

  const rows = db
    .query<RawUsageEventRow, [string, string, string]>(
      `SELECT device_id, id, timestamp, payload
       FROM usage_events
       WHERE timestamp >= ?
         AND timestamp <= ?
         AND LOWER(json_extract(payload, '$.harness')) = ?`,
    )
    .all(startIso, endIso, targetHarness);

  if (rows.length === 0) {
    return { costUsd: 0, tokens: 0, requests: 0, earliestTimestampMs: null };
  }

  const deduped = new Map<string, ParsedEventMetrics>();
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(row.payload);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      parsed = raw as Record<string, unknown>;
    } catch {
      continue;
    }

    const inputTokens =
      typeof parsed.inputTokens === 'number' && Number.isFinite(parsed.inputTokens)
        ? Math.max(0, parsed.inputTokens)
        : 0;
    const outputTokens =
      typeof parsed.outputTokens === 'number' && Number.isFinite(parsed.outputTokens)
        ? Math.max(0, parsed.outputTokens)
        : 0;
    const cacheReadTokens =
      typeof parsed.cacheReadTokens === 'number' && Number.isFinite(parsed.cacheReadTokens)
        ? Math.max(0, parsed.cacheReadTokens)
        : 0;
    const cacheWriteTokens =
      typeof parsed.cacheWriteTokens === 'number' && Number.isFinite(parsed.cacheWriteTokens)
        ? Math.max(0, parsed.cacheWriteTokens)
        : 0;
    const tokenTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

    const costKnown = parsed.costKnown !== false;
    const costUsd =
      costKnown && typeof parsed.costUsd === 'number' && Number.isFinite(parsed.costUsd) && parsed.costUsd > 0
        ? parsed.costUsd
        : 0;

    const requests =
      typeof parsed.requests === 'number' && Number.isFinite(parsed.requests) && parsed.requests >= 0
        ? parsed.requests
        : 1;

    const parsedTs = Date.parse(row.timestamp);
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : endMs;

    const dedupeKey = `${targetHarness}\0${row.id}`;
    const existing = deduped.get(dedupeKey);
    if (
      !existing ||
      tokenTotal > existing.tokenTotal ||
      (tokenTotal === existing.tokenTotal && row.device_id < existing.deviceId)
    ) {
      deduped.set(dedupeKey, {
        deviceId: row.device_id,
        tokenTotal,
        costUsd,
        requests,
        timestampMs,
      });
    }
  }

  let costUsd = 0;
  let tokens = 0;
  let requests = 0;
  let earliestTimestampMs: number | null = null;

  for (const metrics of deduped.values()) {
    costUsd += metrics.costUsd;
    tokens += metrics.tokenTotal;
    requests += metrics.requests;
    if (earliestTimestampMs === null || metrics.timestampMs < earliestTimestampMs) {
      earliestTimestampMs = metrics.timestampMs;
    }
  }

  return { costUsd, tokens, requests, earliestTimestampMs };
};

const extractUnitUsage = (agg: UsageEventAggregate, unit: SubscriptionQuotaUnit): number => {
  switch (unit) {
    case 'usd':
      return agg.costUsd;
    case 'tokens':
      return agg.tokens;
    case 'requests':
      return agg.requests;
    case 'percent':
      return 0;
  }
};

const isOverrideFresh = (
  overrideUsed: number | null,
  overrideUpdatedAt: string | null,
  windowStartMs: number,
  nowMs: number,
): boolean => {
  if (overrideUsed === null || overrideUpdatedAt === null) return false;
  const updatedMs = Date.parse(overrideUpdatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  return updatedMs >= windowStartMs && updatedMs <= nowMs + OVERRIDE_FUTURE_SKEW_MS;
};

const buildWindowView = (
  db: Database,
  params: {
    readonly harness: string;
    readonly unit: SubscriptionQuotaUnit;
    readonly label: string;
    readonly cycle: SubscriptionBillingCycle | 'secondary';
    readonly windowSeconds: number;
    readonly limit: number;
    readonly explicitResetAt: string | null;
    readonly overrideUsed: number | null;
    readonly overrideUpdatedAt: string | null;
    readonly nowMs: number;
  },
): SubscriptionWindowView => {
  const {
    windowStartMs,
    resetMs: initialResetMs,
    isRollingUnanchored,
  } = resolveWindowBounds(params.cycle, params.windowSeconds, params.explicitResetAt, params.nowMs);

  let source: 'override' | 'usage_events';
  let rawUsed: number;
  let resetMs = initialResetMs;

  if (isOverrideFresh(params.overrideUsed, params.overrideUpdatedAt, windowStartMs, params.nowMs)) {
    source = 'override';
    rawUsed = Math.max(0, params.overrideUsed!);
  } else {
    source = 'usage_events';
    const agg = aggregateUsageEventsForHarness(db, params.harness, windowStartMs, params.nowMs);
    rawUsed = extractUnitUsage(agg, params.unit);
    if (isRollingUnanchored && agg.earliestTimestampMs !== null) {
      resetMs = Math.max(params.nowMs, agg.earliestTimestampMs + params.windowSeconds * 1000);
    }
  }

  const used = roundUsageValue(rawUsed, params.unit);
  const safeLimit = Number.isFinite(params.limit) && params.limit > 0 ? params.limit : 0;
  const remaining = safeLimit > 0 ? roundUsageValue(Math.max(0, safeLimit - used), params.unit) : 0;
  const percentUsed = computePercentUsed(used, safeLimit);
  const percentRemaining = computePercentRemaining(used, safeLimit);
  const status = classifySubscriptionStatus(percentUsed);
  const resetAt = new Date(resetMs).toISOString();
  const resetsInSeconds = Math.max(0, Math.ceil((resetMs - params.nowMs) / 1000));

  return {
    label: params.label,
    windowSeconds: params.windowSeconds,
    used,
    limit: params.limit,
    remaining,
    percentUsed,
    percentRemaining,
    status,
    resetAt,
    resetsInSeconds,
    source,
  };
};

export const computeSubscriptionView = (
  db: Database,
  row: SubscriptionRow,
  nowMs: number = Date.now(),
): SubscriptionView => {
  const primaryWindow = buildWindowView(db, {
    harness: row.harness,
    unit: row.quota_unit,
    label: defaultPrimaryWindowLabel(row.billing_cycle),
    cycle: row.billing_cycle,
    windowSeconds: row.window_seconds,
    limit: row.quota_limit,
    explicitResetAt: row.reset_at,
    overrideUsed: row.override_used,
    overrideUpdatedAt: row.override_updated_at,
    nowMs,
  });

  const secondaryWindow =
    row.secondary_window_seconds !== null && row.secondary_quota_limit !== null
      ? buildWindowView(db, {
          harness: row.harness,
          unit: row.quota_unit,
          label: row.secondary_window_label?.trim() || formatDurationLabel(row.secondary_window_seconds),
          cycle: 'secondary',
          windowSeconds: row.secondary_window_seconds,
          limit: row.secondary_quota_limit,
          explicitResetAt: row.secondary_reset_at,
          overrideUsed: row.secondary_override_used,
          overrideUpdatedAt: row.override_updated_at,
          nowMs,
        })
      : undefined;

  const thirtyDayAgg = aggregateUsageEventsForHarness(db, row.harness, nowMs - THIRTY_DAYS_MS, nowMs);
  let apiEquivalentUsd = roundScaled(Math.max(0, thirtyDayAgg.costUsd), 10_000);
  if (apiEquivalentUsd === 0 && row.quota_unit === 'usd' && primaryWindow.source === 'override') {
    apiEquivalentUsd = roundScaled(Math.max(0, primaryWindow.used), 10_000);
  }

  let valueRatio: number | null = null;
  if (Number.isFinite(row.monthly_price_usd) && row.monthly_price_usd > 0) {
    const ratio = apiEquivalentUsd / row.monthly_price_usd;
    valueRatio = Number.isFinite(ratio) ? roundScaled(ratio, 100) : MAX_FINITE_PERCENT;
  }

  return {
    id: row.id,
    provider: row.provider,
    planName: row.plan_name,
    accountLabel: row.account_label,
    harness: row.harness,
    billingCycle: row.billing_cycle,
    quotaUnit: row.quota_unit,
    monthlyPriceUsd: row.monthly_price_usd,
    enabled: row.enabled === 1,
    primaryWindow,
    ...(secondaryWindow !== undefined ? { secondaryWindow } : {}),
    apiEquivalentUsd,
    valueRatio,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

export interface SubscriptionListFilters {
  readonly provider?: string | undefined;
  readonly harness?: string | undefined;
  readonly includeDisabled?: boolean | undefined;
}

export const listSubscriptions = (
  db: Database,
  filters: SubscriptionListFilters = {},
  nowMs: number = Date.now(),
): SubscriptionListResponse => {
  const conditions: string[] = [];
  const params: string[] = [];

  if (!filters.includeDisabled) {
    conditions.push('enabled = 1');
  }
  if (filters.provider) {
    conditions.push('LOWER(provider) = LOWER(?)');
    params.push(filters.provider.trim());
  }
  if (filters.harness) {
    conditions.push('LOWER(harness) = LOWER(?)');
    params.push(filters.harness.trim());
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .query<SubscriptionRow, string[]>(`SELECT * FROM subscriptions ${where} ORDER BY created_at ASC, id ASC`)
    .all(...params);

  const subscriptions = rows.map((row) => computeSubscriptionView(db, row, nowMs));

  let totalActive = 0;
  let totalMonthlyCostUsd = 0;
  let totalApiEquivalentUsd = 0;
  let warningCount = 0;
  let criticalCount = 0;
  let exhaustedCount = 0;

  for (const sub of subscriptions) {
    if (!sub.enabled) continue;
    totalActive += 1;
    totalMonthlyCostUsd += sub.monthlyPriceUsd;
    totalApiEquivalentUsd += sub.apiEquivalentUsd;

    const worstStatus =
      sub.secondaryWindow && statusSeverity(sub.secondaryWindow.status) > statusSeverity(sub.primaryWindow.status)
        ? sub.secondaryWindow.status
        : sub.primaryWindow.status;

    if (worstStatus === 'exhausted') exhaustedCount += 1;
    else if (worstStatus === 'critical') criticalCount += 1;
    else if (worstStatus === 'warning') warningCount += 1;
  }

  return {
    subscriptions,
    summary: {
      totalActive,
      totalMonthlyCostUsd: roundScaled(totalMonthlyCostUsd, 100),
      totalApiEquivalentUsd: roundScaled(totalApiEquivalentUsd, 10_000),
      warningCount,
      criticalCount,
      exhaustedCount,
    },
  };
};

export const createSubscription = (
  db: Database,
  input: SubscriptionCreateInput,
  nowMs: number = Date.now(),
): SubscriptionView => {
  const nowIso = new Date(nowMs).toISOString();
  const id = randomUUID();
  const windowSeconds = input.windowSeconds ?? resolveDefaultWindowSeconds(input.billingCycle);
  if (windowSeconds === null || windowSeconds <= 0) {
    throw new ForgeStoreError('INVALID_INPUT', 400, 'windowSeconds must be a positive integer.');
  }

  const hasOverride =
    (input.overrideUsed !== undefined && input.overrideUsed !== null) ||
    (input.secondaryOverrideUsed !== undefined && input.secondaryOverrideUsed !== null);

  db.query(
    `INSERT INTO subscriptions (
       id, provider, plan_name, account_label, harness, billing_cycle, window_seconds, reset_at,
       quota_unit, quota_limit, monthly_price_usd, override_used, override_updated_at,
       secondary_window_label, secondary_window_seconds, secondary_quota_limit,
       secondary_override_used, secondary_reset_at, enabled, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.provider,
    input.planName,
    input.accountLabel ?? '',
    input.harness,
    input.billingCycle,
    windowSeconds,
    input.resetAt ?? null,
    input.quotaUnit,
    input.quotaLimit,
    input.monthlyPriceUsd ?? 0,
    input.overrideUsed ?? null,
    hasOverride ? nowIso : null,
    input.secondaryWindowLabel ?? null,
    input.secondaryWindowSeconds ?? null,
    input.secondaryQuotaLimit ?? null,
    input.secondaryOverrideUsed ?? null,
    input.secondaryResetAt ?? null,
    input.enabled === false ? 0 : 1,
    nowIso,
    nowIso,
  );

  const created = db.query<SubscriptionRow, [string]>('SELECT * FROM subscriptions WHERE id = ?').get(id);
  if (!created) {
    throw new ForgeStoreError('NOT_FOUND', 404, 'Subscription was not found after creation.');
  }
  return computeSubscriptionView(db, created, nowMs);
};

export const updateSubscription = (
  db: Database,
  id: string,
  patch: SubscriptionPatchInput,
  nowMs: number = Date.now(),
): SubscriptionView => {
  const existing = db.query<SubscriptionRow, [string]>('SELECT * FROM subscriptions WHERE id = ?').get(id);
  if (!existing) {
    throw new ForgeStoreError('NOT_FOUND', 404, `Subscription "${id}" not found.`);
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextBillingCycle = patch.billingCycle ?? existing.billing_cycle;
  const nextWindowSeconds =
    patch.windowSeconds ??
    (patch.billingCycle !== undefined && patch.billingCycle !== existing.billing_cycle
      ? (resolveDefaultWindowSeconds(patch.billingCycle) ?? existing.window_seconds)
      : existing.window_seconds);

  const nextSecondaryWindowSeconds =
    patch.secondaryWindowSeconds !== undefined ? patch.secondaryWindowSeconds : existing.secondary_window_seconds;
  const nextSecondaryQuotaLimit =
    patch.secondaryQuotaLimit !== undefined ? patch.secondaryQuotaLimit : existing.secondary_quota_limit;

  if ((nextSecondaryWindowSeconds === null) !== (nextSecondaryQuotaLimit === null)) {
    throw new ForgeStoreError(
      'INVALID_INPUT',
      400,
      'secondaryWindowSeconds and secondaryQuotaLimit must both be set or both be null.',
    );
  }

  const nextResetAt = patch.resetAt !== undefined ? patch.resetAt : existing.reset_at;
  const nextSecondaryResetAt =
    patch.secondaryResetAt !== undefined ? patch.secondaryResetAt : existing.secondary_reset_at;

  let nextOverrideUsed = patch.overrideUsed !== undefined ? patch.overrideUsed : existing.override_used;
  let nextSecondaryOverrideUsed =
    patch.secondaryOverrideUsed !== undefined ? patch.secondaryOverrideUsed : existing.secondary_override_used;

  let nextOverrideUpdatedAt = existing.override_updated_at;
  const primaryProvided = patch.overrideUsed !== undefined;
  const secondaryProvided = patch.secondaryOverrideUsed !== undefined;
  if (primaryProvided || secondaryProvided) {
    const willBumpTimestamp =
      (primaryProvided && nextOverrideUsed !== null) || (secondaryProvided && nextSecondaryOverrideUsed !== null);

    if (willBumpTimestamp) {
      if (!primaryProvided && nextOverrideUsed !== null) {
        const primaryBounds = resolveWindowBounds(nextBillingCycle, nextWindowSeconds, nextResetAt, nowMs);
        if (
          !isOverrideFresh(existing.override_used, existing.override_updated_at, primaryBounds.windowStartMs, nowMs)
        ) {
          nextOverrideUsed = null;
        }
      }
      if (!secondaryProvided && nextSecondaryOverrideUsed !== null) {
        if (nextSecondaryWindowSeconds === null) {
          nextSecondaryOverrideUsed = null;
        } else {
          const secondaryBounds = resolveWindowBounds(
            'secondary',
            nextSecondaryWindowSeconds,
            nextSecondaryResetAt,
            nowMs,
          );
          if (
            !isOverrideFresh(
              existing.secondary_override_used,
              existing.override_updated_at,
              secondaryBounds.windowStartMs,
              nowMs,
            )
          ) {
            nextSecondaryOverrideUsed = null;
          }
        }
      }
      nextOverrideUpdatedAt = nowIso;
    } else if (nextOverrideUsed === null && nextSecondaryOverrideUsed === null) {
      nextOverrideUpdatedAt = null;
    }
  }

  db.query(
    `UPDATE subscriptions
     SET provider = ?,
         plan_name = ?,
         account_label = ?,
         harness = ?,
         billing_cycle = ?,
         window_seconds = ?,
         reset_at = ?,
         quota_unit = ?,
         quota_limit = ?,
         monthly_price_usd = ?,
         override_used = ?,
         override_updated_at = ?,
         secondary_window_label = ?,
         secondary_window_seconds = ?,
         secondary_quota_limit = ?,
         secondary_override_used = ?,
         secondary_reset_at = ?,
         enabled = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.provider ?? existing.provider,
    patch.planName ?? existing.plan_name,
    patch.accountLabel ?? existing.account_label,
    patch.harness ?? existing.harness,
    nextBillingCycle,
    nextWindowSeconds,
    nextResetAt,
    patch.quotaUnit ?? existing.quota_unit,
    patch.quotaLimit ?? existing.quota_limit,
    patch.monthlyPriceUsd ?? existing.monthly_price_usd,
    nextOverrideUsed,
    nextOverrideUpdatedAt,
    patch.secondaryWindowLabel !== undefined ? patch.secondaryWindowLabel : existing.secondary_window_label,
    nextSecondaryWindowSeconds,
    nextSecondaryQuotaLimit,
    nextSecondaryOverrideUsed,
    nextSecondaryResetAt,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
    nowIso,
    id,
  );

  const updated = db.query<SubscriptionRow, [string]>('SELECT * FROM subscriptions WHERE id = ?').get(id);
  if (!updated) {
    throw new ForgeStoreError('NOT_FOUND', 404, `Subscription "${id}" not found.`);
  }
  return computeSubscriptionView(db, updated, nowMs);
};

export const deleteSubscription = (db: Database, id: string): { readonly deleted: true } => {
  const result = db.query('DELETE FROM subscriptions WHERE id = ?').run(id);
  if (result.changes === 0) {
    throw new ForgeStoreError('NOT_FOUND', 404, `Subscription "${id}" not found.`);
  }
  return { deleted: true };
};

export const upsertSubscriptionSnapshots = (
  db: Database,
  snapshots: readonly SubscriptionSnapshotInput[],
  nowMs: number = Date.now(),
): SubscriptionSnapshotUpsertResponse => {
  const nowIso = new Date(nowMs).toISOString();
  const updatedIds: string[] = [];

  for (const snapshot of snapshots) {
    let existing: SubscriptionRow | null = null;
    if (snapshot.id) {
      existing = db.query<SubscriptionRow, [string]>('SELECT * FROM subscriptions WHERE id = ?').get(snapshot.id);
    }
    if (!existing) {
      const accountLabel = snapshot.accountLabel ?? '';
      existing = db
        .query<SubscriptionRow, [string, string, string]>(
          `SELECT * FROM subscriptions
           WHERE LOWER(provider) = LOWER(?)
             AND LOWER(harness) = LOWER(?)
             AND LOWER(account_label) = LOWER(?)
           LIMIT 1`,
        )
        .get(snapshot.provider, snapshot.harness, accountLabel);
    }
    if (!existing && !snapshot.id && snapshot.accountLabel === undefined) {
      const matches = db
        .query<SubscriptionRow, [string, string]>(
          `SELECT * FROM subscriptions
           WHERE LOWER(provider) = LOWER(?)
             AND LOWER(harness) = LOWER(?)
           LIMIT 2`,
        )
        .all(snapshot.provider, snapshot.harness);
      if (matches.length === 1) {
        existing = matches[0]!;
      }
    }

    if (existing) {
      const nextPlanName = snapshot.planName ?? existing.plan_name;
      const nextQuotaLimit = snapshot.primaryLimit ?? existing.quota_limit;
      const nextResetAt = snapshot.primaryResetAt !== undefined ? snapshot.primaryResetAt : existing.reset_at;
      const hasSecondaryInput =
        (snapshot.secondaryUsed !== undefined && snapshot.secondaryUsed !== null) ||
        (snapshot.secondaryLimit !== undefined && snapshot.secondaryLimit !== null);
      const nextSecondaryLimit =
        snapshot.secondaryLimit !== undefined
          ? snapshot.secondaryLimit
          : (existing.secondary_quota_limit ?? (hasSecondaryInput ? 100 : null));
      const nextSecondaryWindowSeconds =
        nextSecondaryLimit !== null ? (existing.secondary_window_seconds ?? 604_800) : null;
      const nextSecondaryResetAt =
        snapshot.secondaryResetAt !== undefined ? snapshot.secondaryResetAt : existing.secondary_reset_at;

      let nextSecondaryOverrideUsed =
        snapshot.secondaryUsed !== undefined ? snapshot.secondaryUsed : existing.secondary_override_used;
      if (snapshot.secondaryUsed === undefined && existing.secondary_override_used !== null) {
        if (nextSecondaryWindowSeconds === null) {
          nextSecondaryOverrideUsed = null;
        } else {
          const secondaryBounds = resolveWindowBounds(
            'secondary',
            nextSecondaryWindowSeconds,
            nextSecondaryResetAt,
            nowMs,
          );
          if (
            !isOverrideFresh(
              existing.secondary_override_used,
              existing.override_updated_at,
              secondaryBounds.windowStartMs,
              nowMs,
            )
          ) {
            nextSecondaryOverrideUsed = null;
          }
        }
      }

      db.query(
        `UPDATE subscriptions
         SET plan_name = ?,
             quota_limit = ?,
             reset_at = ?,
             override_used = ?,
             override_updated_at = ?,
             secondary_window_seconds = ?,
             secondary_quota_limit = ?,
             secondary_override_used = ?,
             secondary_reset_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        nextPlanName,
        nextQuotaLimit,
        nextResetAt,
        snapshot.primaryUsed,
        nowIso,
        nextSecondaryWindowSeconds,
        nextSecondaryLimit,
        nextSecondaryOverrideUsed,
        nextSecondaryResetAt,
        nowIso,
        existing.id,
      );
      updatedIds.push(existing.id);
    } else {
      const id = snapshot.id ?? randomUUID();
      const quotaUnit: SubscriptionQuotaUnit = snapshot.primaryLimit !== undefined ? 'usd' : 'percent';
      const quotaLimit = snapshot.primaryLimit ?? 100;
      const hasSecondary =
        (snapshot.secondaryUsed !== undefined && snapshot.secondaryUsed !== null) ||
        (snapshot.secondaryLimit !== undefined && snapshot.secondaryLimit !== null);
      const secondaryLimit = hasSecondary ? (snapshot.secondaryLimit ?? 100) : null;
      const secondaryWindowSeconds = hasSecondary ? 604_800 : null;

      db.query(
        `INSERT INTO subscriptions (
           id, provider, plan_name, account_label, harness, billing_cycle, window_seconds, reset_at,
           quota_unit, quota_limit, monthly_price_usd, override_used, override_updated_at,
           secondary_window_label, secondary_window_seconds, secondary_quota_limit,
           secondary_override_used, secondary_reset_at, enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        snapshot.provider,
        snapshot.planName ?? `${snapshot.provider} Plan`,
        snapshot.accountLabel ?? '',
        snapshot.harness,
        'rolling_5h',
        18_000,
        snapshot.primaryResetAt ?? null,
        quotaUnit,
        quotaLimit,
        0,
        snapshot.primaryUsed,
        nowIso,
        hasSecondary ? 'Weekly' : null,
        secondaryWindowSeconds,
        secondaryLimit,
        snapshot.secondaryUsed ?? null,
        snapshot.secondaryResetAt ?? null,
        1,
        nowIso,
        nowIso,
      );
      updatedIds.push(id);
    }
  }

  const subscriptions: SubscriptionView[] = [];
  for (const id of updatedIds) {
    const row = db.query<SubscriptionRow, [string]>('SELECT * FROM subscriptions WHERE id = ?').get(id);
    if (row) subscriptions.push(computeSubscriptionView(db, row, nowMs));
  }

  return {
    updatedCount: subscriptions.length,
    subscriptions,
  };
};
