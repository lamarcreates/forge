import type {
  ForgeStatusConfig,
  MachineEffectiveStatus,
  MachineReportedStatus,
  StorageHealth,
} from '#lib/shared/forge';

/**
 * Computes storage utilization percentage safely, returning 0 for zero-byte or invalid volumes.
 */
export const computeStorageUtilization = (usedBytes: number, totalBytes: number): number => {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  if (!Number.isFinite(usedBytes) || usedBytes <= 0) return 0;
  const pct = (usedBytes / totalBytes) * 100;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
};

/**
 * Classifies storage health against configured warning and critical percentage thresholds.
 */
export const classifyStorageHealth = (
  utilizationPercent: number,
  thresholds: { readonly warnPercent: number; readonly critPercent: number },
): StorageHealth => {
  if (utilizationPercent >= thresholds.critPercent) return 'critical';
  if (utilizationPercent >= thresholds.warnPercent) return 'warning';
  return 'healthy';
};

export interface MachineStatusInput {
  readonly lastHeartbeatAt: string;
  readonly reportedStatus: MachineReportedStatus;
  readonly draining: boolean;
  readonly cpuPercent: number;
  readonly memoryUsedBytes: number;
  readonly memoryTotalBytes: number;
  readonly activeWorkloadsCount: number;
  readonly runningJobsCount: number;
  readonly hasCriticalDisk: boolean;
}

export interface ComputedMachineStatus {
  readonly effectiveStatus: MachineEffectiveStatus;
  readonly staleSeconds: number;
  readonly isOnline: boolean;
  readonly draining: boolean;
  readonly memoryPercent: number;
}

/**
 * Computes authoritative server-UTC staleness and effective fleet status with strict precedence:
 *   offline (> offlineSeconds) > degraded (stale / reported degraded / critical CPU/RAM/disk) > busy (workloads/jobs/CPU>=70%) > idle.
 * `draining` is preserved orthogonally so fleet status totals stay disjoint.
 */
export const computeMachineStatus = (
  input: MachineStatusInput,
  config: Pick<ForgeStatusConfig, 'heartbeatStaleSeconds' | 'heartbeatOfflineSeconds'>,
  nowMs: number = Date.now(),
): ComputedMachineStatus => {
  const lastMs = Date.parse(input.lastHeartbeatAt);
  const elapsedMs = Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : (config.heartbeatOfflineSeconds + 1) * 1000;
  const staleSeconds = Math.floor(elapsedMs / 1000);

  const memoryPercent = computeStorageUtilization(input.memoryUsedBytes, input.memoryTotalBytes);
  const draining = input.draining || input.reportedStatus === 'draining';

  if (elapsedMs > config.heartbeatOfflineSeconds * 1000) {
    return {
      effectiveStatus: 'offline',
      staleSeconds,
      isOnline: false,
      draining,
      memoryPercent,
    };
  }

  if (
    elapsedMs >= config.heartbeatStaleSeconds * 1000 ||
    input.reportedStatus === 'degraded' ||
    input.cpuPercent >= 95 ||
    memoryPercent >= 95 ||
    input.hasCriticalDisk
  ) {
    return {
      effectiveStatus: 'degraded',
      staleSeconds,
      isOnline: true,
      draining,
      memoryPercent,
    };
  }

  if (input.activeWorkloadsCount > 0 || input.runningJobsCount > 0 || input.cpuPercent >= 70) {
    return {
      effectiveStatus: 'busy',
      staleSeconds,
      isOnline: true,
      draining,
      memoryPercent,
    };
  }

  return {
    effectiveStatus: 'idle',
    staleSeconds,
    isOnline: true,
    draining,
    memoryPercent,
  };
};
