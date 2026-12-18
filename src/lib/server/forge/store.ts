import { Database } from 'bun:sqlite';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_JOB_LEASE_SECONDS,
  DEFAULT_STORAGE_CRIT_PERCENT,
  DEFAULT_STORAGE_WARN_PERCENT,
  HISTORY_RETENTION_MS,
  MAX_HISTORY_SAMPLES,
  MAX_JOB_PAYLOAD_BYTES,
  MAX_JOB_RESULT_BYTES,
  MAX_LOG_TAIL_BYTES,
  type ClaimedForgeJob,
  type ForgeHealthSummary,
  type ForgeJob,
  type ForgeJobClaimInput,
  type ForgeJobCompleteInput,
  type ForgeJobCreateInput,
  type ForgeJobDetailResponse,
  type ForgeJobEvent,
  type ForgeJobEventType,
  type ForgeJobFailInput,
  type ForgeJobHeartbeatInput,
  type ForgeJobListResponse,
  type ForgeJobStatus,
  type ForgeStatusConfig,
  type HeartbeatResponse,
  type LinkedDeviceSummary,
  type MachineDetailResponse,
  type MachineHeartbeatInput,
  type MachineHistoryWindow,
  type MachineListResponse,
  type MachineMetricsSample,
  type MachinePatchInput,
  type MachineReportedStatus,
  type MachineView,
  type QueueMachineSlot,
  type QueueStatsResponse,
  type QueueStatsWindow,
  type QueueThroughputBucket,
  type StorageAlert,
  type StorageHealth,
  type StorageListResponse,
  type StorageMachineSummary,
  type StorageVolume,
  type StorageVolumeInput,
  type SubscriptionCreateInput,
  type SubscriptionListResponse,
  type SubscriptionPatchInput,
  type SubscriptionSnapshotInput,
  type SubscriptionSnapshotUpsertResponse,
  type SubscriptionView,
  type Workload,
  type WorkloadCreateInput,
  type WorkloadInput,
  type WorkloadKind,
  type WorkloadListResponse,
  type WorkloadPatchInput,
  type WorkloadSort,
  type WorkloadStatus,
} from '#lib/shared/forge';
import { resolveAuthDatabasePath } from './auth-store';
import { classifyStorageHealth, computeMachineStatus, computeStorageUtilization } from './status';
import {
  createSubscription as createSubscriptionRow,
  deleteSubscription as deleteSubscriptionRow,
  listSubscriptions as listSubscriptionRows,
  updateSubscription as updateSubscriptionRow,
  upsertSubscriptionSnapshots as upsertSubscriptionSnapshotRows,
  type SubscriptionListFilters,
} from './subscriptions';
import { ForgeStoreError, capLogTail, serializeAndValidateJsonBytes } from './validation';

const BUSY_RETRY_MS = 5_000;

const escapeLikePattern = (value: string): string => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export interface WorkloadMutationOptions {
  readonly allowedMachineId?: string | null | undefined;
  readonly rejectMirroredJob?: boolean | undefined;
}

export interface JobLeaseAuthOptions {
  readonly allowedMachineId?: string | null | undefined;
}

export interface ForgeStoreOptions {
  readonly databasePath?: string | undefined;
  readonly dataDirectory?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly config?: Partial<ForgeStatusConfig> | undefined;
}

export interface MachineListFilters {
  readonly status?: string | undefined;
  readonly tag?: string | undefined;
  readonly os?: string | undefined;
  readonly q?: string | undefined;
  readonly machineId?: string | undefined;
}

export interface StorageListFilters {
  readonly machine?: string | undefined;
  readonly health?: 'all' | 'warning' | 'critical' | undefined;
  readonly q?: string | undefined;
}

export interface WorkloadListFilters {
  readonly machine?: string | undefined;
  readonly restrictMachineId?: string | undefined;
  readonly status?: WorkloadStatus | undefined;
  readonly harness?: string | undefined;
  readonly q?: string | undefined;
  readonly sort?: WorkloadSort | undefined;
  readonly page?: number | undefined;
  readonly limit?: number | undefined;
}

export interface JobListFilters {
  readonly status?: ForgeJobStatus | undefined;
  readonly priority?: string | undefined;
  readonly machine?: string | undefined;
  readonly type?: string | undefined;
  readonly q?: string | undefined;
  readonly page?: number | undefined;
  readonly limit?: number | undefined;
}

interface MachineRow {
  readonly id: string;
  readonly hostname: string;
  readonly display_name: string;
  readonly os: string;
  readonly arch: string;
  readonly ip_address: string | null;
  readonly tags: string;
  readonly cpu_cores: number;
  readonly cpu_model: string | null;
  readonly cpu_percent: number;
  readonly memory_used_bytes: number;
  readonly memory_total_bytes: number;
  readonly load_avg_1m: number;
  readonly load_avg_5m: number;
  readonly load_avg_15m: number;
  readonly uptime_seconds: number;
  readonly max_concurrency: number;
  readonly active_slots: number;
  readonly harnesses: string;
  readonly agent_version: string | null;
  readonly reported_status: MachineReportedStatus;
  readonly draining: number;
  readonly linked_device_id: string | null;
  readonly first_seen_at: string;
  readonly last_heartbeat_at: string;
  readonly updated_at: string;
}

interface MetricsHistoryRow {
  readonly id: number;
  readonly machine_id: string;
  readonly recorded_at: string;
  readonly cpu_percent: number;
  readonly memory_used_bytes: number;
  readonly memory_total_bytes: number;
  readonly load_avg_1m: number;
  readonly active_workloads: number;
  readonly active_slots: number;
}

interface StorageVolumeRow {
  readonly id: string;
  readonly machine_id: string;
  readonly mount_point: string;
  readonly device_name: string;
  readonly filesystem: string;
  readonly label: string | null;
  readonly total_bytes: number;
  readonly used_bytes: number;
  readonly available_bytes: number;
  readonly utilization_percent: number;
  readonly health: StorageHealth;
  readonly updated_at: string;
}

interface WorkloadRow {
  readonly id: string;
  readonly machine_id: string;
  readonly machine_display_name?: string | null;
  readonly job_id: string | null;
  readonly title: string;
  readonly description: string;
  readonly kind: WorkloadKind;
  readonly harness: string | null;
  readonly status: WorkloadStatus;
  readonly progress_percent: number | null;
  readonly progress_message: string | null;
  readonly pid: number | null;
  readonly command: string | null;
  readonly project: string | null;
  readonly trace_url: string | null;
  readonly t3_thread_id: string | null;
  readonly t3_thread_url: string | null;
  readonly metadata_json: string;
  readonly log_tail: string;
  readonly started_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

interface ForgeJobRow {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly status: ForgeJobStatus;
  readonly priority: number;
  readonly required_tags: string;
  readonly required_harness: string | null;
  readonly target_machine_id: string | null;
  readonly payload_json: string;
  readonly result_json: string | null;
  readonly error_message: string | null;
  readonly progress_percent: number | null;
  readonly progress_message: string | null;
  readonly attempts: number;
  readonly max_retries: number;
  readonly scheduled_for: string | null;
  readonly assigned_machine_id: string | null;
  readonly assigned_worker_id: string | null;
  readonly lease_token: string | null;
  readonly lease_expires_at: string | null;
  readonly created_by: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

interface ForgeJobEventRow {
  readonly id: number;
  readonly job_id: string;
  readonly event_type: ForgeJobEventType;
  readonly actor: string | null;
  readonly machine_id: string | null;
  readonly message: string;
  readonly details_json: string;
  readonly created_at: string;
}

interface UpstreamDeviceRow {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly last_seen: string | null;
  readonly revoked_at: string | null;
  readonly collector_version: string;
}

const REQUIRED_TABLES = [
  'machines',
  'machine_metrics_history',
  'forge_jobs',
  'forge_job_events',
  'workloads',
  'storage_volumes',
  'subscriptions',
] as const;

const REQUIRED_INDEXES = [
  'idx_machines_last_heartbeat_at',
  'idx_machines_draining',
  'idx_machine_metrics_history_machine_time',
  'idx_forge_jobs_claim',
  'idx_forge_jobs_lease_expiry',
  'idx_forge_jobs_assigned_machine',
  'idx_forge_jobs_target_machine',
  'idx_forge_jobs_created_at',
  'idx_forge_job_events_job_id',
  'idx_forge_job_events_created_at',
  'idx_workloads_machine_status',
  'idx_workloads_status_updated',
  'idx_workloads_harness',
  'idx_workloads_job_id_unique',
  'idx_storage_volumes_machine_id',
  'idx_storage_volumes_health',
  'idx_subscriptions_enabled',
  'idx_subscriptions_provider_harness',
] as const;

const isSqliteBusy = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    error.message.includes('SQLITE_BUSY') ||
    error.message.includes('database is locked')
  );
};

const ensureWalMode = (db: Database): void => {
  const current = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
  if (current?.journal_mode?.toLowerCase() === 'wal') return;
  const deadline = Date.now() + BUSY_RETRY_MS;
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(sleepBuffer, 0, 0, 15);
    }
  }
};

const runImmediate = <T>(db: Database, fn: () => T): T => {
  const deadline = Date.now() + BUSY_RETRY_MS;
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      db.exec('BEGIN IMMEDIATE');
      break;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(sleepBuffer, 0, 0, 10);
    }
  }
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction already aborted.
      }
    }
    throw error;
  }
};

const ensureSchema = (db: Database): void => {
  const existing = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')")
      .all()
      .map((row) => row.name),
  );
  const allPresent =
    REQUIRED_TABLES.every((name) => existing.has(name)) && REQUIRED_INDEXES.every((name) => existing.has(name));
  if (allPresent) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL,
      display_name TEXT NOT NULL,
      os TEXT NOT NULL,
      arch TEXT NOT NULL,
      ip_address TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      cpu_cores INTEGER NOT NULL DEFAULT 0 CHECK(cpu_cores >= 0),
      cpu_model TEXT,
      cpu_percent REAL NOT NULL DEFAULT 0 CHECK(cpu_percent >= 0 AND cpu_percent <= 100),
      memory_used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(memory_used_bytes >= 0),
      memory_total_bytes INTEGER NOT NULL DEFAULT 0 CHECK(memory_total_bytes >= 0),
      load_avg_1m REAL NOT NULL DEFAULT 0 CHECK(load_avg_1m >= 0),
      load_avg_5m REAL NOT NULL DEFAULT 0 CHECK(load_avg_5m >= 0),
      load_avg_15m REAL NOT NULL DEFAULT 0 CHECK(load_avg_15m >= 0),
      uptime_seconds INTEGER NOT NULL DEFAULT 0 CHECK(uptime_seconds >= 0),
      max_concurrency INTEGER NOT NULL DEFAULT 4 CHECK(max_concurrency >= 1),
      active_slots INTEGER NOT NULL DEFAULT 0 CHECK(active_slots >= 0),
      harnesses TEXT NOT NULL DEFAULT '[]',
      agent_version TEXT,
      reported_status TEXT NOT NULL DEFAULT 'online'
        CHECK(reported_status IN ('online', 'degraded', 'draining')),
      draining INTEGER NOT NULL DEFAULT 0 CHECK(draining IN (0, 1)),
      linked_device_id TEXT,
      first_seen_at TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_machines_last_heartbeat_at ON machines(last_heartbeat_at);
    CREATE INDEX IF NOT EXISTS idx_machines_draining ON machines(draining);

    CREATE TABLE IF NOT EXISTS machine_metrics_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      recorded_at TEXT NOT NULL,
      cpu_percent REAL NOT NULL CHECK(cpu_percent >= 0 AND cpu_percent <= 100),
      memory_used_bytes INTEGER NOT NULL CHECK(memory_used_bytes >= 0),
      memory_total_bytes INTEGER NOT NULL CHECK(memory_total_bytes >= 0),
      load_avg_1m REAL NOT NULL CHECK(load_avg_1m >= 0),
      active_workloads INTEGER NOT NULL DEFAULT 0 CHECK(active_workloads >= 0),
      active_slots INTEGER NOT NULL DEFAULT 0 CHECK(active_slots >= 0)
    );
    CREATE INDEX IF NOT EXISTS idx_machine_metrics_history_machine_time
      ON machine_metrics_history(machine_id, recorded_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS forge_jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued', 'leased', 'running', 'completed', 'failed', 'cancelled', 'dead_letter')),
      priority INTEGER NOT NULL DEFAULT 50 CHECK(priority >= 0 AND priority <= 100),
      required_tags TEXT NOT NULL DEFAULT '[]',
      required_harness TEXT,
      target_machine_id TEXT REFERENCES machines(id) ON DELETE SET NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      error_message TEXT,
      progress_percent REAL CHECK(progress_percent IS NULL OR (progress_percent >= 0 AND progress_percent <= 100)),
      progress_message TEXT,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      max_retries INTEGER NOT NULL DEFAULT 3 CHECK(max_retries >= 0 AND max_retries <= 20),
      scheduled_for TEXT,
      assigned_machine_id TEXT REFERENCES machines(id) ON DELETE SET NULL,
      assigned_worker_id TEXT,
      lease_token TEXT,
      lease_expires_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_forge_jobs_claim
      ON forge_jobs(status, priority DESC, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_forge_jobs_lease_expiry
      ON forge_jobs(status, lease_expires_at);
    CREATE INDEX IF NOT EXISTS idx_forge_jobs_assigned_machine
      ON forge_jobs(assigned_machine_id, status);
    CREATE INDEX IF NOT EXISTS idx_forge_jobs_target_machine
      ON forge_jobs(target_machine_id);
    CREATE INDEX IF NOT EXISTS idx_forge_jobs_created_at
      ON forge_jobs(created_at DESC);

    CREATE TABLE IF NOT EXISTS forge_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES forge_jobs(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'enqueued', 'claimed', 'heartbeat', 'progress', 'completed',
        'failed', 'requeued', 'lease_expired', 'dead_lettered', 'cancelled', 'retried'
      )),
      actor TEXT,
      machine_id TEXT,
      message TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_forge_job_events_job_id ON forge_job_events(job_id, id ASC);
    CREATE INDEX IF NOT EXISTS idx_forge_job_events_created_at ON forge_job_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS workloads (
      id TEXT PRIMARY KEY,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      job_id TEXT REFERENCES forge_jobs(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'agent'
        CHECK(kind IN ('agent', 'job', 'process', 'service', 'sync', 'custom')),
      harness TEXT,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
      progress_percent REAL CHECK(progress_percent IS NULL OR (progress_percent >= 0 AND progress_percent <= 100)),
      progress_message TEXT,
      pid INTEGER CHECK(pid IS NULL OR pid >= 0),
      command TEXT,
      project TEXT,
      trace_url TEXT,
      t3_thread_id TEXT,
      t3_thread_url TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      log_tail TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workloads_machine_status ON workloads(machine_id, status);
    CREATE INDEX IF NOT EXISTS idx_workloads_status_updated ON workloads(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workloads_harness ON workloads(harness);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workloads_job_id_unique
      ON workloads(job_id) WHERE job_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS storage_volumes (
      id TEXT PRIMARY KEY,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      mount_point TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      filesystem TEXT NOT NULL DEFAULT '',
      label TEXT,
      total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0),
      used_bytes INTEGER NOT NULL CHECK(used_bytes >= 0),
      available_bytes INTEGER NOT NULL CHECK(available_bytes >= 0),
      utilization_percent REAL NOT NULL CHECK(utilization_percent >= 0 AND utilization_percent <= 100),
      health TEXT NOT NULL CHECK(health IN ('healthy', 'warning', 'critical')),
      updated_at TEXT NOT NULL,
      UNIQUE(machine_id, mount_point)
    );
    CREATE INDEX IF NOT EXISTS idx_storage_volumes_machine_id ON storage_volumes(machine_id);
    CREATE INDEX IF NOT EXISTS idx_storage_volumes_health ON storage_volumes(health);

    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      plan_name TEXT NOT NULL,
      account_label TEXT NOT NULL DEFAULT '',
      harness TEXT NOT NULL,
      billing_cycle TEXT NOT NULL CHECK(billing_cycle IN ('rolling_5h', 'rolling_24h', 'weekly', 'monthly', 'custom')),
      window_seconds INTEGER NOT NULL CHECK(window_seconds > 0),
      reset_at TEXT,
      quota_unit TEXT NOT NULL CHECK(quota_unit IN ('usd', 'tokens', 'requests', 'percent')),
      quota_limit REAL NOT NULL CHECK(quota_limit > 0),
      monthly_price_usd REAL NOT NULL DEFAULT 0 CHECK(monthly_price_usd >= 0),
      override_used REAL CHECK(override_used IS NULL OR override_used >= 0),
      override_updated_at TEXT,
      secondary_window_label TEXT,
      secondary_window_seconds INTEGER CHECK(secondary_window_seconds IS NULL OR secondary_window_seconds > 0),
      secondary_quota_limit REAL CHECK(secondary_quota_limit IS NULL OR secondary_quota_limit > 0),
      secondary_override_used REAL CHECK(secondary_override_used IS NULL OR secondary_override_used >= 0),
      secondary_reset_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subscriptions_enabled ON subscriptions(enabled);
    CREATE INDEX IF NOT EXISTS idx_subscriptions_provider_harness ON subscriptions(provider, harness);
  `);
};

const hasTable = (db: Database, tableName: string): boolean =>
  db
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) !== null;

const parseJsonStringArray = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
};

const parseJsonObject = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};

const parseJsonUnknown = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const constantTimeEqual = (a: string, b: string): boolean => {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
};

const toMetricsSample = (row: MetricsHistoryRow): MachineMetricsSample => ({
  id: row.id,
  machineId: row.machine_id,
  recordedAt: row.recorded_at,
  cpuPercent: row.cpu_percent,
  memoryUsedBytes: row.memory_used_bytes,
  memoryTotalBytes: row.memory_total_bytes,
  loadAvg1m: row.load_avg_1m,
  activeWorkloads: row.active_workloads,
  activeSlots: row.active_slots,
});

const toStorageVolume = (
  row: StorageVolumeRow,
  thresholds: { readonly warnPercent: number; readonly critPercent: number },
): StorageVolume => ({
  id: row.id,
  machineId: row.machine_id,
  mountPoint: row.mount_point,
  deviceName: row.device_name,
  filesystem: row.filesystem,
  label: row.label,
  totalBytes: row.total_bytes,
  usedBytes: row.used_bytes,
  availableBytes: row.available_bytes,
  utilizationPercent: row.utilization_percent,
  health: classifyStorageHealth(row.utilization_percent, thresholds),
  updatedAt: row.updated_at,
});

const toWorkload = (row: WorkloadRow): Workload => ({
  id: row.id,
  machineId: row.machine_id,
  machineDisplayName: row.machine_display_name ?? null,
  jobId: row.job_id,
  title: row.title,
  description: row.description,
  kind: row.kind,
  harness: row.harness,
  status: row.status,
  progressPercent: row.progress_percent,
  progressMessage: row.progress_message,
  pid: row.pid,
  command: row.command,
  project: row.project,
  traceUrl: row.trace_url,
  t3ThreadId: row.t3_thread_id,
  t3ThreadUrl: row.t3_thread_url,
  metadata: parseJsonObject(row.metadata_json),
  logTail: row.log_tail,
  startedAt: row.started_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
});

/**
 * Maps a `forge_jobs` row to a public `ForgeJob` DTO.
 * Intentionally strips `lease_token` so it is NEVER exposed outside `claimJob`.
 */
const toForgeJob = (row: ForgeJobRow): ForgeJob => ({
  id: row.id,
  title: row.title,
  type: row.type,
  status: row.status,
  priority: row.priority,
  requiredTags: parseJsonStringArray(row.required_tags),
  requiredHarness: row.required_harness,
  targetMachineId: row.target_machine_id,
  payload: parseJsonUnknown(row.payload_json),
  result: parseJsonUnknown(row.result_json),
  errorMessage: row.error_message,
  progressPercent: row.progress_percent,
  progressMessage: row.progress_message,
  attempts: row.attempts,
  maxRetries: row.max_retries,
  scheduledFor: row.scheduled_for,
  assignedMachineId: row.assigned_machine_id,
  assignedWorkerId: row.assigned_worker_id,
  leaseExpiresAt: row.lease_expires_at,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  startedAt: row.started_at,
  completedAt: row.completed_at,
});

const toForgeJobEvent = (row: ForgeJobEventRow): ForgeJobEvent => ({
  id: row.id,
  jobId: row.job_id,
  eventType: row.event_type,
  actor: row.actor,
  machineId: row.machine_id,
  message: row.message,
  details: parseJsonObject(row.details_json),
  createdAt: row.created_at,
});

const resolveConfig = (overrides?: Partial<ForgeStatusConfig>): ForgeStatusConfig => {
  const heartbeatStaleSeconds = overrides?.heartbeatStaleSeconds ?? DEFAULT_HEARTBEAT_STALE_SECONDS;
  const heartbeatOfflineSeconds = Math.max(
    heartbeatStaleSeconds + 1,
    overrides?.heartbeatOfflineSeconds ?? DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
  );
  const storageWarnPercent = overrides?.storageWarnPercent ?? DEFAULT_STORAGE_WARN_PERCENT;
  const storageCritPercent = Math.max(
    storageWarnPercent,
    overrides?.storageCritPercent ?? DEFAULT_STORAGE_CRIT_PERCENT,
  );
  const jobLeaseSeconds = Math.min(600, Math.max(1, overrides?.jobLeaseSeconds ?? DEFAULT_JOB_LEASE_SECONDS));
  return {
    heartbeatStaleSeconds,
    heartbeatOfflineSeconds,
    storageWarnPercent,
    storageCritPercent,
    jobLeaseSeconds,
  };
};

export interface ForgeStore {
  readonly databasePath: string;
  readonly config: ForgeStatusConfig;

  recordHeartbeat: (input: MachineHeartbeatInput, nowMs?: number) => HeartbeatResponse;
  listMachines: (filters?: MachineListFilters, nowMs?: number) => MachineListResponse;
  getMachineDetail: (id: string, window?: MachineHistoryWindow, nowMs?: number) => MachineDetailResponse;
  updateMachine: (id: string, patch: MachinePatchInput, nowMs?: number) => MachineView;
  deleteMachine: (
    id: string,
    options?: { readonly force?: boolean | undefined; readonly nowMs?: number | undefined },
  ) => {
    readonly deleted: true;
  };

  replaceMachineStorage: (
    machineId: string,
    volumes: readonly StorageVolumeInput[],
    nowMs?: number,
  ) => { readonly updatedCount: number; readonly alerts: readonly StorageAlert[] };
  listStorage: (filters?: StorageListFilters, nowMs?: number) => StorageListResponse;

  ingestAgentWorkloads: (
    machineId: string,
    workloads: readonly WorkloadInput[],
    replaceActive?: boolean,
    nowMs?: number,
  ) => { readonly updatedCount: number; readonly workloads: readonly Workload[] };
  createWorkload: (input: WorkloadCreateInput, nowMs?: number) => Workload;
  listWorkloads: (filters?: WorkloadListFilters, nowMs?: number) => WorkloadListResponse;
  getWorkload: (id: string, nowMs?: number) => Workload;
  updateWorkload: (
    id: string,
    patch: WorkloadPatchInput,
    nowMs?: number,
    options?: WorkloadMutationOptions,
  ) => Workload;

  enqueueJob: (input: ForgeJobCreateInput, createdBy?: string | null, nowMs?: number) => ForgeJob;
  listJobs: (filters?: JobListFilters, nowMs?: number) => ForgeJobListResponse;
  getJobDetail: (id: string, nowMs?: number) => ForgeJobDetailResponse;
  claimJob: (input: ForgeJobClaimInput, nowMs?: number) => ClaimedForgeJob | null;
  heartbeatJob: (id: string, input: ForgeJobHeartbeatInput, nowMs?: number, options?: JobLeaseAuthOptions) => ForgeJob;
  completeJob: (id: string, input: ForgeJobCompleteInput, nowMs?: number, options?: JobLeaseAuthOptions) => ForgeJob;
  failJob: (id: string, input: ForgeJobFailInput, nowMs?: number, options?: JobLeaseAuthOptions) => ForgeJob;
  cancelJob: (id: string, reason?: string | null, actor?: string | null, nowMs?: number) => ForgeJob;
  retryJob: (id: string, actor?: string | null, nowMs?: number) => ForgeJob;
  getQueueStats: (window?: QueueStatsWindow, nowMs?: number, restrictMachineId?: string | null) => QueueStatsResponse;

  listSubscriptions: (filters?: SubscriptionListFilters, nowMs?: number) => SubscriptionListResponse;
  createSubscription: (input: SubscriptionCreateInput, nowMs?: number) => SubscriptionView;
  updateSubscription: (id: string, patch: SubscriptionPatchInput, nowMs?: number) => SubscriptionView;
  deleteSubscription: (id: string) => { readonly deleted: true };
  upsertSubscriptionSnapshots: (
    snapshots: readonly SubscriptionSnapshotInput[],
    nowMs?: number,
  ) => SubscriptionSnapshotUpsertResponse;

  getHealthSummary: (nowMs?: number) => ForgeHealthSummary;
  close: () => void;
}

export const openForgeStore = (options: ForgeStoreOptions = {}): ForgeStore => {
  const env = options.env ?? process.env;
  const databasePath = resolveAuthDatabasePath(options, env);
  const config = resolveConfig(options.config);
  const storageThresholds = {
    warnPercent: config.storageWarnPercent,
    critPercent: config.storageCritPercent,
  };

  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(databasePath, { create: true, readwrite: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (databasePath !== ':memory:') {
      ensureWalMode(db);
    }
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    ensureSchema(db);
    if (databasePath !== ':memory:' && process.platform !== 'win32') {
      try {
        chmodSync(databasePath, 0o600);
      } catch {
        // Ignore chmod errors on non-standard filesystems.
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }

  let closed = false;

  const insertJobEventTx = (
    jobId: string,
    eventType: ForgeJobEventType,
    actor: string | null,
    machineId: string | null,
    message: string,
    details: Record<string, unknown>,
    createdAt: string,
  ): void => {
    db.query(
      `INSERT INTO forge_job_events (job_id, event_type, actor, machine_id, message, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(jobId, eventType, actor, machineId, message, JSON.stringify(details), createdAt);
  };

  const upsertMirroredJobWorkloadTx = (
    job: ForgeJobRow,
    params: {
      readonly machineId: string;
      readonly status: WorkloadStatus;
      readonly progressPercent: number | null;
      readonly progressMessage: string | null;
      readonly completedAt: string | null;
      readonly nowIso: string;
    },
  ): void => {
    const workloadId = `job-${job.id}`;
    db.query(
      `INSERT INTO workloads (
         id, machine_id, job_id, title, description, kind, harness, status,
         progress_percent, progress_message, metadata_json, log_tail, started_at, updated_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, 'job', ?, ?, ?, ?, ?, '', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         machine_id = excluded.machine_id,
         job_id = excluded.job_id,
         title = excluded.title,
         description = excluded.description,
         kind = excluded.kind,
         harness = excluded.harness,
         status = excluded.status,
         progress_percent = excluded.progress_percent,
         progress_message = excluded.progress_message,
         pid = NULL,
         command = NULL,
         project = NULL,
         trace_url = NULL,
         t3_thread_id = NULL,
         t3_thread_url = NULL,
         metadata_json = excluded.metadata_json,
         log_tail = '',
         updated_at = excluded.updated_at,
         completed_at = excluded.completed_at`,
    ).run(
      workloadId,
      params.machineId,
      job.id,
      job.title,
      `Forge job (${job.type})`,
      job.required_harness,
      params.status,
      params.progressPercent,
      params.progressMessage,
      JSON.stringify({ jobType: job.type, priority: job.priority, attempts: job.attempts }),
      job.started_at ?? params.nowIso,
      params.nowIso,
      params.completedAt,
    );
  };

  const updateExistingMirroredJobWorkloadTx = (
    jobId: string,
    params: {
      readonly status: WorkloadStatus;
      readonly progressPercent?: number | null | undefined;
      readonly progressMessage?: string | null | undefined;
      readonly completedAt?: string | null | undefined;
      readonly nowIso: string;
    },
  ): void => {
    const workloadId = `job-${jobId}`;
    const existing = db
      .query<{ id: string }, [string, string]>('SELECT id FROM workloads WHERE id = ? AND job_id = ?')
      .get(workloadId, jobId);
    if (!existing) return;
    db.query(
      `UPDATE workloads
       SET status = ?,
           progress_percent = CASE WHEN ? THEN ? ELSE progress_percent END,
           progress_message = CASE WHEN ? THEN ? ELSE progress_message END,
           completed_at = CASE WHEN ? THEN ? ELSE completed_at END,
           updated_at = ?
       WHERE id = ? AND job_id = ?`,
    ).run(
      params.status,
      params.progressPercent !== undefined ? 1 : 0,
      params.progressPercent ?? null,
      params.progressMessage !== undefined ? 1 : 0,
      params.progressMessage ?? null,
      params.completedAt !== undefined ? 1 : 0,
      params.completedAt ?? null,
      params.nowIso,
      workloadId,
      jobId,
    );
  };

  const reclaimExpiredLeasesTx = (nowIso: string): number => {
    const expired = db
      .query<ForgeJobRow, [string]>(
        `SELECT * FROM forge_jobs
         WHERE status IN ('leased', 'running')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
      )
      .all(nowIso);

    for (const row of expired) {
      if (row.attempts < row.max_retries) {
        db.query(
          `UPDATE forge_jobs
           SET status = 'queued',
               assigned_machine_id = NULL,
               assigned_worker_id = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               progress_percent = NULL,
               progress_message = NULL,
               scheduled_for = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, row.id);
        insertJobEventTx(
          row.id,
          'lease_expired',
          'system',
          row.assigned_machine_id,
          'Lease expired; job requeued.',
          { attempts: row.attempts, maxRetries: row.max_retries },
          nowIso,
        );
        updateExistingMirroredJobWorkloadTx(row.id, {
          status: 'queued',
          progressPercent: 0,
          progressMessage: 'Lease expired; requeued.',
          completedAt: null,
          nowIso,
        });
      } else {
        db.query(
          `UPDATE forge_jobs
           SET status = 'dead_letter',
               assigned_machine_id = NULL,
               assigned_worker_id = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               error_message = COALESCE(error_message, 'Lease expired and max retries exhausted.'),
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, nowIso, row.id);
        insertJobEventTx(
          row.id,
          'lease_expired',
          'system',
          row.assigned_machine_id,
          'Lease expired with no retries remaining.',
          { attempts: row.attempts, maxRetries: row.max_retries },
          nowIso,
        );
        insertJobEventTx(
          row.id,
          'dead_lettered',
          'system',
          row.assigned_machine_id,
          'Moved to dead_letter after lease expiry.',
          { attempts: row.attempts, maxRetries: row.max_retries },
          nowIso,
        );
        updateExistingMirroredJobWorkloadTx(row.id, {
          status: 'failed',
          progressMessage: 'Lease expired; dead-lettered.',
          completedAt: nowIso,
          nowIso,
        });
      }
    }

    return expired.length;
  };

  const maybeReclaimExpiredLeases = (nowIso: string): void => {
    const hasExpired =
      db
        .query<{ found: number }, [string]>(
          `SELECT 1 AS found FROM forge_jobs
           WHERE status IN ('leased', 'running')
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= ?
           LIMIT 1`,
        )
        .get(nowIso) !== null;
    if (!hasExpired) return;
    runImmediate(db, () => {
      reclaimExpiredLeasesTx(nowIso);
    });
  };

  const replaceStorageForMachineTx = (
    machineId: string,
    volumes: readonly StorageVolumeInput[],
    nowIso: string,
  ): StorageVolume[] => {
    const dedupedByMount = new Map<string, StorageVolumeInput>();
    for (const volume of volumes) {
      dedupedByMount.set(volume.mountPoint, volume);
    }

    db.query('DELETE FROM storage_volumes WHERE machine_id = ?').run(machineId);

    const thresholds = {
      warnPercent: config.storageWarnPercent,
      critPercent: config.storageCritPercent,
    };

    const insertStmt = db.query(
      `INSERT INTO storage_volumes (
         id, machine_id, mount_point, device_name, filesystem, label,
         total_bytes, used_bytes, available_bytes, utilization_percent, health, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const inserted: StorageVolume[] = [];
    for (const volume of dedupedByMount.values()) {
      const id = `${machineId}:${volume.mountPoint}`;
      const utilizationPercent = computeStorageUtilization(volume.usedBytes, volume.totalBytes);
      const health = classifyStorageHealth(utilizationPercent, thresholds);
      insertStmt.run(
        id,
        machineId,
        volume.mountPoint,
        volume.deviceName ?? '',
        volume.filesystem ?? '',
        volume.label ?? null,
        volume.totalBytes,
        volume.usedBytes,
        volume.availableBytes,
        utilizationPercent,
        health,
        nowIso,
      );
      inserted.push({
        id,
        machineId,
        mountPoint: volume.mountPoint,
        deviceName: volume.deviceName ?? '',
        filesystem: volume.filesystem ?? '',
        label: volume.label ?? null,
        totalBytes: volume.totalBytes,
        usedBytes: volume.usedBytes,
        availableBytes: volume.availableBytes,
        utilizationPercent,
        health,
        updatedAt: nowIso,
      });
    }
    return inserted;
  };

  const upsertWorkloadsForMachineTx = (
    machineId: string,
    workloads: readonly WorkloadInput[],
    replaceActive: boolean,
    nowIso: string,
  ): Workload[] => {
    const machineRow = db
      .query<{ display_name: string }, [string]>('SELECT display_name FROM machines WHERE id = ?')
      .get(machineId);
    const machineDisplayName = machineRow?.display_name ?? null;
    const incomingIds = new Set<string>();
    const savedIds: string[] = [];

    for (const item of workloads) {
      const id = item.id ?? randomUUID();
      incomingIds.add(id);

      const existing = db
        .query<{ id: string; machine_id: string; job_id: string | null; started_at: string }, [string]>(
          'SELECT id, machine_id, job_id, started_at FROM workloads WHERE id = ?',
        )
        .get(id);

      if (existing?.job_id !== null && existing?.job_id !== undefined) {
        throw new ForgeStoreError('CONFLICT', 409, 'Cannot overwrite Forge-managed job workload.');
      }
      if (id.startsWith('job-')) {
        throw new ForgeStoreError(
          'INVALID_INPUT',
          400,
          'Workload IDs starting with "job-" are reserved for Forge-managed jobs.',
        );
      }
      if (existing && existing.machine_id !== machineId) {
        throw new ForgeStoreError('FORBIDDEN', 403, 'Workload belongs to a different machine.');
      }

      const status: WorkloadStatus = item.status ?? 'running';
      const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';
      const startedAt = item.startedAt ?? existing?.started_at ?? nowIso;
      const completedAt = item.completedAt !== undefined ? item.completedAt : isTerminal ? nowIso : null;
      const metadataJson = JSON.stringify(item.metadata ?? {});
      const logTail = item.logTail !== undefined ? capLogTail(item.logTail, MAX_LOG_TAIL_BYTES) : '';

      db.query(
        `INSERT INTO workloads (
           id, machine_id, job_id, title, description, kind, harness, status,
           progress_percent, progress_message, pid, command, project,
           trace_url, t3_thread_id, t3_thread_url, metadata_json, log_tail,
           started_at, updated_at, completed_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           description = excluded.description,
           kind = excluded.kind,
           harness = excluded.harness,
           status = excluded.status,
           progress_percent = excluded.progress_percent,
           progress_message = excluded.progress_message,
           pid = excluded.pid,
           command = excluded.command,
           project = excluded.project,
           trace_url = excluded.trace_url,
           t3_thread_id = excluded.t3_thread_id,
           t3_thread_url = excluded.t3_thread_url,
           metadata_json = excluded.metadata_json,
           log_tail = excluded.log_tail,
           updated_at = excluded.updated_at,
           completed_at = excluded.completed_at`,
      ).run(
        id,
        machineId,
        item.title,
        item.description ?? '',
        item.kind ?? 'agent',
        item.harness ?? null,
        status,
        item.progressPercent ?? null,
        item.progressMessage ?? null,
        item.pid ?? null,
        item.command ?? null,
        item.project ?? null,
        item.traceUrl ?? null,
        item.t3ThreadId ?? null,
        item.t3ThreadUrl ?? null,
        metadataJson,
        logTail,
        startedAt,
        nowIso,
        completedAt,
      );
      savedIds.push(id);
    }

    if (replaceActive) {
      const activeNonJobRows = db
        .query<{ id: string }, [string]>(
          `SELECT id FROM workloads
           WHERE machine_id = ?
             AND job_id IS NULL
             AND status IN ('running', 'queued')`,
        )
        .all(machineId);

      const closeStmt = db.query(
        `UPDATE workloads
         SET status = 'completed', completed_at = COALESCE(completed_at, ?), updated_at = ?
         WHERE id = ?`,
      );
      for (const row of activeNonJobRows) {
        if (!incomingIds.has(row.id)) {
          closeStmt.run(nowIso, nowIso, row.id);
        }
      }
    }

    const result: Workload[] = [];
    for (const id of savedIds) {
      const row = db.query<WorkloadRow, [string]>('SELECT * FROM workloads WHERE id = ?').get(id);
      if (row) {
        result.push(toWorkload({ ...row, machine_display_name: machineDisplayName }));
      }
    }
    return result;
  };

  const resolveLinkedDeviceRow = (machine: MachineRow): UpstreamDeviceRow | null => {
    if (!hasTable(db, 'devices')) return null;
    const directId = machine.linked_device_id ?? machine.id;
    const exact = db
      .query<UpstreamDeviceRow, [string]>(
        `SELECT id, name, platform, last_seen, revoked_at, collector_version
         FROM devices
         WHERE id = ?
         LIMIT 1`,
      )
      .get(directId);
    if (exact) return exact;

    if (machine.linked_device_id === null) {
      const byHostname = db
        .query<UpstreamDeviceRow, [string]>(
          `SELECT id, name, platform, last_seen, revoked_at, collector_version
           FROM devices
           WHERE revoked_at IS NULL
             AND LOWER(name) = LOWER(?)`,
        )
        .all(machine.hostname);
      if (byHostname.length === 1) return byHostname[0]!;
    }
    return null;
  };

  const buildLinkedDeviceSummary = (device: UpstreamDeviceRow | null): LinkedDeviceSummary | null => {
    if (!device) return null;
    let eventCount = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;

    if (hasTable(db, 'usage_events')) {
      const rows = db
        .query<{ payload: string }, [string]>('SELECT payload FROM usage_events WHERE device_id = ?')
        .all(device.id);
      eventCount = rows.length;
      for (const row of rows) {
        try {
          const parsed: unknown = JSON.parse(row.payload);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const obj = parsed as Record<string, unknown>;
          const input = typeof obj.inputTokens === 'number' && Number.isFinite(obj.inputTokens) ? obj.inputTokens : 0;
          const output =
            typeof obj.outputTokens === 'number' && Number.isFinite(obj.outputTokens) ? obj.outputTokens : 0;
          const cacheRead =
            typeof obj.cacheReadTokens === 'number' && Number.isFinite(obj.cacheReadTokens) ? obj.cacheReadTokens : 0;
          const cacheWrite =
            typeof obj.cacheWriteTokens === 'number' && Number.isFinite(obj.cacheWriteTokens)
              ? obj.cacheWriteTokens
              : 0;
          totalTokens += Math.max(0, input) + Math.max(0, output) + Math.max(0, cacheRead) + Math.max(0, cacheWrite);
          if (
            obj.costKnown !== false &&
            typeof obj.costUsd === 'number' &&
            Number.isFinite(obj.costUsd) &&
            obj.costUsd > 0
          ) {
            totalCostUsd += obj.costUsd;
          }
        } catch {
          // Ignore malformed event payloads.
        }
      }
    }

    return {
      id: device.id,
      name: device.name,
      platform: device.platform,
      lastSeen: device.last_seen,
      collectorVersion: device.collector_version,
      revokedAt: device.revoked_at,
      eventCount,
      totalTokens,
      totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
    };
  };

  const buildMachineView = (row: MachineRow, nowMs: number, historyLimit = 20): MachineView => {
    const activeWorkloadRows = db
      .query<WorkloadRow, [string]>(
        `SELECT * FROM workloads
         WHERE machine_id = ?
           AND status IN ('running', 'queued')
         ORDER BY updated_at DESC`,
      )
      .all(row.id);

    const runningWorkloadsCount = activeWorkloadRows.filter((w) => w.status === 'running').length;

    const runningJobsRow = db
      .query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM forge_jobs
         WHERE assigned_machine_id = ?
           AND status IN ('leased', 'running')`,
      )
      .get(row.id);
    const runningJobsCount = runningJobsRow?.count ?? 0;

    const machineStorageRows = db
      .query<{ utilization_percent: number }, [string]>(
        'SELECT utilization_percent FROM storage_volumes WHERE machine_id = ?',
      )
      .all(row.id);
    const hasCriticalDisk = machineStorageRows.some(
      (v) => classifyStorageHealth(v.utilization_percent, storageThresholds) === 'critical',
    );

    const computed = computeMachineStatus(
      {
        lastHeartbeatAt: row.last_heartbeat_at,
        reportedStatus: row.reported_status,
        draining: row.draining === 1,
        cpuPercent: row.cpu_percent,
        memoryUsedBytes: row.memory_used_bytes,
        memoryTotalBytes: row.memory_total_bytes,
        activeWorkloadsCount: runningWorkloadsCount,
        runningJobsCount,
        hasCriticalDisk,
      },
      config,
      nowMs,
    );

    const recentHistoryRows = db
      .query<MetricsHistoryRow, [string, number]>(
        `SELECT * FROM machine_metrics_history
         WHERE machine_id = ?
         ORDER BY recorded_at DESC, id DESC
         LIMIT ?`,
      )
      .all(row.id, historyLimit)
      .reverse();

    const linkedDevice = resolveLinkedDeviceRow(row);

    return {
      id: row.id,
      hostname: row.hostname,
      displayName: row.display_name,
      os: row.os,
      arch: row.arch,
      ipAddress: row.ip_address,
      tags: parseJsonStringArray(row.tags),
      cpuCores: row.cpu_cores,
      cpuModel: row.cpu_model,
      cpuPercent: row.cpu_percent,
      memoryUsedBytes: row.memory_used_bytes,
      memoryTotalBytes: row.memory_total_bytes,
      memoryPercent: computed.memoryPercent,
      loadAvg: [row.load_avg_1m, row.load_avg_5m, row.load_avg_15m],
      uptimeSeconds: row.uptime_seconds,
      maxConcurrency: row.max_concurrency,
      activeSlots: Math.max(row.active_slots, runningJobsCount),
      harnesses: parseJsonStringArray(row.harnesses),
      agentVersion: row.agent_version,
      reportedStatus: row.reported_status,
      draining: computed.draining,
      effectiveStatus: computed.effectiveStatus,
      staleSeconds: computed.staleSeconds,
      isOnline: computed.isOnline,
      firstSeenAt: row.first_seen_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      updatedAt: row.updated_at,
      activeWorkloads: activeWorkloadRows.map((w) => toWorkload({ ...w, machine_display_name: row.display_name })),
      runningJobsCount,
      recentHistory: recentHistoryRows.map(toMetricsSample),
      linkedDeviceId: linkedDevice?.id ?? null,
    };
  };

  // --- Machines & Telemetry ---

  const recordHeartbeat = (input: MachineHeartbeatInput, nowMs: number = Date.now()): HeartbeatResponse => {
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - HISTORY_RETENTION_MS).toISOString();

    runImmediate(db, () => {
      const existing = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(input.machineId);
      const reportedStatus: MachineReportedStatus = input.status ?? 'online';

      if (!existing) {
        db.query(
          `INSERT INTO machines (
             id, hostname, display_name, os, arch, ip_address, tags,
             cpu_cores, cpu_model, cpu_percent, memory_used_bytes, memory_total_bytes,
             load_avg_1m, load_avg_5m, load_avg_15m, uptime_seconds,
             max_concurrency, active_slots, harnesses, agent_version,
             reported_status, draining, linked_device_id,
             first_seen_at, last_heartbeat_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        ).run(
          input.machineId,
          input.hostname,
          input.displayName ?? input.hostname,
          input.os,
          input.arch,
          input.ipAddress ?? null,
          JSON.stringify(input.tags ?? []),
          input.cpuCores,
          input.cpuModel ?? null,
          input.cpuPercent,
          input.memoryUsedBytes,
          input.memoryTotalBytes,
          input.loadAvg[0],
          input.loadAvg[1],
          input.loadAvg[2],
          input.uptimeSeconds,
          input.maxConcurrency ?? 4,
          input.activeSlots ?? 0,
          JSON.stringify(input.harnesses ?? []),
          input.agentVersion ?? null,
          reportedStatus,
          reportedStatus === 'draining' ? 1 : 0,
          nowIso,
          nowIso,
          nowIso,
        );
      } else {
        const nextDraining = existing.draining === 1 || reportedStatus === 'draining' ? 1 : 0;
        db.query(
          `UPDATE machines
           SET hostname = ?,
               display_name = ?,
               os = ?,
               arch = ?,
               ip_address = ?,
               tags = ?,
               cpu_cores = ?,
               cpu_model = ?,
               cpu_percent = ?,
               memory_used_bytes = ?,
               memory_total_bytes = ?,
               load_avg_1m = ?,
               load_avg_5m = ?,
               load_avg_15m = ?,
               uptime_seconds = ?,
               max_concurrency = ?,
               active_slots = ?,
               harnesses = ?,
               agent_version = ?,
               reported_status = ?,
               draining = ?,
               last_heartbeat_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          input.hostname,
          input.displayName ?? existing.display_name,
          input.os,
          input.arch,
          input.ipAddress !== undefined ? input.ipAddress : existing.ip_address,
          input.tags !== undefined ? JSON.stringify(input.tags) : existing.tags,
          input.cpuCores,
          input.cpuModel !== undefined ? input.cpuModel : existing.cpu_model,
          input.cpuPercent,
          input.memoryUsedBytes,
          input.memoryTotalBytes,
          input.loadAvg[0],
          input.loadAvg[1],
          input.loadAvg[2],
          input.uptimeSeconds,
          input.maxConcurrency ?? existing.max_concurrency,
          input.activeSlots ?? existing.active_slots,
          input.harnesses !== undefined ? JSON.stringify(input.harnesses) : existing.harnesses,
          input.agentVersion !== undefined ? input.agentVersion : existing.agent_version,
          reportedStatus,
          nextDraining,
          nowIso,
          nowIso,
          input.machineId,
        );
      }

      if (input.storage !== undefined) {
        replaceStorageForMachineTx(input.machineId, input.storage, nowIso);
      }
      if (input.workloads !== undefined) {
        upsertWorkloadsForMachineTx(input.machineId, input.workloads, false, nowIso);
      }

      const activeWorkloadsCount =
        db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM workloads WHERE machine_id = ? AND status = 'running'",
          )
          .get(input.machineId)?.count ?? 0;

      const activeJobSlots =
        db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM forge_jobs WHERE assigned_machine_id = ? AND status IN ('leased', 'running')",
          )
          .get(input.machineId)?.count ?? 0;

      db.query(
        `INSERT INTO machine_metrics_history (
           machine_id, recorded_at, cpu_percent, memory_used_bytes, memory_total_bytes,
           load_avg_1m, active_workloads, active_slots
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.machineId,
        nowIso,
        input.cpuPercent,
        input.memoryUsedBytes,
        input.memoryTotalBytes,
        input.loadAvg[0],
        activeWorkloadsCount,
        Math.max(input.activeSlots ?? 0, activeJobSlots),
      );

      db.query('DELETE FROM machine_metrics_history WHERE machine_id = ? AND recorded_at < ?').run(
        input.machineId,
        cutoffIso,
      );

      db.query(
        `DELETE FROM machine_metrics_history
         WHERE machine_id = ?
           AND id NOT IN (
             SELECT id FROM machine_metrics_history
             WHERE machine_id = ?
             ORDER BY recorded_at DESC, id DESC
             LIMIT ?
           )`,
      ).run(input.machineId, input.machineId, MAX_HISTORY_SAMPLES);
    });

    const row = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(input.machineId);
    if (!row) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${input.machineId}" not found.`);
    }

    return {
      machine: buildMachineView(row, nowMs),
      serverTime: nowIso,
      recommendedIntervalSeconds: Math.max(5, Math.floor(config.heartbeatStaleSeconds / 3)),
    };
  };

  const listMachines = (filters: MachineListFilters = {}, nowMs: number = Date.now()): MachineListResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const restrictedMachineId = filters.machineId?.trim() || null;
    const rows = restrictedMachineId
      ? db
          .query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ? ORDER BY display_name ASC, id ASC')
          .all(restrictedMachineId)
      : db.query<MachineRow, []>('SELECT * FROM machines ORDER BY display_name ASC, id ASC').all();
    const allViews = rows.map((row) => buildMachineView(row, nowMs));

    let online = 0;
    let busy = 0;
    let idle = 0;
    let degraded = 0;
    let offline = 0;
    let totalCores = 0;
    let cpuSum = 0;
    let totalMemoryBytes = 0;
    let usedMemoryBytes = 0;

    for (const machine of allViews) {
      totalCores += machine.cpuCores;
      totalMemoryBytes += machine.memoryTotalBytes;
      usedMemoryBytes += machine.memoryUsedBytes;
      if (machine.isOnline) {
        online += 1;
        cpuSum += machine.cpuPercent;
      } else {
        offline += 1;
      }
      if (machine.effectiveStatus === 'busy') busy += 1;
      else if (machine.effectiveStatus === 'idle') idle += 1;
      else if (machine.effectiveStatus === 'degraded') degraded += 1;
    }

    const activeWorkloads = restrictedMachineId
      ? (db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM workloads WHERE status = 'running' AND machine_id = ?",
          )
          .get(restrictedMachineId)?.count ?? 0)
      : (db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM workloads WHERE status = 'running'").get()
          ?.count ?? 0);
    const runningJobs = restrictedMachineId
      ? (db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM forge_jobs WHERE status IN ('leased', 'running') AND assigned_machine_id = ?",
          )
          .get(restrictedMachineId)?.count ?? 0)
      : (db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM forge_jobs WHERE status IN ('leased', 'running')",
          )
          .get()?.count ?? 0);
    const queuedJobs = restrictedMachineId
      ? (db
          .query<{ count: number }, [string, string]>(
            "SELECT COUNT(*) AS count FROM forge_jobs WHERE status = 'queued' AND (assigned_machine_id = ? OR target_machine_id = ?)",
          )
          .get(restrictedMachineId, restrictedMachineId)?.count ?? 0)
      : (db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM forge_jobs WHERE status = 'queued'").get()
          ?.count ?? 0);
    const allStorageRows = restrictedMachineId
      ? db
          .query<{ utilization_percent: number }, [string]>(
            'SELECT utilization_percent FROM storage_volumes WHERE machine_id = ?',
          )
          .all(restrictedMachineId)
      : db.query<{ utilization_percent: number }, []>('SELECT utilization_percent FROM storage_volumes').all();
    let storageWarnings = 0;
    let storageCriticals = 0;
    for (const vol of allStorageRows) {
      const health = classifyStorageHealth(vol.utilization_percent, storageThresholds);
      if (health === 'warning') storageWarnings += 1;
      else if (health === 'critical') storageCriticals += 1;
    }

    const statusFilter = filters.status?.trim().toLowerCase();
    const tagFilter = filters.tag?.trim().toLowerCase();
    const osFilter = filters.os?.trim().toLowerCase();
    const qFilter = filters.q?.trim().toLowerCase();

    const filtered = allViews.filter((machine) => {
      if (statusFilter && statusFilter !== 'all') {
        if (statusFilter === 'online') {
          if (!machine.isOnline) return false;
        } else if (statusFilter === 'draining') {
          if (!machine.draining) return false;
        } else if (machine.effectiveStatus !== statusFilter) {
          return false;
        }
      }
      if (tagFilter && !machine.tags.some((t) => t.toLowerCase() === tagFilter)) {
        return false;
      }
      if (osFilter && machine.os.toLowerCase() !== osFilter) {
        return false;
      }
      if (qFilter) {
        const haystacks = [
          machine.id,
          machine.hostname,
          machine.displayName,
          machine.ipAddress ?? '',
          machine.os,
          machine.arch,
          ...machine.tags,
          ...machine.harnesses,
        ];
        if (!haystacks.some((h) => h.toLowerCase().includes(qFilter))) return false;
      }
      return true;
    });

    return {
      machines: filtered,
      summary: {
        total: allViews.length,
        online,
        busy,
        idle,
        degraded,
        offline,
        totalCores,
        avgCpuPercent: online > 0 ? Math.round((cpuSum / online) * 10) / 10 : 0,
        totalMemoryBytes,
        usedMemoryBytes,
        activeWorkloads,
        runningJobs,
        queuedJobs,
        storageWarnings,
        storageCriticals,
      },
    };
  };

  const getMachineDetail = (
    id: string,
    window: MachineHistoryWindow = '1h',
    nowMs: number = Date.now(),
  ): MachineDetailResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const row = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(id);
    if (!row) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${id}" not found.`);
    }

    const windowMs = window === '24h' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
    const sinceIso = new Date(nowMs - windowMs).toISOString();

    const historyRows = db
      .query<MetricsHistoryRow, [string, string]>(
        `SELECT * FROM machine_metrics_history
         WHERE machine_id = ?
           AND recorded_at >= ?
         ORDER BY recorded_at ASC, id ASC`,
      )
      .all(id, sinceIso);

    const volumeRows = db
      .query<StorageVolumeRow, [string]>('SELECT * FROM storage_volumes WHERE machine_id = ? ORDER BY mount_point ASC')
      .all(id);

    const workloadRows = db
      .query<WorkloadRow, [string]>(
        `SELECT * FROM workloads
         WHERE machine_id = ?
         ORDER BY updated_at DESC
         LIMIT 100`,
      )
      .all(id);

    const jobRows = db
      .query<ForgeJobRow, [string, string]>(
        `SELECT * FROM forge_jobs
         WHERE assigned_machine_id = ? OR target_machine_id = ?
         ORDER BY created_at DESC
         LIMIT 100`,
      )
      .all(id, id);

    const linkedDevice = buildLinkedDeviceSummary(resolveLinkedDeviceRow(row));

    return {
      machine: buildMachineView(row, nowMs),
      history: historyRows.map(toMetricsSample),
      volumes: volumeRows.map((v) => toStorageVolume(v, storageThresholds)),
      workloads: workloadRows.map((w) => toWorkload({ ...w, machine_display_name: row.display_name })),
      jobs: jobRows.map(toForgeJob),
      linkedDevice,
    };
  };

  const updateMachine = (id: string, patch: MachinePatchInput, nowMs: number = Date.now()): MachineView => {
    const nowIso = new Date(nowMs).toISOString();
    runImmediate(db, () => {
      const existing = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(id);
      if (!existing) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${id}" not found.`);
      }

      const nextDisplayName = patch.displayName ?? existing.display_name;
      const nextTags = patch.tags !== undefined ? JSON.stringify(patch.tags) : existing.tags;
      const nextMaxConcurrency = patch.maxConcurrency ?? existing.max_concurrency;
      const nextDraining = patch.draining !== undefined ? (patch.draining ? 1 : 0) : existing.draining;
      const nextReportedStatus: MachineReportedStatus =
        patch.draining === false && existing.reported_status === 'draining' ? 'online' : existing.reported_status;

      db.query(
        `UPDATE machines
         SET display_name = ?,
             tags = ?,
             max_concurrency = ?,
             draining = ?,
             reported_status = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextDisplayName, nextTags, nextMaxConcurrency, nextDraining, nextReportedStatus, nowIso, id);
    });

    const updated = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(id);
    if (!updated) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${id}" not found.`);
    }
    return buildMachineView(updated, nowMs);
  };

  const deleteMachine = (
    id: string,
    options: { readonly force?: boolean | undefined; readonly nowMs?: number | undefined } = {},
  ): { readonly deleted: true } => {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const force = options.force === true;

    runImmediate(db, () => {
      const existing = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(id);
      if (!existing) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${id}" not found.`);
      }

      const computed = computeMachineStatus(
        {
          lastHeartbeatAt: existing.last_heartbeat_at,
          reportedStatus: existing.reported_status,
          draining: existing.draining === 1,
          cpuPercent: existing.cpu_percent,
          memoryUsedBytes: existing.memory_used_bytes,
          memoryTotalBytes: existing.memory_total_bytes,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        config,
        nowMs,
      );

      if (computed.isOnline && !force) {
        throw new ForgeStoreError(
          'MACHINE_ONLINE',
          409,
          `Machine "${id}" is currently online. Pass ?force=true to force deletion.`,
        );
      }

      reclaimExpiredLeasesTx(nowIso);

      const activeJobs = db
        .query<{ id: string }, [string]>(
          `SELECT id FROM forge_jobs
           WHERE assigned_machine_id = ?
             AND status IN ('leased', 'running')`,
        )
        .all(id);

      for (const job of activeJobs) {
        db.query(
          `UPDATE forge_jobs
           SET status = 'queued',
               assigned_machine_id = NULL,
               assigned_worker_id = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               progress_percent = NULL,
               progress_message = NULL,
               scheduled_for = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, job.id);
        insertJobEventTx(
          job.id,
          'requeued',
          'system',
          id,
          `Machine "${id}" was deleted; active job requeued.`,
          { deletedMachineId: id },
          nowIso,
        );
      }

      db.query('DELETE FROM machines WHERE id = ?').run(id);
    });

    return { deleted: true };
  };

  // --- Storage ---

  const replaceMachineStorage = (
    machineId: string,
    volumes: readonly StorageVolumeInput[],
    nowMs: number = Date.now(),
  ): { readonly updatedCount: number; readonly alerts: readonly StorageAlert[] } => {
    const nowIso = new Date(nowMs).toISOString();

    return runImmediate(db, () => {
      const machine = db
        .query<{ id: string; display_name: string }, [string]>('SELECT id, display_name FROM machines WHERE id = ?')
        .get(machineId);
      if (!machine) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${machineId}" not found.`);
      }

      const saved = replaceStorageForMachineTx(machineId, volumes, nowIso);
      const alerts: StorageAlert[] = saved
        .filter((v): v is StorageVolume & { readonly health: 'warning' | 'critical' } => v.health !== 'healthy')
        .map((v) => ({
          machineId,
          machineDisplayName: machine.display_name,
          mountPoint: v.mountPoint,
          utilizationPercent: v.utilizationPercent,
          health: v.health,
          usedBytes: v.usedBytes,
          totalBytes: v.totalBytes,
          availableBytes: v.availableBytes,
          updatedAt: v.updatedAt,
        }));

      return {
        updatedCount: saved.length,
        alerts,
      };
    });
  };

  const listStorage = (filters: StorageListFilters = {}, nowMs: number = Date.now()): StorageListResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const machineRows = db.query<MachineRow, []>('SELECT * FROM machines ORDER BY display_name ASC, id ASC').all();
    const volumeRows = db
      .query<StorageVolumeRow, []>('SELECT * FROM storage_volumes ORDER BY machine_id ASC, mount_point ASC')
      .all();

    const runningWorkloadRows = db
      .query<{ machine_id: string; count: number }, []>(
        `SELECT machine_id, COUNT(*) AS count
         FROM workloads
         WHERE status = 'running'
         GROUP BY machine_id`,
      )
      .all();
    const runningWorkloadsByMachine = new Map(runningWorkloadRows.map((r) => [r.machine_id, r.count]));

    const runningJobRows = db
      .query<{ machine_id: string; count: number }, []>(
        `SELECT assigned_machine_id AS machine_id, COUNT(*) AS count
         FROM forge_jobs
         WHERE assigned_machine_id IS NOT NULL
           AND status IN ('leased', 'running')
         GROUP BY assigned_machine_id`,
      )
      .all();
    const runningJobsByMachine = new Map(runningJobRows.map((r) => [r.machine_id, r.count]));

    const volumesByMachine = new Map<string, StorageVolume[]>();
    for (const row of volumeRows) {
      const vol = toStorageVolume(row, storageThresholds);
      const list = volumesByMachine.get(vol.machineId) ?? [];
      list.push(vol);
      volumesByMachine.set(vol.machineId, list);
    }

    const machineFilter = filters.machine?.trim();
    const healthFilter = filters.health ?? 'all';
    const qFilter = filters.q?.trim().toLowerCase();

    const machines: StorageMachineSummary[] = [];
    const alerts: StorageAlert[] = [];
    let totalBytes = 0;
    let usedBytes = 0;
    let availableBytes = 0;
    let volumeCount = 0;
    let warningCount = 0;
    let criticalCount = 0;

    for (const mRow of machineRows) {
      if (machineFilter && mRow.id !== machineFilter) continue;

      const allMachineVolumes = volumesByMachine.get(mRow.id) ?? [];
      const hasCriticalDisk = allMachineVolumes.some((v) => v.health === 'critical');
      const computed = computeMachineStatus(
        {
          lastHeartbeatAt: mRow.last_heartbeat_at,
          reportedStatus: mRow.reported_status,
          draining: mRow.draining === 1,
          cpuPercent: mRow.cpu_percent,
          memoryUsedBytes: mRow.memory_used_bytes,
          memoryTotalBytes: mRow.memory_total_bytes,
          activeWorkloadsCount: runningWorkloadsByMachine.get(mRow.id) ?? 0,
          runningJobsCount: runningJobsByMachine.get(mRow.id) ?? 0,
          hasCriticalDisk,
        },
        config,
        nowMs,
      );

      const matchingVolumes = allMachineVolumes.filter((v) => {
        if (healthFilter === 'warning' && v.health !== 'warning') return false;
        if (healthFilter === 'critical' && v.health !== 'critical') return false;
        if (qFilter) {
          const haystacks = [
            mRow.id,
            mRow.display_name,
            mRow.hostname,
            v.mountPoint,
            v.deviceName,
            v.filesystem,
            v.label ?? '',
          ];
          if (!haystacks.some((h) => h.toLowerCase().includes(qFilter))) return false;
        }
        return true;
      });

      if (
        matchingVolumes.length === 0 &&
        (healthFilter !== 'all' || Boolean(qFilter) || allMachineVolumes.length === 0)
      ) {
        continue;
      }

      let mTotal = 0;
      let mUsed = 0;
      let mAvail = 0;
      for (const vol of matchingVolumes) {
        mTotal += vol.totalBytes;
        mUsed += vol.usedBytes;
        mAvail += vol.availableBytes;
        volumeCount += 1;
        if (vol.health === 'warning') warningCount += 1;
        if (vol.health === 'critical') criticalCount += 1;
        if (vol.health === 'warning' || vol.health === 'critical') {
          alerts.push({
            machineId: mRow.id,
            machineDisplayName: mRow.display_name,
            mountPoint: vol.mountPoint,
            utilizationPercent: vol.utilizationPercent,
            health: vol.health,
            usedBytes: vol.usedBytes,
            totalBytes: vol.totalBytes,
            availableBytes: vol.availableBytes,
            updatedAt: vol.updatedAt,
          });
        }
      }

      totalBytes += mTotal;
      usedBytes += mUsed;
      availableBytes += mAvail;

      machines.push({
        machineId: mRow.id,
        displayName: mRow.display_name,
        effectiveStatus: computed.effectiveStatus,
        totalBytes: mTotal,
        usedBytes: mUsed,
        availableBytes: mAvail,
        utilizationPercent: computeStorageUtilization(mUsed, mTotal),
        volumes: matchingVolumes,
      });
    }

    alerts.sort((a, b) => {
      if (a.health !== b.health) return a.health === 'critical' ? -1 : 1;
      return b.utilizationPercent - a.utilizationPercent;
    });

    return {
      summary: {
        totalBytes,
        usedBytes,
        availableBytes,
        utilizationPercent: computeStorageUtilization(usedBytes, totalBytes),
        volumeCount,
        warningCount,
        criticalCount,
      },
      machines,
      alerts,
    };
  };

  // --- Workloads ---

  const ingestAgentWorkloads = (
    machineId: string,
    workloads: readonly WorkloadInput[],
    replaceActive = false,
    nowMs: number = Date.now(),
  ): { readonly updatedCount: number; readonly workloads: readonly Workload[] } => {
    const nowIso = new Date(nowMs).toISOString();
    return runImmediate(db, () => {
      const machine = db.query<{ id: string }, [string]>('SELECT id FROM machines WHERE id = ?').get(machineId);
      if (!machine) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${machineId}" not found.`);
      }
      const saved = upsertWorkloadsForMachineTx(machineId, workloads, replaceActive, nowIso);
      return {
        updatedCount: saved.length,
        workloads: saved,
      };
    });
  };

  const createWorkload = (input: WorkloadCreateInput, nowMs: number = Date.now()): Workload => {
    const nowIso = new Date(nowMs).toISOString();
    return runImmediate(db, () => {
      const machine = db
        .query<{ id: string; display_name: string }, [string]>('SELECT id, display_name FROM machines WHERE id = ?')
        .get(input.machineId);
      if (!machine) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${input.machineId}" not found.`);
      }

      const id = input.id ?? randomUUID();
      const status: WorkloadStatus = input.status ?? 'running';
      const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';
      const startedAt = input.startedAt ?? nowIso;
      const completedAt = input.completedAt !== undefined ? input.completedAt : isTerminal ? nowIso : null;
      const logTail = input.logTail !== undefined ? capLogTail(input.logTail, MAX_LOG_TAIL_BYTES) : '';

      const existing = db.query<{ id: string }, [string]>('SELECT id FROM workloads WHERE id = ?').get(id);
      if (existing) {
        throw new ForgeStoreError('CONFLICT', 409, `Workload "${id}" already exists.`);
      }
      if (id.startsWith('job-')) {
        throw new ForgeStoreError(
          'INVALID_INPUT',
          400,
          'Workload IDs starting with "job-" are reserved for Forge-managed jobs.',
        );
      }

      db.query(
        `INSERT INTO workloads (
           id, machine_id, job_id, title, description, kind, harness, status,
           progress_percent, progress_message, pid, command, project,
           trace_url, t3_thread_id, t3_thread_url, metadata_json, log_tail,
           started_at, updated_at, completed_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.machineId,
        input.title,
        input.description ?? '',
        input.kind ?? 'agent',
        input.harness ?? null,
        status,
        input.progressPercent ?? null,
        input.progressMessage ?? null,
        input.pid ?? null,
        input.command ?? null,
        input.project ?? null,
        input.traceUrl ?? null,
        input.t3ThreadId ?? null,
        input.t3ThreadUrl ?? null,
        JSON.stringify(input.metadata ?? {}),
        logTail,
        startedAt,
        nowIso,
        completedAt,
      );

      const created = db.query<WorkloadRow, [string]>('SELECT * FROM workloads WHERE id = ?').get(id);
      if (!created) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Workload "${id}" not found.`);
      }
      return toWorkload({ ...created, machine_display_name: machine.display_name });
    });
  };

  const listWorkloads = (filters: WorkloadListFilters = {}, nowMs: number = Date.now()): WorkloadListResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const page = filters.page ?? 1;
    const limit = filters.limit ?? 50;
    const offset = (page - 1) * limit;

    const restrictedMachineId = filters.restrictMachineId?.trim() || null;
    const effectiveMachine = restrictedMachineId ?? filters.machine?.trim() ?? undefined;

    const conditions: string[] = [];
    const params: string[] = [];

    if (effectiveMachine) {
      conditions.push('w.machine_id = ?');
      params.push(effectiveMachine);
    }
    if (filters.status) {
      conditions.push('w.status = ?');
      params.push(filters.status);
    }
    if (filters.harness) {
      conditions.push('LOWER(w.harness) = LOWER(?)');
      params.push(filters.harness.trim());
    }
    if (filters.q && filters.q.trim()) {
      const pattern = `%${escapeLikePattern(filters.q.trim().toLowerCase())}%`;
      conditions.push(
        `(LOWER(w.title) LIKE ? ESCAPE '\\' OR LOWER(w.description) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(w.project, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(w.command, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(w.harness, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    let orderBy: string;
    switch (filters.sort ?? 'updated_desc') {
      case 'started_desc':
        orderBy = 'w.started_at DESC, w.id ASC';
        break;
      case 'started_asc':
        orderBy = 'w.started_at ASC, w.id ASC';
        break;
      case 'status_asc':
        orderBy = 'w.status ASC, w.updated_at DESC';
        break;
      case 'title_asc':
        orderBy = 'LOWER(w.title) ASC, w.updated_at DESC';
        break;
      case 'updated_desc':
      default:
        orderBy = 'w.updated_at DESC, w.id ASC';
        break;
    }

    const total =
      db.query<{ count: number }, string[]>(`SELECT COUNT(*) AS count FROM workloads w ${where}`).get(...params)
        ?.count ?? 0;

    const rows = db
      .query<WorkloadRow, [...string[], number, number]>(
        `SELECT w.*, m.display_name AS machine_display_name
         FROM workloads w
         LEFT JOIN machines m ON m.id = w.machine_id
         ${where}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    const machineFacets = restrictedMachineId
      ? db
          .query<{ id: string; displayName: string; count: number }, [string]>(
            `SELECT w.machine_id AS id, COALESCE(m.display_name, w.machine_id) AS displayName, COUNT(*) AS count
             FROM workloads w
             LEFT JOIN machines m ON m.id = w.machine_id
             WHERE w.machine_id = ?
             GROUP BY w.machine_id
             ORDER BY count DESC, displayName ASC`,
          )
          .all(restrictedMachineId)
      : db
          .query<{ id: string; displayName: string; count: number }, []>(
            `SELECT w.machine_id AS id, COALESCE(m.display_name, w.machine_id) AS displayName, COUNT(*) AS count
             FROM workloads w
             LEFT JOIN machines m ON m.id = w.machine_id
             GROUP BY w.machine_id
             ORDER BY count DESC, displayName ASC`,
          )
          .all();

    const harnessFacets = restrictedMachineId
      ? db
          .query<{ name: string; count: number }, [string]>(
            `SELECT harness AS name, COUNT(*) AS count
             FROM workloads
             WHERE machine_id = ? AND harness IS NOT NULL AND harness != ''
             GROUP BY harness
             ORDER BY count DESC, name ASC`,
          )
          .all(restrictedMachineId)
      : db
          .query<{ name: string; count: number }, []>(
            `SELECT harness AS name, COUNT(*) AS count
             FROM workloads
             WHERE harness IS NOT NULL AND harness != ''
             GROUP BY harness
             ORDER BY count DESC, name ASC`,
          )
          .all();

    const statusFacets = restrictedMachineId
      ? db
          .query<{ status: WorkloadStatus; count: number }, [string]>(
            `SELECT status, COUNT(*) AS count
             FROM workloads
             WHERE machine_id = ?
             GROUP BY status
             ORDER BY count DESC, status ASC`,
          )
          .all(restrictedMachineId)
      : db
          .query<{ status: WorkloadStatus; count: number }, []>(
            `SELECT status, COUNT(*) AS count
             FROM workloads
             GROUP BY status
             ORDER BY count DESC, status ASC`,
          )
          .all();

    return {
      workloads: rows.map(toWorkload),
      total,
      page,
      limit,
      facets: {
        machines: machineFacets,
        harnesses: harnessFacets,
        statuses: statusFacets,
      },
    };
  };

  const getWorkload = (id: string, nowMs: number = Date.now()): Workload => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const row = db
      .query<WorkloadRow, [string]>(
        `SELECT w.*, m.display_name AS machine_display_name
         FROM workloads w
         LEFT JOIN machines m ON m.id = w.machine_id
         WHERE w.id = ?`,
      )
      .get(id);
    if (!row) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Workload "${id}" not found.`);
    }
    return toWorkload(row);
  };

  const updateWorkload = (
    id: string,
    patch: WorkloadPatchInput,
    nowMs: number = Date.now(),
    options?: WorkloadMutationOptions,
  ): Workload => {
    const nowIso = new Date(nowMs).toISOString();
    return runImmediate(db, () => {
      const existing = db.query<WorkloadRow, [string]>('SELECT * FROM workloads WHERE id = ?').get(id);
      if (!existing) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Workload "${id}" not found.`);
      }
      if (
        options?.allowedMachineId !== undefined &&
        options.allowedMachineId !== null &&
        existing.machine_id !== options.allowedMachineId
      ) {
        throw new ForgeStoreError('FORBIDDEN', 403, `API key is restricted to machine "${options.allowedMachineId}".`);
      }
      if (options?.rejectMirroredJob && existing.job_id !== null) {
        throw new ForgeStoreError('CONFLICT', 409, 'Cannot modify Forge-managed job workload.');
      }

      const nextStatus = patch.status ?? existing.status;
      const isTerminal = nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled';
      const nextCompletedAt =
        patch.completedAt !== undefined
          ? patch.completedAt
          : isTerminal
            ? (existing.completed_at ?? nowIso)
            : patch.status !== undefined
              ? null
              : existing.completed_at;

      const nextLogTail =
        patch.logTail !== undefined ? capLogTail(patch.logTail, MAX_LOG_TAIL_BYTES) : existing.log_tail;

      db.query(
        `UPDATE workloads
         SET title = ?,
             description = ?,
             kind = ?,
             harness = ?,
             status = ?,
             progress_percent = ?,
             progress_message = ?,
             pid = ?,
             command = ?,
             project = ?,
             trace_url = ?,
             t3_thread_id = ?,
             t3_thread_url = ?,
             metadata_json = ?,
             log_tail = ?,
             updated_at = ?,
             completed_at = ?
         WHERE id = ?`,
      ).run(
        patch.title ?? existing.title,
        patch.description ?? existing.description,
        patch.kind ?? existing.kind,
        patch.harness !== undefined ? patch.harness : existing.harness,
        nextStatus,
        patch.progressPercent !== undefined ? patch.progressPercent : existing.progress_percent,
        patch.progressMessage !== undefined ? patch.progressMessage : existing.progress_message,
        patch.pid !== undefined ? patch.pid : existing.pid,
        patch.command !== undefined ? patch.command : existing.command,
        patch.project !== undefined ? patch.project : existing.project,
        patch.traceUrl !== undefined ? patch.traceUrl : existing.trace_url,
        patch.t3ThreadId !== undefined ? patch.t3ThreadId : existing.t3_thread_id,
        patch.t3ThreadUrl !== undefined ? patch.t3ThreadUrl : existing.t3_thread_url,
        patch.metadata !== undefined ? JSON.stringify(patch.metadata) : existing.metadata_json,
        nextLogTail,
        nowIso,
        nextCompletedAt,
        id,
      );

      const updated = db
        .query<WorkloadRow, [string]>(
          `SELECT w.*, m.display_name AS machine_display_name
           FROM workloads w
           LEFT JOIN machines m ON m.id = w.machine_id
           WHERE w.id = ?`,
        )
        .get(id);
      if (!updated) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Workload "${id}" not found.`);
      }
      return toWorkload(updated);
    });
  };

  // --- Distributed Job Queue ---

  const enqueueJob = (
    input: ForgeJobCreateInput,
    createdBy: string | null = null,
    nowMs: number = Date.now(),
  ): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();
    const payloadJson = serializeAndValidateJsonBytes(input.payload ?? {}, MAX_JOB_PAYLOAD_BYTES, 'payload');

    return runImmediate(db, () => {
      if (input.targetMachineId) {
        const machine = db
          .query<{ id: string }, [string]>('SELECT id FROM machines WHERE id = ?')
          .get(input.targetMachineId);
        if (!machine) {
          throw new ForgeStoreError('NOT_FOUND', 404, `Target machine "${input.targetMachineId}" not found.`);
        }
      }

      const id = randomUUID();
      const priority = input.priority ?? 50;
      const maxRetries = input.maxRetries ?? 3;
      const requiredTags = input.requiredTags ?? [];

      db.query(
        `INSERT INTO forge_jobs (
           id, title, type, status, priority, required_tags, required_harness,
           target_machine_id, payload_json, result_json, error_message,
           progress_percent, progress_message, attempts, max_retries, scheduled_for,
           assigned_machine_id, assigned_worker_id, lease_token, lease_expires_at,
           created_by, created_at, updated_at, started_at, completed_at
         ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL)`,
      ).run(
        id,
        input.title,
        input.type,
        priority,
        JSON.stringify(requiredTags),
        input.requiredHarness ?? null,
        input.targetMachineId ?? null,
        payloadJson,
        maxRetries,
        input.scheduledFor ?? null,
        createdBy,
        nowIso,
        nowIso,
      );

      insertJobEventTx(
        id,
        'enqueued',
        createdBy,
        input.targetMachineId ?? null,
        `Job "${input.title}" enqueued with priority ${priority}.`,
        { type: input.type, priority, maxRetries },
        nowIso,
      );

      const created = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id);
      if (!created) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Job "${id}" not found.`);
      }
      return toForgeJob(created);
    });
  };

  const listJobs = (filters: JobListFilters = {}, nowMs: number = Date.now()): ForgeJobListResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const page = filters.page ?? 1;
    const limit = filters.limit ?? 50;
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filters.status) {
      conditions.push('status = ?');
      params.push(filters.status);
    }
    if (filters.priority && filters.priority.trim() && filters.priority !== 'all') {
      const p = filters.priority.trim().toLowerCase();
      if (p === 'critical') {
        conditions.push('priority >= 80');
      } else if (p === 'high') {
        conditions.push('priority >= 60 AND priority < 80');
      } else if (p === 'normal') {
        conditions.push('priority >= 30 AND priority < 60');
      } else if (p === 'low') {
        conditions.push('priority < 30');
      } else {
        const numeric = /^\d+$/.test(p) ? Number.parseInt(p, 10) : NaN;
        if (!Number.isInteger(numeric) || numeric < 0 || numeric > 100) {
          throw new ForgeStoreError(
            'INVALID_INPUT',
            400,
            'priority filter must be critical, high, normal, low, or an integer 0..100.',
          );
        }
        conditions.push('priority = ?');
        params.push(numeric);
      }
    }
    if (filters.machine) {
      conditions.push('(assigned_machine_id = ? OR target_machine_id = ?)');
      params.push(filters.machine.trim(), filters.machine.trim());
    }
    if (filters.type) {
      conditions.push('type = ?');
      params.push(filters.type.trim());
    }
    if (filters.q && filters.q.trim()) {
      const pattern = `%${escapeLikePattern(filters.q.trim().toLowerCase())}%`;
      conditions.push(
        `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(type) LIKE ? ESCAPE '\\' OR LOWER(id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(progress_message, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(error_message, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const total =
      db
        .query<{ count: number }, (string | number)[]>(`SELECT COUNT(*) AS count FROM forge_jobs ${where}`)
        .get(...params)?.count ?? 0;

    const rows = db
      .query<ForgeJobRow, (string | number)[]>(
        `SELECT * FROM forge_jobs
         ${where}
         ORDER BY
           CASE status
             WHEN 'running' THEN 0
             WHEN 'leased' THEN 1
             WHEN 'queued' THEN 2
             ELSE 3
           END ASC,
           priority DESC,
           created_at DESC,
           id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    return {
      jobs: rows.map(toForgeJob),
      total,
      page,
      limit,
    };
  };

  const getJobDetail = (id: string, nowMs: number = Date.now()): ForgeJobDetailResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const row = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id);
    if (!row) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Job "${id}" not found.`);
    }

    const events = db
      .query<ForgeJobEventRow, [string]>('SELECT * FROM forge_job_events WHERE job_id = ? ORDER BY id ASC')
      .all(id);

    return {
      job: toForgeJob(row),
      events: events.map(toForgeJobEvent),
    };
  };

  const claimJob = (input: ForgeJobClaimInput, nowMs: number = Date.now()): ClaimedForgeJob | null => {
    const nowIso = new Date(nowMs).toISOString();
    const leaseSeconds = input.leaseSeconds ?? config.jobLeaseSeconds;
    const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();

    return runImmediate(db, () => {
      reclaimExpiredLeasesTx(nowIso);

      const machine = db.query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ?').get(input.machineId);
      if (!machine) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Machine "${input.machineId}" not found.`);
      }
      if (machine.draining === 1 || machine.reported_status === 'draining') {
        throw new ForgeStoreError(
          'MACHINE_DRAINING',
          409,
          `Machine "${input.machineId}" is draining and cannot claim new jobs.`,
        );
      }

      const activeSlots =
        db
          .query<{ count: number }, [string]>(
            `SELECT COUNT(*) AS count FROM forge_jobs
             WHERE assigned_machine_id = ?
               AND status IN ('leased', 'running')`,
          )
          .get(input.machineId)?.count ?? 0;

      if (activeSlots >= machine.max_concurrency) {
        return null;
      }

      const effectiveTags = new Set<string>([
        ...parseJsonStringArray(machine.tags).map((t) => t.toLowerCase()),
        ...(input.tags ?? []).map((t) => t.toLowerCase()),
      ]);
      const effectiveHarnesses = new Set<string>([
        ...parseJsonStringArray(machine.harnesses).map((h) => h.toLowerCase()),
        ...(input.harnesses ?? []).map((h) => h.toLowerCase()),
      ]);

      const candidates = db
        .query<ForgeJobRow, [string, string]>(
          `SELECT * FROM forge_jobs
           WHERE status = 'queued'
             AND (scheduled_for IS NULL OR scheduled_for <= ?)
             AND (target_machine_id IS NULL OR target_machine_id = ?)
           ORDER BY priority DESC, created_at ASC, rowid ASC`,
        )
        .all(nowIso, input.machineId);

      let selected: ForgeJobRow | null = null;
      for (const candidate of candidates) {
        if (candidate.required_harness !== null && !effectiveHarnesses.has(candidate.required_harness.toLowerCase())) {
          continue;
        }
        const reqTags = parseJsonStringArray(candidate.required_tags);
        if (!reqTags.every((tag) => effectiveTags.has(tag.toLowerCase()))) {
          continue;
        }
        selected = candidate;
        break;
      }

      if (!selected) return null;

      const leaseToken = randomBytes(24).toString('base64url');
      const updateResult = db
        .query(
          `UPDATE forge_jobs
           SET status = 'leased',
               attempts = attempts + 1,
               assigned_machine_id = ?,
               assigned_worker_id = ?,
               lease_token = ?,
               lease_expires_at = ?,
               progress_percent = 0,
               progress_message = NULL,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(input.machineId, input.workerId, leaseToken, leaseExpiresAt, nowIso, nowIso, selected.id);

      if (updateResult.changes !== 1) return null;

      const claimedRow = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(selected.id);
      if (!claimedRow) return null;

      upsertMirroredJobWorkloadTx(claimedRow, {
        machineId: input.machineId,
        status: 'running',
        progressPercent: 0,
        progressMessage: `Claimed by ${input.workerId}`,
        completedAt: null,
        nowIso,
      });

      insertJobEventTx(
        claimedRow.id,
        'claimed',
        `worker:${input.workerId}`,
        input.machineId,
        `Claimed by worker "${input.workerId}" on machine "${input.machineId}".`,
        { attempt: claimedRow.attempts, leaseExpiresAt },
        nowIso,
      );

      return {
        ...toForgeJob(claimedRow),
        leaseToken,
      };
    });
  };

  const verifyActiveLeaseTx = (
    jobId: string,
    leaseToken: string,
    nowIso: string,
    allowedMachineId?: string | null,
  ): ForgeJobRow => {
    const row = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(jobId);
    if (!row) {
      throw new ForgeStoreError('NOT_FOUND', 404, `Job "${jobId}" not found.`);
    }
    if (
      allowedMachineId !== undefined &&
      allowedMachineId !== null &&
      row.assigned_machine_id !== null &&
      row.assigned_machine_id !== allowedMachineId
    ) {
      throw new ForgeStoreError('FORBIDDEN', 403, `API key is restricted to machine "${allowedMachineId}".`);
    }
    const isLeaseActiveState = row.status === 'leased' || row.status === 'running';
    const tokenMatches = row.lease_token !== null && constantTimeEqual(row.lease_token, leaseToken);
    const notExpired = row.lease_expires_at !== null && row.lease_expires_at > nowIso;

    if (!isLeaseActiveState || !tokenMatches || !notExpired) {
      throw new ForgeStoreError(
        'STALE_LEASE',
        409,
        'Job lease is invalid, expired, or no longer owned by this worker.',
      );
    }
    return row;
  };

  const heartbeatJob = (
    id: string,
    input: ForgeJobHeartbeatInput,
    nowMs: number = Date.now(),
    options?: JobLeaseAuthOptions,
  ): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();
    const leaseSeconds = input.leaseSeconds ?? config.jobLeaseSeconds;
    const nextLeaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();

    return runImmediate(db, () => {
      const existing = verifyActiveLeaseTx(id, input.leaseToken, nowIso, options?.allowedMachineId);
      const nextProgressPercent =
        input.progressPercent !== undefined ? input.progressPercent : existing.progress_percent;
      const nextProgressMessage =
        input.progressMessage !== undefined ? input.progressMessage : existing.progress_message;

      db.query(
        `UPDATE forge_jobs
         SET status = 'running',
             lease_expires_at = ?,
             progress_percent = ?,
             progress_message = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextLeaseExpiresAt, nextProgressPercent, nextProgressMessage, nowIso, id);

      const updated = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id)!;

      if (updated.assigned_machine_id) {
        upsertMirroredJobWorkloadTx(updated, {
          machineId: updated.assigned_machine_id,
          status: 'running',
          progressPercent: nextProgressPercent,
          progressMessage: nextProgressMessage,
          completedAt: null,
          nowIso,
        });
      }

      const hasProgress = input.progressPercent !== undefined || input.progressMessage !== undefined;
      insertJobEventTx(
        id,
        hasProgress ? 'progress' : 'heartbeat',
        updated.assigned_worker_id ? `worker:${updated.assigned_worker_id}` : null,
        updated.assigned_machine_id,
        nextProgressMessage ?? 'Worker lease renewed.',
        {
          leaseExpiresAt: nextLeaseExpiresAt,
          ...(nextProgressPercent !== null ? { progressPercent: nextProgressPercent } : {}),
        },
        nowIso,
      );

      return toForgeJob(updated);
    });
  };

  const completeJob = (
    id: string,
    input: ForgeJobCompleteInput,
    nowMs: number = Date.now(),
    options?: JobLeaseAuthOptions,
  ): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();
    const resultJson =
      input.result !== undefined ? serializeAndValidateJsonBytes(input.result, MAX_JOB_RESULT_BYTES, 'result') : null;

    return runImmediate(db, () => {
      const existing = verifyActiveLeaseTx(id, input.leaseToken, nowIso, options?.allowedMachineId);

      db.query(
        `UPDATE forge_jobs
         SET status = 'completed',
             result_json = ?,
             progress_percent = 100,
             lease_token = NULL,
             lease_expires_at = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(resultJson, nowIso, nowIso, id);

      const updated = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id)!;

      if (existing.assigned_machine_id) {
        upsertMirroredJobWorkloadTx(updated, {
          machineId: existing.assigned_machine_id,
          status: 'completed',
          progressPercent: 100,
          progressMessage: 'Completed',
          completedAt: nowIso,
          nowIso,
        });
      }

      insertJobEventTx(
        id,
        'completed',
        existing.assigned_worker_id ? `worker:${existing.assigned_worker_id}` : null,
        existing.assigned_machine_id,
        'Job completed successfully.',
        {},
        nowIso,
      );

      return toForgeJob(updated);
    });
  };

  const failJob = (
    id: string,
    input: ForgeJobFailInput,
    nowMs: number = Date.now(),
    options?: JobLeaseAuthOptions,
  ): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();

    return runImmediate(db, () => {
      const existing = verifyActiveLeaseTx(id, input.leaseToken, nowIso, options?.allowedMachineId);
      const actor = existing.assigned_worker_id ? `worker:${existing.assigned_worker_id}` : null;
      const machineId = existing.assigned_machine_id;

      if (input.retryable === false) {
        db.query(
          `UPDATE forge_jobs
           SET status = 'failed',
               error_message = ?,
               lease_token = NULL,
               lease_expires_at = NULL,
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(input.errorMessage, nowIso, nowIso, id);

        insertJobEventTx(id, 'failed', actor, machineId, input.errorMessage, { retryable: false }, nowIso);
        updateExistingMirroredJobWorkloadTx(id, {
          status: 'failed',
          progressMessage: input.errorMessage,
          completedAt: nowIso,
          nowIso,
        });
      } else if (existing.attempts < existing.max_retries) {
        const backoffSeconds = Math.min(300, 5 * 2 ** Math.max(0, existing.attempts - 1));
        const scheduledFor = new Date(nowMs + backoffSeconds * 1000).toISOString();

        db.query(
          `UPDATE forge_jobs
           SET status = 'queued',
               error_message = ?,
               progress_percent = NULL,
               progress_message = NULL,
               scheduled_for = ?,
               assigned_machine_id = NULL,
               assigned_worker_id = NULL,
               lease_token = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(input.errorMessage, scheduledFor, nowIso, id);

        insertJobEventTx(
          id,
          'failed',
          actor,
          machineId,
          input.errorMessage,
          { retryable: true, attempt: existing.attempts, maxRetries: existing.max_retries },
          nowIso,
        );
        insertJobEventTx(
          id,
          'requeued',
          'system',
          machineId,
          `Requeued with ${backoffSeconds}s exponential backoff.`,
          { backoffSeconds, scheduledFor, attempt: existing.attempts },
          nowIso,
        );
        updateExistingMirroredJobWorkloadTx(id, {
          status: 'queued',
          progressPercent: 0,
          progressMessage: `Retry scheduled in ${backoffSeconds}s: ${input.errorMessage}`,
          completedAt: null,
          nowIso,
        });
      } else {
        db.query(
          `UPDATE forge_jobs
           SET status = 'dead_letter',
               error_message = ?,
               lease_token = NULL,
               lease_expires_at = NULL,
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(input.errorMessage, nowIso, nowIso, id);

        insertJobEventTx(
          id,
          'failed',
          actor,
          machineId,
          input.errorMessage,
          { retryable: true, attempt: existing.attempts, maxRetries: existing.max_retries },
          nowIso,
        );
        insertJobEventTx(
          id,
          'dead_lettered',
          'system',
          machineId,
          'Max retries exhausted; moved to dead_letter.',
          { attempt: existing.attempts, maxRetries: existing.max_retries },
          nowIso,
        );
        updateExistingMirroredJobWorkloadTx(id, {
          status: 'failed',
          progressMessage: `Dead-lettered: ${input.errorMessage}`,
          completedAt: nowIso,
          nowIso,
        });
      }

      const updated = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id)!;
      return toForgeJob(updated);
    });
  };

  const cancelJob = (
    id: string,
    reason: string | null = null,
    actor: string | null = null,
    nowMs: number = Date.now(),
  ): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();

    return runImmediate(db, () => {
      reclaimExpiredLeasesTx(nowIso);
      const existing = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id);
      if (!existing) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Job "${id}" not found.`);
      }
      if (existing.status !== 'queued' && existing.status !== 'leased' && existing.status !== 'running') {
        throw new ForgeStoreError(
          'INVALID_STATE',
          409,
          `Job "${id}" is in terminal status "${existing.status}" and cannot be cancelled.`,
        );
      }

      db.query(
        `UPDATE forge_jobs
         SET status = 'cancelled',
             error_message = COALESCE(?, error_message),
             lease_token = NULL,
             lease_expires_at = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(reason, nowIso, nowIso, id);

      insertJobEventTx(
        id,
        'cancelled',
        actor,
        existing.assigned_machine_id,
        reason ?? 'Job cancelled by operator.',
        reason ? { reason } : {},
        nowIso,
      );
      updateExistingMirroredJobWorkloadTx(id, {
        status: 'cancelled',
        progressMessage: reason ?? 'Cancelled',
        completedAt: nowIso,
        nowIso,
      });

      const updated = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id)!;
      return toForgeJob(updated);
    });
  };

  const retryJob = (id: string, actor: string | null = null, nowMs: number = Date.now()): ForgeJob => {
    const nowIso = new Date(nowMs).toISOString();

    return runImmediate(db, () => {
      reclaimExpiredLeasesTx(nowIso);
      const existing = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id);
      if (!existing) {
        throw new ForgeStoreError('NOT_FOUND', 404, `Job "${id}" not found.`);
      }
      if (existing.status !== 'failed' && existing.status !== 'cancelled' && existing.status !== 'dead_letter') {
        throw new ForgeStoreError(
          'INVALID_STATE',
          409,
          `Job "${id}" in status "${existing.status}" cannot be retried.`,
        );
      }

      db.query(
        `UPDATE forge_jobs
         SET status = 'queued',
             attempts = 0,
             assigned_machine_id = NULL,
             assigned_worker_id = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             error_message = NULL,
             result_json = NULL,
             progress_percent = NULL,
             progress_message = NULL,
             scheduled_for = NULL,
             started_at = NULL,
             completed_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(nowIso, id);

      insertJobEventTx(id, 'retried', actor, null, 'Job manually requeued for retry.', {}, nowIso);
      updateExistingMirroredJobWorkloadTx(id, {
        status: 'queued',
        progressPercent: 0,
        progressMessage: 'Requeued for retry',
        completedAt: null,
        nowIso,
      });

      const updated = db.query<ForgeJobRow, [string]>('SELECT * FROM forge_jobs WHERE id = ?').get(id)!;
      return toForgeJob(updated);
    });
  };

  const getQueueStats = (
    window: QueueStatsWindow = '24h',
    nowMs: number = Date.now(),
    restrictMachineId?: string | null,
  ): QueueStatsResponse => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());
    const scopedMachineId = restrictMachineId?.trim() || null;

    const statusRows = scopedMachineId
      ? db
          .query<{ status: ForgeJobStatus; count: number }, [string, string]>(
            `SELECT status, COUNT(*) AS count
             FROM forge_jobs
             WHERE assigned_machine_id = ? OR target_machine_id = ?
             GROUP BY status`,
          )
          .all(scopedMachineId, scopedMachineId)
      : db
          .query<{ status: ForgeJobStatus; count: number }, []>(
            'SELECT status, COUNT(*) AS count FROM forge_jobs GROUP BY status',
          )
          .all();

    const statusMap = new Map<ForgeJobStatus, number>();
    for (const row of statusRows) statusMap.set(row.status, row.count);

    const counts = {
      queued: statusMap.get('queued') ?? 0,
      leased: statusMap.get('leased') ?? 0,
      running: statusMap.get('running') ?? 0,
      completed: statusMap.get('completed') ?? 0,
      failed: statusMap.get('failed') ?? 0,
      cancelled: statusMap.get('cancelled') ?? 0,
      deadLetter: statusMap.get('dead_letter') ?? 0,
    };

    const queuedPriorities = scopedMachineId
      ? db
          .query<{ priority: number }, [string, string]>(
            `SELECT priority
             FROM forge_jobs
             WHERE status = 'queued'
               AND (assigned_machine_id = ? OR target_machine_id = ?)`,
          )
          .all(scopedMachineId, scopedMachineId)
      : db.query<{ priority: number }, []>("SELECT priority FROM forge_jobs WHERE status = 'queued'").all();
    let critical = 0;
    let high = 0;
    let normal = 0;
    let low = 0;
    for (const row of queuedPriorities) {
      if (row.priority >= 80) critical += 1;
      else if (row.priority >= 60) high += 1;
      else if (row.priority >= 30) normal += 1;
      else low += 1;
    }

    const machineRows = scopedMachineId
      ? db
          .query<MachineRow, [string]>('SELECT * FROM machines WHERE id = ? ORDER BY display_name ASC, id ASC')
          .all(scopedMachineId)
      : db.query<MachineRow, []>('SELECT * FROM machines ORDER BY display_name ASC, id ASC').all();
    const machineSlotCounts = scopedMachineId
      ? db
          .query<{ machine_id: string; total_slots: number }, [string]>(
            `SELECT assigned_machine_id AS machine_id,
                    COUNT(*) AS total_slots
             FROM forge_jobs
             WHERE assigned_machine_id = ?
               AND status IN ('leased', 'running')
             GROUP BY assigned_machine_id`,
          )
          .all(scopedMachineId)
      : db
          .query<{ machine_id: string; total_slots: number }, []>(
            `SELECT assigned_machine_id AS machine_id,
                    COUNT(*) AS total_slots
             FROM forge_jobs
             WHERE assigned_machine_id IS NOT NULL
               AND status IN ('leased', 'running')
             GROUP BY assigned_machine_id`,
          )
          .all();
    const slotMap = new Map(machineSlotCounts.map((r) => [r.machine_id, r.total_slots]));

    const runningWorkloadRows = scopedMachineId
      ? db
          .query<{ machine_id: string; count: number }, [string]>(
            `SELECT machine_id, COUNT(*) AS count
             FROM workloads
             WHERE machine_id = ?
               AND status = 'running'
             GROUP BY machine_id`,
          )
          .all(scopedMachineId)
      : db
          .query<{ machine_id: string; count: number }, []>(
            `SELECT machine_id, COUNT(*) AS count
             FROM workloads
             WHERE status = 'running'
             GROUP BY machine_id`,
          )
          .all();
    const runningWorkloadsMap = new Map(runningWorkloadRows.map((r) => [r.machine_id, r.count]));

    const machines: QueueMachineSlot[] = machineRows.map((mRow) => {
      const activeSlots = slotMap.get(mRow.id) ?? 0;
      const critDisk = db
        .query<{ utilization_percent: number }, [string]>(
          'SELECT utilization_percent FROM storage_volumes WHERE machine_id = ?',
        )
        .all(mRow.id)
        .some((v) => classifyStorageHealth(v.utilization_percent, storageThresholds) === 'critical');
      const computed = computeMachineStatus(
        {
          lastHeartbeatAt: mRow.last_heartbeat_at,
          reportedStatus: mRow.reported_status,
          draining: mRow.draining === 1,
          cpuPercent: mRow.cpu_percent,
          memoryUsedBytes: mRow.memory_used_bytes,
          memoryTotalBytes: mRow.memory_total_bytes,
          activeWorkloadsCount: runningWorkloadsMap.get(mRow.id) ?? 0,
          runningJobsCount: activeSlots,
          hasCriticalDisk: critDisk,
        },
        config,
        nowMs,
      );
      return {
        machineId: mRow.id,
        displayName: mRow.display_name,
        effectiveStatus: computed.effectiveStatus,
        maxConcurrency: mRow.max_concurrency,
        activeSlots,
        runningJobs: activeSlots,
      };
    });

    const bucketConfig: Record<QueueStatsWindow, { readonly count: number; readonly stepMs: number }> = {
      '1h': { count: 12, stepMs: 5 * 60_000 },
      '6h': { count: 12, stepMs: 30 * 60_000 },
      '24h': { count: 24, stepMs: 60 * 60_000 },
      '7d': { count: 7, stepMs: 24 * 60 * 60_000 },
    };
    const { count: bucketCount, stepMs } = bucketConfig[window];
    const alignedEndMs = Math.floor(nowMs / stepMs) * stepMs + stepMs;
    const windowStartMs = alignedEndMs - bucketCount * stepMs;
    const windowStartIso = new Date(windowStartMs).toISOString();

    const buckets: { bucket: string; completed: number; failed: number; enqueued: number }[] = [];
    for (let i = 0; i < bucketCount; i += 1) {
      buckets.push({
        bucket: new Date(windowStartMs + i * stepMs).toISOString(),
        completed: 0,
        failed: 0,
        enqueued: 0,
      });
    }

    const eventRows = scopedMachineId
      ? db
          .query<{ event_type: ForgeJobEventType; created_at: string }, [string, string, string]>(
            `SELECT e.event_type, e.created_at
             FROM forge_job_events e
             INNER JOIN forge_jobs j ON j.id = e.job_id
             WHERE e.created_at >= ?
               AND e.event_type IN ('enqueued', 'completed', 'failed')
               AND (j.assigned_machine_id = ? OR j.target_machine_id = ?)`,
          )
          .all(windowStartIso, scopedMachineId, scopedMachineId)
      : db
          .query<{ event_type: ForgeJobEventType; created_at: string }, [string]>(
            `SELECT event_type, created_at
             FROM forge_job_events
             WHERE created_at >= ?
               AND event_type IN ('enqueued', 'completed', 'failed')`,
          )
          .all(windowStartIso);

    for (const ev of eventRows) {
      const ts = Date.parse(ev.created_at);
      if (!Number.isFinite(ts) || ts < windowStartMs || ts >= alignedEndMs) continue;
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - windowStartMs) / stepMs)));
      const bucket = buckets[idx]!;
      if (ev.event_type === 'enqueued') bucket.enqueued += 1;
      else if (ev.event_type === 'completed') bucket.completed += 1;
      else if (ev.event_type === 'failed') bucket.failed += 1;
    }

    const timingRows = scopedMachineId
      ? db
          .query<
            { created_at: string; started_at: string | null; completed_at: string | null },
            [string, string, string]
          >(
            `SELECT created_at, started_at, completed_at
             FROM forge_jobs
             WHERE updated_at >= ?
               AND started_at IS NOT NULL
               AND (assigned_machine_id = ? OR target_machine_id = ?)`,
          )
          .all(windowStartIso, scopedMachineId, scopedMachineId)
      : db
          .query<{ created_at: string; started_at: string | null; completed_at: string | null }, [string]>(
            `SELECT created_at, started_at, completed_at
             FROM forge_jobs
             WHERE updated_at >= ?
               AND started_at IS NOT NULL`,
          )
          .all(windowStartIso);

    let waitSum = 0;
    let waitCount = 0;
    let runSum = 0;
    let runCount = 0;
    for (const row of timingRows) {
      const createdMs = Date.parse(row.created_at);
      const startedMs = row.started_at ? Date.parse(row.started_at) : NaN;
      const completedMs = row.completed_at ? Date.parse(row.completed_at) : NaN;
      if (Number.isFinite(createdMs) && Number.isFinite(startedMs) && startedMs >= createdMs) {
        waitSum += startedMs - createdMs;
        waitCount += 1;
      }
      if (Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs) {
        runSum += completedMs - startedMs;
        runCount += 1;
      }
    }

    const throughput: QueueThroughputBucket[] = buckets;

    return {
      counts,
      priorityLanes: { critical, high, normal, low },
      machines,
      throughput,
      avgWaitMs: waitCount > 0 ? Math.round(waitSum / waitCount) : 0,
      avgRunMs: runCount > 0 ? Math.round(runSum / runCount) : 0,
    };
  };

  // --- Subscriptions ---

  const listSubscriptions = (filters?: SubscriptionListFilters, nowMs?: number): SubscriptionListResponse =>
    listSubscriptionRows(db, filters, nowMs);

  const createSubscription = (input: SubscriptionCreateInput, nowMs?: number): SubscriptionView =>
    runImmediate(db, () => createSubscriptionRow(db, input, nowMs));

  const updateSubscription = (id: string, patch: SubscriptionPatchInput, nowMs?: number): SubscriptionView =>
    runImmediate(db, () => updateSubscriptionRow(db, id, patch, nowMs));

  const deleteSubscription = (id: string): { readonly deleted: true } =>
    runImmediate(db, () => deleteSubscriptionRow(db, id));

  const upsertSubscriptionSnapshots = (
    snapshots: readonly SubscriptionSnapshotInput[],
    nowMs?: number,
  ): SubscriptionSnapshotUpsertResponse => runImmediate(db, () => upsertSubscriptionSnapshotRows(db, snapshots, nowMs));

  // --- Health ---

  const getHealthSummary = (nowMs: number = Date.now()): ForgeHealthSummary => {
    maybeReclaimExpiredLeases(new Date(nowMs).toISOString());

    const devices = hasTable(db, 'devices')
      ? (db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM devices WHERE revoked_at IS NULL').get()
          ?.count ?? 0)
      : 0;

    const machineRows = db
      .query<
        Pick<
          MachineRow,
          | 'last_heartbeat_at'
          | 'reported_status'
          | 'draining'
          | 'cpu_percent'
          | 'memory_used_bytes'
          | 'memory_total_bytes'
        >,
        []
      >(
        'SELECT last_heartbeat_at, reported_status, draining, cpu_percent, memory_used_bytes, memory_total_bytes FROM machines',
      )
      .all();

    let onlineMachines = 0;
    for (const m of machineRows) {
      const st = computeMachineStatus(
        {
          lastHeartbeatAt: m.last_heartbeat_at,
          reportedStatus: m.reported_status,
          draining: m.draining === 1,
          cpuPercent: m.cpu_percent,
          memoryUsedBytes: m.memory_used_bytes,
          memoryTotalBytes: m.memory_total_bytes,
          activeWorkloadsCount: 0,
          runningJobsCount: 0,
          hasCriticalDisk: false,
        },
        config,
        nowMs,
      );
      if (st.isOnline) onlineMachines += 1;
    }

    const activeWorkloads =
      db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM workloads WHERE status = 'running'").get()
        ?.count ?? 0;

    const queuedJobs =
      db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM forge_jobs WHERE status = 'queued'").get()
        ?.count ?? 0;

    const activeSubscriptions =
      db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM subscriptions WHERE enabled = 1').get()?.count ??
      0;

    return {
      devices,
      machines: machineRows.length,
      onlineMachines,
      activeWorkloads,
      queuedJobs,
      activeSubscriptions,
    };
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };

  return {
    databasePath,
    config,
    recordHeartbeat,
    listMachines,
    getMachineDetail,
    updateMachine,
    deleteMachine,
    replaceMachineStorage,
    listStorage,
    ingestAgentWorkloads,
    createWorkload,
    listWorkloads,
    getWorkload,
    updateWorkload,
    enqueueJob,
    listJobs,
    getJobDetail,
    claimJob,
    heartbeatJob,
    completeJob,
    failJob,
    cancelJob,
    retryJob,
    getQueueStats,
    listSubscriptions,
    createSubscription,
    updateSubscription,
    deleteSubscription,
    upsertSubscriptionSnapshots,
    getHealthSummary,
    close,
  };
};
