// Browser- and Cloudflare-Worker-safe shared Forge types, constants, and URL guard.
// Must NEVER import `bun:sqlite` or `node:*` modules.

export const MACHINE_REPORTED_STATUSES = ['online', 'degraded', 'draining'] as const;
export type MachineReportedStatus = (typeof MACHINE_REPORTED_STATUSES)[number];

export const MACHINE_EFFECTIVE_STATUSES = ['idle', 'busy', 'degraded', 'offline'] as const;
export type MachineEffectiveStatus = (typeof MACHINE_EFFECTIVE_STATUSES)[number];

export const STORAGE_HEALTH_STATES = ['healthy', 'warning', 'critical'] as const;
export type StorageHealth = (typeof STORAGE_HEALTH_STATES)[number];

export const WORKLOAD_KINDS = ['agent', 'job', 'process', 'service', 'sync', 'custom'] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];

export const WORKLOAD_STATUSES = ['queued', 'running', 'paused', 'completed', 'failed', 'cancelled'] as const;
export type WorkloadStatus = (typeof WORKLOAD_STATUSES)[number];

export const WORKLOAD_SORTS = ['updated_desc', 'started_desc', 'started_asc', 'status_asc', 'title_asc'] as const;
export type WorkloadSort = (typeof WORKLOAD_SORTS)[number];

export const FORGE_JOB_STATUSES = [
  'queued',
  'leased',
  'running',
  'completed',
  'failed',
  'cancelled',
  'dead_letter',
] as const;
export type ForgeJobStatus = (typeof FORGE_JOB_STATUSES)[number];

export const FORGE_JOB_EVENT_TYPES = [
  'enqueued',
  'claimed',
  'heartbeat',
  'progress',
  'completed',
  'failed',
  'requeued',
  'lease_expired',
  'dead_lettered',
  'cancelled',
  'retried',
] as const;
export type ForgeJobEventType = (typeof FORGE_JOB_EVENT_TYPES)[number];

export const SUBSCRIPTION_BILLING_CYCLES = ['rolling_5h', 'rolling_24h', 'weekly', 'monthly', 'custom'] as const;
export type SubscriptionBillingCycle = (typeof SUBSCRIPTION_BILLING_CYCLES)[number];

export const SUBSCRIPTION_QUOTA_UNITS = ['usd', 'tokens', 'requests', 'percent'] as const;
export type SubscriptionQuotaUnit = (typeof SUBSCRIPTION_QUOTA_UNITS)[number];

export const SUBSCRIPTION_HEALTH_STATUSES = ['healthy', 'warning', 'critical', 'exhausted'] as const;
export type SubscriptionHealthStatus = (typeof SUBSCRIPTION_HEALTH_STATUSES)[number];

export const QUEUE_STATS_WINDOWS = ['1h', '6h', '24h', '7d'] as const;
export type QueueStatsWindow = (typeof QUEUE_STATS_WINDOWS)[number];

export const MACHINE_HISTORY_WINDOWS = ['1h', '24h'] as const;
export type MachineHistoryWindow = (typeof MACHINE_HISTORY_WINDOWS)[number];

export const FORGE_HARNESSES = ['claude', 'codex', 'pi', 'grok', 'muse', 'cursor', 'antigravity'] as const;
export type ForgeHarness = (typeof FORGE_HARNESSES)[number];

export const MAX_LOG_TAIL_BYTES = 65_536;
export const MAX_JOB_PAYLOAD_BYTES = 262_144;
export const MAX_JOB_RESULT_BYTES = 262_144;
export const MAX_HISTORY_SAMPLES = 500;
export const HISTORY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_WEB_URL_LENGTH = 2048;

export const DEFAULT_HEARTBEAT_STALE_SECONDS = 60;
export const DEFAULT_HEARTBEAT_OFFLINE_SECONDS = 120;
export const DEFAULT_STORAGE_WARN_PERCENT = 80;
export const DEFAULT_STORAGE_CRIT_PERCENT = 90;
export const DEFAULT_JOB_LEASE_SECONDS = 60;

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/**
 * Validates and normalizes an external web URL.
 * Allows only `http:` and `https:` URLs without embedded credentials or control characters.
 */
export const safeWebUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  if (hasControlChars(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_WEB_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
};

/**
 * Validates and normalizes a workload trace URL.
 * Allows external `http:` / `https:` URLs (via `safeWebUrl`) as well as safe
 * root-relative internal Forge paths such as `/tokens?range=7d`.
 * Rejects protocol-relative URLs (`//...`), backslashes, whitespace, control characters,
 * and unsafe schemes (`javascript:`, `data:`, `vbscript:`, `file:`, etc.).
 */
export const safeTraceUrl = (value: unknown): string | null => {
  const external = safeWebUrl(value);
  if (external !== null) return external;
  if (typeof value !== 'string') return null;
  if (hasControlChars(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_WEB_URL_LENGTH) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'http://forge.local');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://forge.local') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (!normalized.startsWith('/') || normalized.startsWith('//')) return null;
  return normalized;
};

export interface ForgeStatusConfig {
  readonly heartbeatStaleSeconds: number;
  readonly heartbeatOfflineSeconds: number;
  readonly storageWarnPercent: number;
  readonly storageCritPercent: number;
  readonly jobLeaseSeconds: number;
}

// --- Storage ---

export interface StorageVolumeInput {
  readonly mountPoint: string;
  readonly deviceName?: string | undefined;
  readonly filesystem?: string | undefined;
  readonly label?: string | null | undefined;
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly availableBytes: number;
}

export interface StorageVolume {
  readonly id: string;
  readonly machineId: string;
  readonly mountPoint: string;
  readonly deviceName: string;
  readonly filesystem: string;
  readonly label: string | null;
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly utilizationPercent: number;
  readonly health: StorageHealth;
  readonly updatedAt: string;
}

export interface StorageAlert {
  readonly machineId: string;
  readonly machineDisplayName: string;
  readonly mountPoint: string;
  readonly utilizationPercent: number;
  readonly health: 'warning' | 'critical';
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly updatedAt: string;
}

export interface StorageMachineSummary {
  readonly machineId: string;
  readonly displayName: string;
  readonly effectiveStatus: MachineEffectiveStatus;
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly utilizationPercent: number;
  readonly volumes: readonly StorageVolume[];
}

export interface StorageSummary {
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly utilizationPercent: number;
  readonly volumeCount: number;
  readonly warningCount: number;
  readonly criticalCount: number;
}

export interface StorageListResponse {
  readonly summary: StorageSummary;
  readonly machines: readonly StorageMachineSummary[];
  readonly alerts: readonly StorageAlert[];
}

// --- Workloads ---

export interface WorkloadInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly kind?: WorkloadKind | undefined;
  readonly harness?: string | null | undefined;
  readonly status?: WorkloadStatus | undefined;
  readonly progressPercent?: number | null | undefined;
  readonly progressMessage?: string | null | undefined;
  readonly pid?: number | null | undefined;
  readonly command?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly traceUrl?: string | null | undefined;
  readonly t3ThreadId?: string | null | undefined;
  readonly t3ThreadUrl?: string | null | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly logTail?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly completedAt?: string | null | undefined;
}

export interface WorkloadCreateInput extends WorkloadInput {
  readonly machineId: string;
}

export interface WorkloadPatchInput {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly kind?: WorkloadKind | undefined;
  readonly harness?: string | null | undefined;
  readonly status?: WorkloadStatus | undefined;
  readonly progressPercent?: number | null | undefined;
  readonly progressMessage?: string | null | undefined;
  readonly pid?: number | null | undefined;
  readonly command?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly traceUrl?: string | null | undefined;
  readonly t3ThreadId?: string | null | undefined;
  readonly t3ThreadUrl?: string | null | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly logTail?: string | undefined;
  readonly completedAt?: string | null | undefined;
}

export interface Workload {
  readonly id: string;
  readonly machineId: string;
  readonly machineDisplayName: string | null;
  readonly jobId: string | null;
  readonly title: string;
  readonly description: string;
  readonly kind: WorkloadKind;
  readonly harness: string | null;
  readonly status: WorkloadStatus;
  readonly progressPercent: number | null;
  readonly progressMessage: string | null;
  readonly pid: number | null;
  readonly command: string | null;
  readonly project: string | null;
  readonly traceUrl: string | null;
  readonly t3ThreadId: string | null;
  readonly t3ThreadUrl: string | null;
  readonly metadata: Record<string, unknown>;
  readonly logTail: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface WorkloadFacets {
  readonly machines: readonly { readonly id: string; readonly displayName: string; readonly count: number }[];
  readonly harnesses: readonly { readonly name: string; readonly count: number }[];
  readonly statuses: readonly { readonly status: WorkloadStatus; readonly count: number }[];
}

export interface WorkloadListResponse {
  readonly workloads: readonly Workload[];
  readonly total: number;
  readonly page: number;
  readonly limit: number;
  readonly facets: WorkloadFacets;
}

// --- Machines & Telemetry ---

export interface MachineMetricsSample {
  readonly id: number;
  readonly machineId: string;
  readonly recordedAt: string;
  readonly cpuPercent: number;
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly loadAvg1m: number;
  readonly activeWorkloads: number;
  readonly activeSlots: number;
}

export interface MachineHeartbeatInput {
  readonly machineId: string;
  readonly hostname: string;
  readonly displayName?: string | undefined;
  readonly os: string;
  readonly arch: string;
  readonly ipAddress?: string | null | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly cpuCores: number;
  readonly cpuModel?: string | null | undefined;
  readonly cpuPercent: number;
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly loadAvg: readonly [number, number, number];
  readonly uptimeSeconds: number;
  readonly maxConcurrency?: number | undefined;
  readonly activeSlots?: number | undefined;
  readonly harnesses?: readonly string[] | undefined;
  readonly agentVersion?: string | null | undefined;
  readonly status?: MachineReportedStatus | undefined;
  readonly storage?: readonly StorageVolumeInput[] | undefined;
  readonly workloads?: readonly WorkloadInput[] | undefined;
}

export interface MachinePatchInput {
  readonly displayName?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly draining?: boolean | undefined;
}

export interface LinkedDeviceSummary {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly lastSeen: string | null;
  readonly collectorVersion: string;
  readonly revokedAt: string | null;
  readonly eventCount: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface MachineView {
  readonly id: string;
  readonly hostname: string;
  readonly displayName: string;
  readonly os: string;
  readonly arch: string;
  readonly ipAddress: string | null;
  readonly tags: readonly string[];
  readonly cpuCores: number;
  readonly cpuModel: string | null;
  readonly cpuPercent: number;
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly memoryPercent: number;
  readonly loadAvg: readonly [number, number, number];
  readonly uptimeSeconds: number;
  readonly maxConcurrency: number;
  readonly activeSlots: number;
  readonly harnesses: readonly string[];
  readonly agentVersion: string | null;
  readonly reportedStatus: MachineReportedStatus;
  readonly draining: boolean;
  readonly effectiveStatus: MachineEffectiveStatus;
  readonly staleSeconds: number;
  readonly isOnline: boolean;
  readonly firstSeenAt: string;
  readonly lastHeartbeatAt: string;
  readonly updatedAt: string;
  readonly activeWorkloads: readonly Workload[];
  readonly runningJobsCount: number;
  readonly recentHistory: readonly MachineMetricsSample[];
  readonly linkedDeviceId: string | null;
}

export interface MachineFleetSummary {
  readonly total: number;
  readonly online: number;
  readonly busy: number;
  readonly idle: number;
  readonly degraded: number;
  readonly offline: number;
  readonly totalCores: number;
  readonly avgCpuPercent: number;
  readonly totalMemoryBytes: number;
  readonly usedMemoryBytes: number;
  readonly activeWorkloads: number;
  readonly runningJobs: number;
  readonly queuedJobs: number;
  readonly storageWarnings: number;
  readonly storageCriticals: number;
}

export interface MachineListResponse {
  readonly machines: readonly MachineView[];
  readonly summary: MachineFleetSummary;
}

export interface MachineDetailResponse {
  readonly machine: MachineView;
  readonly history: readonly MachineMetricsSample[];
  readonly volumes: readonly StorageVolume[];
  readonly workloads: readonly Workload[];
  readonly jobs: readonly ForgeJob[];
  readonly linkedDevice: LinkedDeviceSummary | null;
}

export interface HeartbeatResponse {
  readonly machine: MachineView;
  readonly serverTime: string;
  readonly recommendedIntervalSeconds: number;
}

// --- Distributed Job Queue ---

export interface ForgeJobCreateInput {
  readonly title: string;
  readonly type: string;
  readonly priority?: number | undefined;
  readonly requiredTags?: readonly string[] | undefined;
  readonly requiredHarness?: string | null | undefined;
  readonly targetMachineId?: string | null | undefined;
  readonly payload?: unknown;
  readonly maxRetries?: number | undefined;
  readonly scheduledFor?: string | null | undefined;
}

export interface ForgeJob {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly status: ForgeJobStatus;
  readonly priority: number;
  readonly requiredTags: readonly string[];
  readonly requiredHarness: string | null;
  readonly targetMachineId: string | null;
  readonly payload: unknown;
  readonly result: unknown;
  readonly errorMessage: string | null;
  readonly progressPercent: number | null;
  readonly progressMessage: string | null;
  readonly attempts: number;
  readonly maxRetries: number;
  readonly scheduledFor: string | null;
  readonly assignedMachineId: string | null;
  readonly assignedWorkerId: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface ClaimedForgeJob extends ForgeJob {
  readonly leaseToken: string;
}

export interface ForgeJobEvent {
  readonly id: number;
  readonly jobId: string;
  readonly eventType: ForgeJobEventType;
  readonly actor: string | null;
  readonly machineId: string | null;
  readonly message: string;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ForgeJobClaimInput {
  readonly machineId: string;
  readonly workerId: string;
  readonly tags?: readonly string[] | undefined;
  readonly harnesses?: readonly string[] | undefined;
  readonly leaseSeconds?: number | undefined;
}

export interface ForgeJobHeartbeatInput {
  readonly leaseToken: string;
  readonly progressPercent?: number | null | undefined;
  readonly progressMessage?: string | null | undefined;
  readonly leaseSeconds?: number | undefined;
}

export interface ForgeJobCompleteInput {
  readonly leaseToken: string;
  readonly result?: unknown;
}

export interface ForgeJobFailInput {
  readonly leaseToken: string;
  readonly errorMessage: string;
  readonly retryable?: boolean | undefined;
}

export interface ForgeJobListResponse {
  readonly jobs: readonly ForgeJob[];
  readonly total: number;
  readonly page: number;
  readonly limit: number;
}

export interface ForgeJobDetailResponse {
  readonly job: ForgeJob;
  readonly events: readonly ForgeJobEvent[];
}

export interface QueueStatsCounts {
  readonly queued: number;
  readonly leased: number;
  readonly running: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly deadLetter: number;
}

export interface QueuePriorityLanes {
  readonly critical: number;
  readonly high: number;
  readonly normal: number;
  readonly low: number;
}

export interface QueueMachineSlot {
  readonly machineId: string;
  readonly displayName: string;
  readonly effectiveStatus: MachineEffectiveStatus;
  readonly maxConcurrency: number;
  readonly activeSlots: number;
  readonly runningJobs: number;
}

export interface QueueThroughputBucket {
  readonly bucket: string;
  readonly completed: number;
  readonly failed: number;
  readonly enqueued: number;
}

export interface QueueStatsResponse {
  readonly counts: QueueStatsCounts;
  readonly priorityLanes: QueuePriorityLanes;
  readonly machines: readonly QueueMachineSlot[];
  readonly throughput: readonly QueueThroughputBucket[];
  readonly avgWaitMs: number;
  readonly avgRunMs: number;
}

// --- Subscriptions (F35) ---

export interface SubscriptionWindowView {
  readonly label: string;
  readonly windowSeconds: number;
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
  readonly percentUsed: number;
  readonly percentRemaining: number;
  readonly status: SubscriptionHealthStatus;
  readonly resetAt: string;
  readonly resetsInSeconds: number;
  readonly source: 'override' | 'usage_events';
}

export interface SubscriptionView {
  readonly id: string;
  readonly provider: string;
  readonly planName: string;
  readonly accountLabel: string;
  readonly harness: string;
  readonly billingCycle: SubscriptionBillingCycle;
  readonly quotaUnit: SubscriptionQuotaUnit;
  readonly monthlyPriceUsd: number;
  readonly enabled: boolean;
  readonly primaryWindow: SubscriptionWindowView;
  readonly secondaryWindow?: SubscriptionWindowView | undefined;
  readonly apiEquivalentUsd: number;
  readonly valueRatio: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubscriptionSummary {
  readonly totalActive: number;
  readonly totalMonthlyCostUsd: number;
  readonly totalApiEquivalentUsd: number;
  readonly warningCount: number;
  readonly criticalCount: number;
  readonly exhaustedCount: number;
}

export interface SubscriptionListResponse {
  readonly subscriptions: readonly SubscriptionView[];
  readonly summary: SubscriptionSummary;
}

export interface SubscriptionCreateInput {
  readonly provider: string;
  readonly planName: string;
  readonly accountLabel?: string | undefined;
  readonly harness: string;
  readonly billingCycle: SubscriptionBillingCycle;
  readonly windowSeconds?: number | undefined;
  readonly resetAt?: string | null | undefined;
  readonly quotaUnit: SubscriptionQuotaUnit;
  readonly quotaLimit: number;
  readonly monthlyPriceUsd?: number | undefined;
  readonly overrideUsed?: number | null | undefined;
  readonly secondaryWindowLabel?: string | null | undefined;
  readonly secondaryWindowSeconds?: number | null | undefined;
  readonly secondaryQuotaLimit?: number | null | undefined;
  readonly secondaryOverrideUsed?: number | null | undefined;
  readonly secondaryResetAt?: string | null | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SubscriptionPatchInput {
  readonly provider?: string | undefined;
  readonly planName?: string | undefined;
  readonly accountLabel?: string | undefined;
  readonly harness?: string | undefined;
  readonly billingCycle?: SubscriptionBillingCycle | undefined;
  readonly windowSeconds?: number | undefined;
  readonly resetAt?: string | null | undefined;
  readonly quotaUnit?: SubscriptionQuotaUnit | undefined;
  readonly quotaLimit?: number | undefined;
  readonly monthlyPriceUsd?: number | undefined;
  readonly overrideUsed?: number | null | undefined;
  readonly secondaryWindowLabel?: string | null | undefined;
  readonly secondaryWindowSeconds?: number | null | undefined;
  readonly secondaryQuotaLimit?: number | null | undefined;
  readonly secondaryOverrideUsed?: number | null | undefined;
  readonly secondaryResetAt?: string | null | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SubscriptionSnapshotInput {
  readonly id?: string | undefined;
  readonly provider: string;
  readonly harness: string;
  readonly planName?: string | undefined;
  readonly accountLabel?: string | undefined;
  readonly primaryUsed: number;
  readonly primaryLimit?: number | undefined;
  readonly primaryResetAt?: string | null | undefined;
  readonly secondaryUsed?: number | null | undefined;
  readonly secondaryLimit?: number | null | undefined;
  readonly secondaryResetAt?: string | null | undefined;
}

export interface SubscriptionSnapshotUpsertResponse {
  readonly updatedCount: number;
  readonly subscriptions: readonly SubscriptionView[];
}

// --- Health ---

export interface ForgeHealthSummary {
  readonly devices: number;
  readonly machines: number;
  readonly onlineMachines: number;
  readonly activeWorkloads: number;
  readonly queuedJobs: number;
  readonly activeSubscriptions: number;
}
