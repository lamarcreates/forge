import {
  FORGE_JOB_STATUSES,
  MACHINE_EFFECTIVE_STATUSES,
  MACHINE_HISTORY_WINDOWS,
  QUEUE_STATS_WINDOWS,
  WORKLOAD_SORTS,
  WORKLOAD_STATUSES,
  type ForgeJobStatus,
  type MachineHistoryWindow,
  type QueueStatsWindow,
  type SubscriptionBillingCycle,
  type SubscriptionHealthStatus,
  type SubscriptionQuotaUnit,
  type WorkloadSort,
  type WorkloadStatus,
} from '#lib/shared/forge';
import { encodeFilter } from './dashboard-url';

export const clampPercent = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
};

export const formatPercent = (value: number, decimals = 0): string => {
  if (!Number.isFinite(value)) return '0%';
  const fixed = value.toFixed(decimals);
  return `${decimals > 0 ? fixed.replace(/\.0+$/, '') : fixed}%`;
};

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals).replace(/\.0+$/, '')} ${units[idx]}`;
};

export const formatCompactNumber = (value: number): string => {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
};

export const formatUsd = (value: number): string => {
  if (!Number.isFinite(value)) return '$0.00';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1000) return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `${sign}$${abs.toFixed(2)}`;
};

export const formatQuotaValue = (value: number, unit: SubscriptionQuotaUnit): string => {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  switch (unit) {
    case 'usd':
      return formatUsd(safe);
    case 'tokens':
      return `${formatCompactNumber(safe)} tok`;
    case 'requests':
      return `${formatCompactNumber(Math.round(safe))} req`;
    case 'percent':
      return formatPercent(safe, 1);
  }
};

export const formatDurationSeconds = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const mins = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
};

export const formatDurationMs = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return formatDurationSeconds(ms / 1000);
};

export const formatLiveDuration = (startedAt: string, completedAt: string | null, nowMs: number): string => {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return '—';
  const endMs = completedAt ? Date.parse(completedAt) : nowMs;
  if (!Number.isFinite(endMs)) return '—';
  return formatDurationSeconds(Math.max(0, (endMs - startMs) / 1000));
};

export const formatResetCountdown = (resetAtIso: string, nowMs: number): string => {
  const targetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(targetMs)) return '—';
  const remainingSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (remainingSec === 0) return 'Resetting…';
  const days = Math.floor(remainingSec / 86_400);
  const hours = Math.floor((remainingSec % 86_400) / 3_600);
  const mins = Math.floor((remainingSec % 3_600) / 60);
  const secs = remainingSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
};

export const formatRelativeTime = (iso: string | null | undefined, nowMs: number): string => {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.round((nowMs - ts) / 1000);
  if (diffSec < 0) return `in ${formatDurationSeconds(Math.abs(diffSec))}`;
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
};

export const formatTimestamp = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
};

export type PriorityLane = 'critical' | 'high' | 'normal' | 'low';

export const priorityToLane = (priority: number): PriorityLane => {
  if (priority >= 80) return 'critical';
  if (priority >= 60) return 'high';
  if (priority >= 30) return 'normal';
  return 'low';
};

export const normalizeFormText = (value: string | number | null | undefined): string =>
  value === null || value === undefined ? '' : String(value).trim();

export const parseOptionalFiniteNumber = (value: string | number | null | undefined): number | null => {
  const normalized = normalizeFormText(value);
  if (normalized === '') return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

export const datetimeLocalToIso = (localValue: string): string | null => {
  const trimmed = normalizeFormText(localValue);
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString();
};

export const isoToDatetimeLocal = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const resolveEditedResetAt = (
  currentLocal: string | null | undefined,
  initialLocal: string | null | undefined,
): string | null | undefined => {
  const current = normalizeFormText(currentLocal);
  const initial = normalizeFormText(initialLocal);
  if (current === initial) return undefined;
  if (current === '') return null;
  return datetimeLocalToIso(current);
};

export const buildTokensDeviceHref = (deviceId: string): string =>
  `/tokens?devices=${encodeURIComponent(encodeFilter([deviceId]))}`;

export const providerSeriesColor = (provider: string, harness?: string): string => {
  const key = provider.trim().toLowerCase();
  const h = (harness ?? '').trim().toLowerCase();
  const map: Record<string, string> = {
    anthropic: 'var(--series-claude)',
    claude: 'var(--series-claude)',
    openai: 'var(--series-codex)',
    codex: 'var(--series-codex)',
    cursor: 'var(--series-cursor)',
    google: 'var(--series-antigravity)',
    antigravity: 'var(--series-antigravity)',
    xai: 'var(--series-grok)',
    grok: 'var(--series-grok)',
    pi: 'var(--series-pi)',
    meta: 'var(--series-muse)',
    muse: 'var(--series-muse)',
  };
  return map[key] ?? map[h] ?? 'var(--accent)';
};

export const thresholdTone = (percent: number, warn = 75, crit = 90): 'healthy' | 'warning' | 'critical' => {
  if (percent >= crit) return 'critical';
  if (percent >= warn) return 'warning';
  return 'healthy';
};

const SUBSCRIPTION_STATUS_SEVERITY: Record<SubscriptionHealthStatus, number> = {
  healthy: 0,
  warning: 1,
  critical: 2,
  exhausted: 3,
};

export const worstSubscriptionStatus = (sub: {
  readonly primaryWindow: { readonly status: SubscriptionHealthStatus };
  readonly secondaryWindow?: { readonly status: SubscriptionHealthStatus } | undefined;
}): SubscriptionHealthStatus =>
  sub.secondaryWindow &&
  SUBSCRIPTION_STATUS_SEVERITY[sub.secondaryWindow.status] > SUBSCRIPTION_STATUS_SEVERITY[sub.primaryWindow.status]
    ? sub.secondaryWindow.status
    : sub.primaryWindow.status;

export interface SubscriptionPreset {
  readonly key: string;
  readonly label: string;
  readonly provider: string;
  readonly harness: string;
  readonly planName: string;
  readonly billingCycle: SubscriptionBillingCycle;
  readonly windowSeconds: number;
  readonly quotaUnit: SubscriptionQuotaUnit;
  readonly quotaLimit: number;
  readonly monthlyPriceUsd: number;
  readonly secondaryWindowLabel?: string;
  readonly secondaryWindowSeconds?: number;
  readonly secondaryQuotaLimit?: number;
}

export const SUBSCRIPTION_PRESETS: readonly SubscriptionPreset[] = [
  {
    key: 'claude-max',
    label: 'Claude Max',
    provider: 'anthropic',
    harness: 'claude',
    planName: 'Claude Max',
    billingCycle: 'rolling_5h',
    windowSeconds: 18_000,
    quotaUnit: 'usd',
    quotaLimit: 45,
    monthlyPriceUsd: 200,
    secondaryWindowLabel: 'Weekly',
    secondaryWindowSeconds: 604_800,
    secondaryQuotaLimit: 250,
  },
  {
    key: 'codex-pro',
    label: 'Codex Pro',
    provider: 'openai',
    harness: 'codex',
    planName: 'Codex Pro',
    billingCycle: 'rolling_5h',
    windowSeconds: 18_000,
    quotaUnit: 'usd',
    quotaLimit: 50,
    monthlyPriceUsd: 200,
    secondaryWindowLabel: 'Weekly',
    secondaryWindowSeconds: 604_800,
    secondaryQuotaLimit: 300,
  },
  {
    key: 'cursor-ultra',
    label: 'Cursor Ultra',
    provider: 'cursor',
    harness: 'cursor',
    planName: 'Cursor Ultra',
    billingCycle: 'monthly',
    windowSeconds: 2_592_000,
    quotaUnit: 'usd',
    quotaLimit: 400,
    monthlyPriceUsd: 200,
  },
  {
    key: 'antigravity',
    label: 'Antigravity',
    provider: 'google',
    harness: 'antigravity',
    planName: 'Antigravity Pro',
    billingCycle: 'rolling_5h',
    windowSeconds: 18_000,
    quotaUnit: 'requests',
    quotaLimit: 250,
    monthlyPriceUsd: 20,
    secondaryWindowLabel: 'Weekly',
    secondaryWindowSeconds: 604_800,
    secondaryQuotaLimit: 2_000,
  },
  {
    key: 'grok',
    label: 'Grok',
    provider: 'xai',
    harness: 'grok',
    planName: 'SuperGrok',
    billingCycle: 'rolling_24h',
    windowSeconds: 86_400,
    quotaUnit: 'requests',
    quotaLimit: 200,
    monthlyPriceUsd: 30,
  },
  {
    key: 'pi',
    label: 'Pi',
    provider: 'pi',
    harness: 'pi',
    planName: 'Pi Coding',
    billingCycle: 'monthly',
    windowSeconds: 2_592_000,
    quotaUnit: 'usd',
    quotaLimit: 100,
    monthlyPriceUsd: 40,
  },
  {
    key: 'muse',
    label: 'Muse',
    provider: 'meta',
    harness: 'muse',
    planName: 'Muse Plan',
    billingCycle: 'monthly',
    windowSeconds: 2_592_000,
    quotaUnit: 'tokens',
    quotaLimit: 50_000_000,
    monthlyPriceUsd: 0,
  },
] as const;

// ---------------------------------------------------------------------------
// URL query filter sanitization & serialization helpers
// ---------------------------------------------------------------------------

export const MACHINE_FILTER_STATUSES = ['all', 'online', 'draining', ...MACHINE_EFFECTIVE_STATUSES] as const;
export type MachineFilterStatus = (typeof MACHINE_FILTER_STATUSES)[number];

export interface MachineFilters {
  readonly status: MachineFilterStatus;
  readonly tag: string;
  readonly os: string;
  readonly q: string;
}

export const parseMachineFilters = (sp: URLSearchParams): MachineFilters => {
  const rawStatus = sp.get('status')?.trim().toLowerCase() ?? 'all';
  const status = (MACHINE_FILTER_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as MachineFilterStatus)
    : 'all';
  return {
    status,
    tag: sp.get('tag')?.trim() ?? '',
    os: sp.get('os')?.trim() ?? '',
    q: sp.get('q')?.trim() ?? '',
  };
};

export const serializeMachineFilters = (filters: MachineFilters): string => {
  const sp = new URLSearchParams();
  if (filters.status !== 'all') sp.set('status', filters.status);
  if (filters.tag.trim()) sp.set('tag', filters.tag.trim());
  if (filters.os.trim()) sp.set('os', filters.os.trim());
  if (filters.q.trim()) sp.set('q', filters.q.trim());
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
};

export const parseMachineHistoryWindow = (sp: URLSearchParams): MachineHistoryWindow => {
  const raw = sp.get('window')?.trim() ?? '1h';
  return (MACHINE_HISTORY_WINDOWS as readonly string[]).includes(raw) ? (raw as MachineHistoryWindow) : '1h';
};

export interface ActivityFilters {
  readonly machine: string;
  readonly status: WorkloadStatus | 'all';
  readonly harness: string;
  readonly q: string;
  readonly sort: WorkloadSort;
  readonly page: number;
  readonly limit: number;
}

export const DEFAULT_ACTIVITY_FILTERS: ActivityFilters = {
  machine: '',
  status: 'all',
  harness: '',
  q: '',
  sort: 'updated_desc',
  page: 1,
  limit: 25,
};

export const parseActivityFilters = (sp: URLSearchParams): ActivityFilters => {
  const rawStatus = sp.get('status')?.trim().toLowerCase() ?? 'all';
  const status: WorkloadStatus | 'all' = (WORKLOAD_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as WorkloadStatus)
    : 'all';
  const rawSort = sp.get('sort')?.trim() ?? 'updated_desc';
  const sort: WorkloadSort = (WORKLOAD_SORTS as readonly string[]).includes(rawSort)
    ? (rawSort as WorkloadSort)
    : 'updated_desc';
  const rawPage = Number(sp.get('page'));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const rawLimit = Number(sp.get('limit'));
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 25;

  return {
    machine: sp.get('machine')?.trim() ?? '',
    status,
    harness: sp.get('harness')?.trim() ?? '',
    q: sp.get('q')?.trim() ?? '',
    sort,
    page,
    limit,
  };
};

export const serializeActivityFilters = (filters: ActivityFilters): string => {
  const sp = new URLSearchParams();
  if (filters.machine.trim()) sp.set('machine', filters.machine.trim());
  if (filters.status !== 'all') sp.set('status', filters.status);
  if (filters.harness.trim()) sp.set('harness', filters.harness.trim());
  if (filters.q.trim()) sp.set('q', filters.q.trim());
  if (filters.sort !== 'updated_desc') sp.set('sort', filters.sort);
  if (filters.page > 1) sp.set('page', String(filters.page));
  if (filters.limit !== 25) sp.set('limit', String(filters.limit));
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
};

export type QueuePriorityFilter = 'all' | 'critical' | 'high' | 'normal' | 'low';
export const QUEUE_PRIORITY_FILTERS: readonly QueuePriorityFilter[] = ['all', 'critical', 'high', 'normal', 'low'];

export interface QueueFilters {
  readonly window: QueueStatsWindow;
  readonly status: ForgeJobStatus | 'all';
  readonly priority: QueuePriorityFilter;
  readonly machine: string;
  readonly q: string;
  readonly page: number;
  readonly job: string;
}

export const parseQueueFilters = (sp: URLSearchParams): QueueFilters => {
  const rawWindow = sp.get('window')?.trim() ?? '24h';
  const window: QueueStatsWindow = (QUEUE_STATS_WINDOWS as readonly string[]).includes(rawWindow)
    ? (rawWindow as QueueStatsWindow)
    : '24h';
  const rawStatus = sp.get('status')?.trim().toLowerCase() ?? 'all';
  const status: ForgeJobStatus | 'all' = (FORGE_JOB_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as ForgeJobStatus)
    : 'all';
  const rawPriority = sp.get('priority')?.trim().toLowerCase() ?? 'all';
  const priority: QueuePriorityFilter = (QUEUE_PRIORITY_FILTERS as readonly string[]).includes(rawPriority)
    ? (rawPriority as QueuePriorityFilter)
    : 'all';
  const rawPage = Number(sp.get('page'));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  return {
    window,
    status,
    priority,
    machine: sp.get('machine')?.trim() ?? '',
    q: sp.get('q')?.trim() ?? '',
    page,
    job: sp.get('job')?.trim() ?? '',
  };
};

export const serializeQueueFilters = (filters: QueueFilters): string => {
  const sp = new URLSearchParams();
  if (filters.window !== '24h') sp.set('window', filters.window);
  if (filters.status !== 'all') sp.set('status', filters.status);
  if (filters.priority !== 'all') sp.set('priority', filters.priority);
  if (filters.machine.trim()) sp.set('machine', filters.machine.trim());
  if (filters.q.trim()) sp.set('q', filters.q.trim());
  if (filters.page > 1) sp.set('page', String(filters.page));
  if (filters.job.trim()) sp.set('job', filters.job.trim());
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
};

export type StorageHealthFilter = 'all' | 'warning' | 'critical';
export const STORAGE_HEALTH_FILTERS: readonly StorageHealthFilter[] = ['all', 'warning', 'critical'];

export interface StorageFilters {
  readonly machine: string;
  readonly health: StorageHealthFilter;
  readonly q: string;
}

export const parseStorageFilters = (sp: URLSearchParams): StorageFilters => {
  const rawHealth = sp.get('health')?.trim().toLowerCase() ?? 'all';
  const health: StorageHealthFilter = (STORAGE_HEALTH_FILTERS as readonly string[]).includes(rawHealth)
    ? (rawHealth as StorageHealthFilter)
    : 'all';
  return {
    machine: sp.get('machine')?.trim() ?? '',
    health,
    q: sp.get('q')?.trim() ?? '',
  };
};

export const serializeStorageFilters = (filters: StorageFilters): string => {
  const sp = new URLSearchParams();
  if (filters.machine.trim()) sp.set('machine', filters.machine.trim());
  if (filters.health !== 'all') sp.set('health', filters.health);
  if (filters.q.trim()) sp.set('q', filters.q.trim());
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
};
