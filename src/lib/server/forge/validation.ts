import {
  FORGE_JOB_STATUSES,
  MACHINE_HISTORY_WINDOWS,
  MACHINE_REPORTED_STATUSES,
  MAX_JOB_PAYLOAD_BYTES,
  MAX_JOB_RESULT_BYTES,
  MAX_LOG_TAIL_BYTES,
  QUEUE_STATS_WINDOWS,
  SUBSCRIPTION_BILLING_CYCLES,
  SUBSCRIPTION_QUOTA_UNITS,
  WORKLOAD_KINDS,
  WORKLOAD_SORTS,
  WORKLOAD_STATUSES,
  safeTraceUrl,
  safeWebUrl,
  type ForgeJobClaimInput,
  type ForgeJobCompleteInput,
  type ForgeJobCreateInput,
  type ForgeJobFailInput,
  type ForgeJobHeartbeatInput,
  type ForgeJobStatus,
  type MachineHeartbeatInput,
  type MachineHistoryWindow,
  type MachinePatchInput,
  type MachineReportedStatus,
  type QueueStatsWindow,
  type StorageVolumeInput,
  type SubscriptionBillingCycle,
  type SubscriptionCreateInput,
  type SubscriptionPatchInput,
  type SubscriptionQuotaUnit,
  type SubscriptionSnapshotInput,
  type WorkloadCreateInput,
  type WorkloadInput,
  type WorkloadKind,
  type WorkloadPatchInput,
  type WorkloadSort,
  type WorkloadStatus,
} from '#lib/shared/forge';
import { authErrorResponse, type RequireSessionOrApiKeyResult } from './auth-guard';
import type { JsonObject } from './http';

export type ForgeStoreErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'MACHINE_ONLINE'
  | 'MACHINE_DRAINING'
  | 'STALE_LEASE'
  | 'INVALID_STATE'
  | 'FORBIDDEN';

export class ForgeStoreError extends Error {
  readonly code: ForgeStoreErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ForgeStoreErrorCode, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ForgeStoreError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const handleForgeStoreError = (error: unknown): Response => {
  if (error instanceof ForgeStoreError) {
    return authErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details !== undefined ? { details: error.details } : undefined,
    );
  }
  throw error;
};

/**
 * Returns the bound machineId for non-admin machine-scoped API keys, or null when unrestricted.
 */
export const getBoundApiKeyMachineId = (
  auth: Extract<RequireSessionOrApiKeyResult, { readonly ok: true }>,
): string | null =>
  auth.authMethod === 'api_key' && auth.apiKey.machineId !== null && !auth.apiKey.scopes.includes('admin')
    ? auth.apiKey.machineId
    : null;

/**
 * Enforces machine-bound API keys on agent ingestion, workload, and worker endpoints.
 * Non-admin API keys with an explicit `machineId` may only operate on that machine.
 */
export const enforceMachineBoundApiKey = (
  auth: Extract<RequireSessionOrApiKeyResult, { readonly ok: true }>,
  targetMachineId: string,
): Response | null => {
  const boundMachineId = getBoundApiKeyMachineId(auth);
  if (boundMachineId !== null && boundMachineId !== targetMachineId) {
    return authErrorResponse(403, 'FORBIDDEN', `API key is restricted to machine "${boundMachineId}".`);
  }
  return null;
};

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const ISO_TZ_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function invalid(message: string, details?: unknown): never {
  throw new ForgeStoreError('INVALID_INPUT', 400, message, details);
}

const isPlainObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const validateRequiredString = (
  value: unknown,
  field: string,
  maxLength = 256,
  allowControlChars = false,
): string => {
  if (typeof value !== 'string') invalid(`${field} must be a non-empty string.`);
  if (!allowControlChars && hasControlChars(value)) {
    invalid(`${field} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) invalid(`${field} is required.`);
  if (trimmed.length > maxLength) invalid(`${field} must be at most ${maxLength} characters.`);
  return trimmed;
};

export const validateOptionalNullableString = (
  value: unknown,
  field: string,
  maxLength = 256,
  allowControlChars = false,
): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') invalid(`${field} must be a string or null.`);
  if (!allowControlChars && hasControlChars(value)) {
    invalid(`${field} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) invalid(`${field} must be at most ${maxLength} characters.`);
  return trimmed;
};

export const validateOptionalEmptyableString = (
  value: unknown,
  field: string,
  maxLength = 256,
  allowControlChars = false,
): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${field} must be a string.`);
  if (!allowControlChars && hasControlChars(value)) {
    invalid(`${field} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) invalid(`${field} must be at most ${maxLength} characters.`);
  return trimmed;
};

export const validateBoundedNumber = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    invalid(`${field} must be a finite number between ${min} and ${max}.`);
  }
  return value;
};

export const validateBoundedInt = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
};

export const validateNonNegativeInt = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(`${field} must be a non-negative safe integer.`);
  }
  return value;
};

export const validateLoadAvg = (value: unknown, field = 'loadAvg'): readonly [number, number, number] => {
  if (!Array.isArray(value) || value.length !== 3) {
    invalid(`${field} must be a 3-element tuple of non-negative numbers.`);
  }
  const result: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const entry = value[i];
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) {
      invalid(`${field}[${i}] must be a finite non-negative number.`);
    }
    result.push(entry);
  }
  return [result[0]!, result[1]!, result[2]!];
};

export const validateStringArray = (value: unknown, field: string, maxItems = 32, maxItemLength = 64): string[] => {
  if (!Array.isArray(value)) invalid(`${field} must be an array of strings.`);
  if (value.length > maxItems) invalid(`${field} must contain at most ${maxItems} items.`);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string') invalid(`${field}[${i}] must be a string.`);
    if (hasControlChars(item)) invalid(`${field}[${i}] must not contain control characters.`);
    const trimmed = item.trim();
    if (!trimmed) invalid(`${field}[${i}] must not be empty.`);
    if (trimmed.length > maxItemLength) invalid(`${field}[${i}] must be at most ${maxItemLength} characters.`);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped;
};

export const validateIsoTimestamp = (value: unknown, field: string): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') invalid(`${field} must be an ISO-8601 timestamp string or null.`);
  const trimmed = value.trim();
  if (!ISO_TZ_REGEX.test(trimmed)) {
    invalid(`${field} must be a valid ISO-8601 timestamp with timezone.`);
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    invalid(`${field} must be a valid ISO-8601 timestamp.`);
  }
  return new Date(parsedMs).toISOString();
};

export const validateOptionalSafeWebUrl = (value: unknown, field: string): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const normalized = safeWebUrl(value);
  if (!normalized) {
    invalid(`${field} must be a valid http:// or https:// URL without credentials or control characters.`);
  }
  return normalized;
};

export const validateOptionalSafeTraceUrl = (value: unknown, field: string): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const normalized = safeTraceUrl(value);
  if (!normalized) {
    invalid(
      `${field} must be a valid http:// or https:// URL or root-relative /path without credentials or control characters.`,
    );
  }
  return normalized;
};

/**
 * Truncates `logTail` to the newest `<= maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 characters or UTF-16 surrogate pairs.
 */
export const capLogTail = (value: string, maxBytes: number = MAX_LOG_TAIL_BYTES): string => {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let bytes = 0;
  let startIndex = value.length;
  for (let i = value.length - 1; i >= 0; i -= 1) {
    let charStart = i;
    const code = value.charCodeAt(i);
    // Low surrogate preceded by high surrogate -> treat as one Unicode code point.
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = value.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charStart = i - 1;
        i -= 1;
      }
    }
    const charBytes = Buffer.byteLength(value.slice(charStart, startIndex), 'utf8');
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    startIndex = charStart;
  }
  return value.slice(startIndex);
};

export const serializeAndValidateJsonBytes = (value: unknown, maxBytes: number, field: string): string => {
  let serialized: string;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    invalid(`${field} must be JSON-serializable.`);
  }
  if (typeof serialized !== 'string') {
    invalid(`${field} must be JSON-serializable.`);
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > maxBytes) {
    invalid(`${field} exceeds maximum size of ${maxBytes} bytes.`, { byteLength, maxBytes });
  }
  return serialized;
};

const validateEnum = <T extends string>(value: unknown, allowed: readonly T[], field: string): T => {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(`${field} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
};

export const validateStorageVolumeInput = (raw: unknown, index: number): StorageVolumeInput => {
  if (!isPlainObject(raw)) invalid(`volumes[${index}] must be an object.`);
  const mountPoint = validateRequiredString(raw.mountPoint, `volumes[${index}].mountPoint`, 512);
  const deviceName = validateOptionalEmptyableString(raw.deviceName, `volumes[${index}].deviceName`, 256) ?? '';
  const filesystem = validateOptionalEmptyableString(raw.filesystem, `volumes[${index}].filesystem`, 128) ?? '';
  const label = validateOptionalNullableString(raw.label, `volumes[${index}].label`, 128);
  const totalBytes = validateNonNegativeInt(raw.totalBytes, `volumes[${index}].totalBytes`);
  const usedBytes = validateNonNegativeInt(raw.usedBytes, `volumes[${index}].usedBytes`);
  const availableBytes = validateNonNegativeInt(raw.availableBytes, `volumes[${index}].availableBytes`);
  if (usedBytes > totalBytes) {
    invalid(`volumes[${index}].usedBytes cannot exceed totalBytes.`);
  }
  return {
    mountPoint,
    deviceName,
    filesystem,
    ...(label !== undefined ? { label } : {}),
    totalBytes,
    usedBytes,
    availableBytes,
  };
};

export const validateStorageVolumesArray = (raw: unknown, field = 'volumes'): StorageVolumeInput[] => {
  if (!Array.isArray(raw)) invalid(`${field} must be an array.`);
  if (raw.length > 256) invalid(`${field} must contain at most 256 volumes.`);
  return raw.map((item, idx) => validateStorageVolumeInput(item, idx));
};

export const validateWorkloadInput = (raw: unknown, fieldPrefix = 'workload'): WorkloadInput => {
  if (!isPlainObject(raw)) invalid(`${fieldPrefix} must be an object.`);
  const id = raw.id !== undefined ? validateRequiredString(raw.id, `${fieldPrefix}.id`, 128) : undefined;
  const title = validateRequiredString(raw.title, `${fieldPrefix}.title`, 256);
  const description =
    raw.description !== undefined
      ? (() => {
          if (typeof raw.description !== 'string') invalid(`${fieldPrefix}.description must be a string.`);
          if (raw.description.length > 4096) invalid(`${fieldPrefix}.description must be at most 4096 characters.`);
          return raw.description;
        })()
      : undefined;
  const kind: WorkloadKind | undefined =
    raw.kind !== undefined ? validateEnum(raw.kind, WORKLOAD_KINDS, `${fieldPrefix}.kind`) : undefined;
  const harness = validateOptionalNullableString(raw.harness, `${fieldPrefix}.harness`, 64);
  const status: WorkloadStatus | undefined =
    raw.status !== undefined ? validateEnum(raw.status, WORKLOAD_STATUSES, `${fieldPrefix}.status`) : undefined;
  const progressPercent =
    raw.progressPercent === undefined
      ? undefined
      : raw.progressPercent === null
        ? null
        : validateBoundedNumber(raw.progressPercent, `${fieldPrefix}.progressPercent`, 0, 100);
  const progressMessage = validateOptionalNullableString(raw.progressMessage, `${fieldPrefix}.progressMessage`, 512);
  const pid =
    raw.pid === undefined ? undefined : raw.pid === null ? null : validateNonNegativeInt(raw.pid, `${fieldPrefix}.pid`);
  const command = validateOptionalNullableString(raw.command, `${fieldPrefix}.command`, 1024);
  const project = validateOptionalNullableString(raw.project, `${fieldPrefix}.project`, 512);
  const traceUrl = validateOptionalSafeTraceUrl(raw.traceUrl, `${fieldPrefix}.traceUrl`);
  const t3ThreadId = validateOptionalNullableString(raw.t3ThreadId, `${fieldPrefix}.t3ThreadId`, 256);
  const t3ThreadUrl = validateOptionalSafeWebUrl(raw.t3ThreadUrl, `${fieldPrefix}.t3ThreadUrl`);
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (!isPlainObject(raw.metadata)) invalid(`${fieldPrefix}.metadata must be a JSON object.`);
    serializeAndValidateJsonBytes(raw.metadata, 65_536, `${fieldPrefix}.metadata`);
    metadata = raw.metadata;
  }
  let logTail: string | undefined;
  if (raw.logTail !== undefined) {
    if (typeof raw.logTail !== 'string') invalid(`${fieldPrefix}.logTail must be a string.`);
    logTail = capLogTail(raw.logTail, MAX_LOG_TAIL_BYTES);
  }
  const startedAt =
    raw.startedAt !== undefined
      ? (validateIsoTimestamp(raw.startedAt, `${fieldPrefix}.startedAt`) ?? undefined)
      : undefined;
  const completedAt =
    raw.completedAt !== undefined ? validateIsoTimestamp(raw.completedAt, `${fieldPrefix}.completedAt`) : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    title,
    ...(description !== undefined ? { description } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(progressPercent !== undefined ? { progressPercent } : {}),
    ...(progressMessage !== undefined ? { progressMessage } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(traceUrl !== undefined ? { traceUrl } : {}),
    ...(t3ThreadId !== undefined ? { t3ThreadId } : {}),
    ...(t3ThreadUrl !== undefined ? { t3ThreadUrl } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(logTail !== undefined ? { logTail } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
};

export const validateWorkloadCreateBody = (body: JsonObject): WorkloadCreateInput => {
  const machineId = validateRequiredString(body.machineId, 'machineId', 128);
  const workload = validateWorkloadInput(body, 'workload');
  return {
    ...workload,
    machineId,
  };
};

export const validateWorkloadPatchBody = (body: JsonObject): WorkloadPatchInput => {
  const title = body.title !== undefined ? validateRequiredString(body.title, 'title', 256) : undefined;
  const description =
    body.description !== undefined
      ? (() => {
          if (typeof body.description !== 'string') invalid('description must be a string.');
          if (body.description.length > 4096) invalid('description must be at most 4096 characters.');
          return body.description;
        })()
      : undefined;
  const kind = body.kind !== undefined ? validateEnum(body.kind, WORKLOAD_KINDS, 'kind') : undefined;
  const harness = validateOptionalNullableString(body.harness, 'harness', 64);
  const status = body.status !== undefined ? validateEnum(body.status, WORKLOAD_STATUSES, 'status') : undefined;
  const progressPercent =
    body.progressPercent === undefined
      ? undefined
      : body.progressPercent === null
        ? null
        : validateBoundedNumber(body.progressPercent, 'progressPercent', 0, 100);
  const progressMessage = validateOptionalNullableString(body.progressMessage, 'progressMessage', 512);
  const pid = body.pid === undefined ? undefined : body.pid === null ? null : validateNonNegativeInt(body.pid, 'pid');
  const command = validateOptionalNullableString(body.command, 'command', 1024);
  const project = validateOptionalNullableString(body.project, 'project', 512);
  const traceUrl = validateOptionalSafeTraceUrl(body.traceUrl, 'traceUrl');
  const t3ThreadId = validateOptionalNullableString(body.t3ThreadId, 't3ThreadId', 256);
  const t3ThreadUrl = validateOptionalSafeWebUrl(body.t3ThreadUrl, 't3ThreadUrl');
  let metadata: Record<string, unknown> | undefined;
  if (body.metadata !== undefined) {
    if (!isPlainObject(body.metadata)) invalid('metadata must be a JSON object.');
    serializeAndValidateJsonBytes(body.metadata, 65_536, 'metadata');
    metadata = body.metadata;
  }
  let logTail: string | undefined;
  if (body.logTail !== undefined) {
    if (typeof body.logTail !== 'string') invalid('logTail must be a string.');
    logTail = capLogTail(body.logTail, MAX_LOG_TAIL_BYTES);
  }
  const completedAt =
    body.completedAt !== undefined ? validateIsoTimestamp(body.completedAt, 'completedAt') : undefined;

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(progressPercent !== undefined ? { progressPercent } : {}),
    ...(progressMessage !== undefined ? { progressMessage } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(traceUrl !== undefined ? { traceUrl } : {}),
    ...(t3ThreadId !== undefined ? { t3ThreadId } : {}),
    ...(t3ThreadUrl !== undefined ? { t3ThreadUrl } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(logTail !== undefined ? { logTail } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
};

export const validateHeartbeatBody = (body: JsonObject): MachineHeartbeatInput => {
  const machineId = validateRequiredString(body.machineId, 'machineId', 128);
  const hostname = validateRequiredString(body.hostname, 'hostname', 256);
  const displayName =
    body.displayName !== undefined ? validateRequiredString(body.displayName, 'displayName', 128) : undefined;
  const os = validateRequiredString(body.os, 'os', 64);
  const arch = validateRequiredString(body.arch, 'arch', 64);
  const ipAddress = validateOptionalNullableString(body.ipAddress, 'ipAddress', 128);
  const tags = body.tags !== undefined ? validateStringArray(body.tags, 'tags') : undefined;
  const cpuCores = validateBoundedInt(body.cpuCores, 'cpuCores', 1, 4096);
  const cpuModel = validateOptionalNullableString(body.cpuModel, 'cpuModel', 256);
  const cpuPercent = validateBoundedNumber(body.cpuPercent, 'cpuPercent', 0, 100);
  const memoryUsedBytes = validateNonNegativeInt(body.memoryUsedBytes, 'memoryUsedBytes');
  const memoryTotalBytes = validateNonNegativeInt(body.memoryTotalBytes, 'memoryTotalBytes');
  if (memoryUsedBytes > memoryTotalBytes) {
    invalid('memoryUsedBytes cannot exceed memoryTotalBytes.');
  }
  const loadAvg = validateLoadAvg(body.loadAvg, 'loadAvg');
  if (
    typeof body.uptimeSeconds !== 'number' ||
    !Number.isFinite(body.uptimeSeconds) ||
    body.uptimeSeconds < 0 ||
    body.uptimeSeconds > Number.MAX_SAFE_INTEGER
  ) {
    invalid('uptimeSeconds must be a finite non-negative number within safe integer range.');
  }
  const uptimeSeconds = Math.floor(body.uptimeSeconds);
  const maxConcurrency =
    body.maxConcurrency !== undefined ? validateBoundedInt(body.maxConcurrency, 'maxConcurrency', 1, 1024) : undefined;
  const activeSlots =
    body.activeSlots !== undefined ? validateNonNegativeInt(body.activeSlots, 'activeSlots') : undefined;
  const harnesses = body.harnesses !== undefined ? validateStringArray(body.harnesses, 'harnesses') : undefined;
  const agentVersion = validateOptionalNullableString(body.agentVersion, 'agentVersion', 64);
  const status: MachineReportedStatus | undefined =
    body.status !== undefined ? validateEnum(body.status, MACHINE_REPORTED_STATUSES, 'status') : undefined;
  const storage = body.storage !== undefined ? validateStorageVolumesArray(body.storage, 'storage') : undefined;
  const workloads =
    body.workloads !== undefined
      ? (() => {
          if (!Array.isArray(body.workloads)) invalid('workloads must be an array.');
          if (body.workloads.length > 500) invalid('workloads must contain at most 500 entries.');
          return body.workloads.map((item, idx) => validateWorkloadInput(item, `workloads[${idx}]`));
        })()
      : undefined;

  return {
    machineId,
    hostname,
    ...(displayName !== undefined ? { displayName } : {}),
    os,
    arch,
    ...(ipAddress !== undefined ? { ipAddress } : {}),
    ...(tags !== undefined ? { tags } : {}),
    cpuCores,
    ...(cpuModel !== undefined ? { cpuModel } : {}),
    cpuPercent,
    memoryUsedBytes,
    memoryTotalBytes,
    loadAvg,
    uptimeSeconds,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(activeSlots !== undefined ? { activeSlots } : {}),
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(storage !== undefined ? { storage } : {}),
    ...(workloads !== undefined ? { workloads } : {}),
  };
};

export const validateMachinePatchBody = (body: JsonObject): MachinePatchInput => {
  const displayName =
    body.displayName !== undefined ? validateRequiredString(body.displayName, 'displayName', 128) : undefined;
  const tags = body.tags !== undefined ? validateStringArray(body.tags, 'tags') : undefined;
  const maxConcurrency =
    body.maxConcurrency !== undefined ? validateBoundedInt(body.maxConcurrency, 'maxConcurrency', 1, 1024) : undefined;
  let draining: boolean | undefined;
  if (body.draining !== undefined) {
    if (typeof body.draining !== 'boolean') invalid('draining must be a boolean.');
    draining = body.draining;
  }
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(draining !== undefined ? { draining } : {}),
  };
};

export const validateJobCreateBody = (body: JsonObject): ForgeJobCreateInput => {
  const title = validateRequiredString(body.title, 'title', 256);
  const type = validateRequiredString(body.type, 'type', 64);
  const priority = body.priority !== undefined ? validateBoundedInt(body.priority, 'priority', 0, 100) : undefined;
  const requiredTags =
    body.requiredTags !== undefined ? validateStringArray(body.requiredTags, 'requiredTags') : undefined;
  const requiredHarness = validateOptionalNullableString(body.requiredHarness, 'requiredHarness', 64);
  const targetMachineId = validateOptionalNullableString(body.targetMachineId, 'targetMachineId', 128);
  const maxRetries =
    body.maxRetries !== undefined ? validateBoundedInt(body.maxRetries, 'maxRetries', 0, 20) : undefined;
  const scheduledFor =
    body.scheduledFor !== undefined ? validateIsoTimestamp(body.scheduledFor, 'scheduledFor') : undefined;

  // Validate payload JSON size <= 256 KB
  serializeAndValidateJsonBytes(body.payload ?? {}, MAX_JOB_PAYLOAD_BYTES, 'payload');

  return {
    title,
    type,
    ...(priority !== undefined ? { priority } : {}),
    ...(requiredTags !== undefined ? { requiredTags } : {}),
    ...(requiredHarness !== undefined ? { requiredHarness } : {}),
    ...(targetMachineId !== undefined ? { targetMachineId } : {}),
    payload: body.payload ?? {},
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(scheduledFor !== undefined ? { scheduledFor } : {}),
  };
};

export const validateJobClaimBody = (body: JsonObject): ForgeJobClaimInput => {
  const machineId = validateRequiredString(body.machineId, 'machineId', 128);
  const workerId = validateRequiredString(body.workerId, 'workerId', 128);
  const tags = body.tags !== undefined ? validateStringArray(body.tags, 'tags') : undefined;
  const harnesses = body.harnesses !== undefined ? validateStringArray(body.harnesses, 'harnesses') : undefined;
  const leaseSeconds =
    body.leaseSeconds !== undefined ? validateBoundedInt(body.leaseSeconds, 'leaseSeconds', 10, 600) : undefined;
  return {
    machineId,
    workerId,
    ...(tags !== undefined ? { tags } : {}),
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(leaseSeconds !== undefined ? { leaseSeconds } : {}),
  };
};

export const validateJobHeartbeatBody = (body: JsonObject): ForgeJobHeartbeatInput => {
  const leaseToken = validateRequiredString(body.leaseToken, 'leaseToken', 256);
  const progressPercent =
    body.progressPercent === undefined
      ? undefined
      : body.progressPercent === null
        ? null
        : validateBoundedNumber(body.progressPercent, 'progressPercent', 0, 100);
  const progressMessage = validateOptionalNullableString(body.progressMessage, 'progressMessage', 512);
  const leaseSeconds =
    body.leaseSeconds !== undefined ? validateBoundedInt(body.leaseSeconds, 'leaseSeconds', 10, 600) : undefined;
  return {
    leaseToken,
    ...(progressPercent !== undefined ? { progressPercent } : {}),
    ...(progressMessage !== undefined ? { progressMessage } : {}),
    ...(leaseSeconds !== undefined ? { leaseSeconds } : {}),
  };
};

export const validateJobCompleteBody = (body: JsonObject): ForgeJobCompleteInput => {
  const leaseToken = validateRequiredString(body.leaseToken, 'leaseToken', 256);
  if (body.result !== undefined) {
    serializeAndValidateJsonBytes(body.result, MAX_JOB_RESULT_BYTES, 'result');
  }
  return {
    leaseToken,
    ...(body.result !== undefined ? { result: body.result } : {}),
  };
};

export const validateJobFailBody = (body: JsonObject): ForgeJobFailInput => {
  const leaseToken = validateRequiredString(body.leaseToken, 'leaseToken', 256);
  const errorMessage = validateRequiredString(body.errorMessage, 'errorMessage', 2048, true);
  let retryable: boolean | undefined;
  if (body.retryable !== undefined) {
    if (typeof body.retryable !== 'boolean') invalid('retryable must be a boolean.');
    retryable = body.retryable;
  }
  return {
    leaseToken,
    errorMessage,
    ...(retryable !== undefined ? { retryable } : {}),
  };
};

export const validateJobCancelBody = (body: JsonObject): { readonly reason?: string | undefined } => {
  const reason = validateOptionalNullableString(body.reason, 'reason', 512);
  return reason !== undefined && reason !== null ? { reason } : {};
};

const DEFAULT_CYCLE_WINDOW_SECONDS: Record<Exclude<SubscriptionBillingCycle, 'custom'>, number> = {
  rolling_5h: 18_000,
  rolling_24h: 86_400,
  weekly: 604_800,
  monthly: 2_592_000,
};

export const resolveDefaultWindowSeconds = (cycle: SubscriptionBillingCycle): number | null =>
  cycle === 'custom' ? null : DEFAULT_CYCLE_WINDOW_SECONDS[cycle];

export const validateSubscriptionCreateBody = (body: JsonObject): SubscriptionCreateInput => {
  const provider = validateRequiredString(body.provider, 'provider', 64).toLowerCase();
  const planName = validateRequiredString(body.planName, 'planName', 128);
  const accountLabel = validateOptionalEmptyableString(body.accountLabel, 'accountLabel', 128) ?? '';
  const harness = validateRequiredString(body.harness, 'harness', 64).toLowerCase();
  const billingCycle = validateEnum(body.billingCycle, SUBSCRIPTION_BILLING_CYCLES, 'billingCycle');

  let windowSeconds: number;
  if (body.windowSeconds !== undefined) {
    windowSeconds = validateBoundedInt(body.windowSeconds, 'windowSeconds', 1, 366 * 86_400);
  } else {
    const defaultWindow = resolveDefaultWindowSeconds(billingCycle);
    if (defaultWindow === null) {
      invalid('windowSeconds is required and must be a positive integer when billingCycle is "custom".');
    }
    windowSeconds = defaultWindow;
  }

  const resetAt = body.resetAt !== undefined ? validateIsoTimestamp(body.resetAt, 'resetAt') : undefined;
  const quotaUnit: SubscriptionQuotaUnit = validateEnum(body.quotaUnit, SUBSCRIPTION_QUOTA_UNITS, 'quotaUnit');
  if (typeof body.quotaLimit !== 'number' || !Number.isFinite(body.quotaLimit) || body.quotaLimit <= 0) {
    invalid('quotaLimit must be a finite number greater than 0.');
  }
  const quotaLimit = body.quotaLimit;

  let monthlyPriceUsd = 0;
  if (body.monthlyPriceUsd !== undefined) {
    if (
      typeof body.monthlyPriceUsd !== 'number' ||
      !Number.isFinite(body.monthlyPriceUsd) ||
      body.monthlyPriceUsd < 0
    ) {
      invalid('monthlyPriceUsd must be a finite non-negative number.');
    }
    monthlyPriceUsd = body.monthlyPriceUsd;
  }

  let overrideUsed: number | null | undefined;
  if (body.overrideUsed !== undefined) {
    if (body.overrideUsed === null) {
      overrideUsed = null;
    } else if (typeof body.overrideUsed !== 'number' || !Number.isFinite(body.overrideUsed) || body.overrideUsed < 0) {
      invalid('overrideUsed must be null or a finite non-negative number.');
    } else {
      overrideUsed = body.overrideUsed;
    }
  }

  const secondaryWindowLabel = validateOptionalNullableString(body.secondaryWindowLabel, 'secondaryWindowLabel', 64);
  let secondaryWindowSeconds: number | null | undefined;
  if (body.secondaryWindowSeconds !== undefined) {
    if (body.secondaryWindowSeconds === null) {
      secondaryWindowSeconds = null;
    } else {
      secondaryWindowSeconds = validateBoundedInt(
        body.secondaryWindowSeconds,
        'secondaryWindowSeconds',
        1,
        366 * 86_400,
      );
    }
  }
  let secondaryQuotaLimit: number | null | undefined;
  if (body.secondaryQuotaLimit !== undefined) {
    if (body.secondaryQuotaLimit === null) {
      secondaryQuotaLimit = null;
    } else if (
      typeof body.secondaryQuotaLimit !== 'number' ||
      !Number.isFinite(body.secondaryQuotaLimit) ||
      body.secondaryQuotaLimit <= 0
    ) {
      invalid('secondaryQuotaLimit must be null or a finite number greater than 0.');
    } else {
      secondaryQuotaLimit = body.secondaryQuotaLimit;
    }
  }

  const hasSecWindow = secondaryWindowSeconds !== undefined && secondaryWindowSeconds !== null;
  const hasSecLimit = secondaryQuotaLimit !== undefined && secondaryQuotaLimit !== null;
  if (hasSecWindow !== hasSecLimit) {
    invalid('secondaryWindowSeconds and secondaryQuotaLimit must both be provided together.');
  }

  let secondaryOverrideUsed: number | null | undefined;
  if (body.secondaryOverrideUsed !== undefined) {
    if (body.secondaryOverrideUsed === null) {
      secondaryOverrideUsed = null;
    } else if (
      typeof body.secondaryOverrideUsed !== 'number' ||
      !Number.isFinite(body.secondaryOverrideUsed) ||
      body.secondaryOverrideUsed < 0
    ) {
      invalid('secondaryOverrideUsed must be null or a finite non-negative number.');
    } else {
      secondaryOverrideUsed = body.secondaryOverrideUsed;
    }
  }

  const secondaryResetAt =
    body.secondaryResetAt !== undefined ? validateIsoTimestamp(body.secondaryResetAt, 'secondaryResetAt') : undefined;

  let enabled: boolean | undefined;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') invalid('enabled must be a boolean.');
    enabled = body.enabled;
  }

  return {
    provider,
    planName,
    accountLabel,
    harness,
    billingCycle,
    windowSeconds,
    ...(resetAt !== undefined ? { resetAt } : {}),
    quotaUnit,
    quotaLimit,
    monthlyPriceUsd,
    ...(overrideUsed !== undefined ? { overrideUsed } : {}),
    ...(secondaryWindowLabel !== undefined ? { secondaryWindowLabel } : {}),
    ...(secondaryWindowSeconds !== undefined ? { secondaryWindowSeconds } : {}),
    ...(secondaryQuotaLimit !== undefined ? { secondaryQuotaLimit } : {}),
    ...(secondaryOverrideUsed !== undefined ? { secondaryOverrideUsed } : {}),
    ...(secondaryResetAt !== undefined ? { secondaryResetAt } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
};

export const validateSubscriptionPatchBody = (body: JsonObject): SubscriptionPatchInput => {
  const provider =
    body.provider !== undefined ? validateRequiredString(body.provider, 'provider', 64).toLowerCase() : undefined;
  const planName = body.planName !== undefined ? validateRequiredString(body.planName, 'planName', 128) : undefined;
  const accountLabel = validateOptionalEmptyableString(body.accountLabel, 'accountLabel', 128);
  const harness =
    body.harness !== undefined ? validateRequiredString(body.harness, 'harness', 64).toLowerCase() : undefined;
  const billingCycle =
    body.billingCycle !== undefined
      ? validateEnum(body.billingCycle, SUBSCRIPTION_BILLING_CYCLES, 'billingCycle')
      : undefined;
  const windowSeconds =
    body.windowSeconds !== undefined
      ? validateBoundedInt(body.windowSeconds, 'windowSeconds', 1, 366 * 86_400)
      : undefined;
  const resetAt = body.resetAt !== undefined ? validateIsoTimestamp(body.resetAt, 'resetAt') : undefined;
  const quotaUnit =
    body.quotaUnit !== undefined ? validateEnum(body.quotaUnit, SUBSCRIPTION_QUOTA_UNITS, 'quotaUnit') : undefined;
  let quotaLimit: number | undefined;
  if (body.quotaLimit !== undefined) {
    if (typeof body.quotaLimit !== 'number' || !Number.isFinite(body.quotaLimit) || body.quotaLimit <= 0) {
      invalid('quotaLimit must be a finite number greater than 0.');
    }
    quotaLimit = body.quotaLimit;
  }
  let monthlyPriceUsd: number | undefined;
  if (body.monthlyPriceUsd !== undefined) {
    if (
      typeof body.monthlyPriceUsd !== 'number' ||
      !Number.isFinite(body.monthlyPriceUsd) ||
      body.monthlyPriceUsd < 0
    ) {
      invalid('monthlyPriceUsd must be a finite non-negative number.');
    }
    monthlyPriceUsd = body.monthlyPriceUsd;
  }
  let overrideUsed: number | null | undefined;
  if (body.overrideUsed !== undefined) {
    if (body.overrideUsed === null) {
      overrideUsed = null;
    } else if (typeof body.overrideUsed !== 'number' || !Number.isFinite(body.overrideUsed) || body.overrideUsed < 0) {
      invalid('overrideUsed must be null or a finite non-negative number.');
    } else {
      overrideUsed = body.overrideUsed;
    }
  }
  const secondaryWindowLabel = validateOptionalNullableString(body.secondaryWindowLabel, 'secondaryWindowLabel', 64);
  let secondaryWindowSeconds: number | null | undefined;
  if (body.secondaryWindowSeconds !== undefined) {
    secondaryWindowSeconds =
      body.secondaryWindowSeconds === null
        ? null
        : validateBoundedInt(body.secondaryWindowSeconds, 'secondaryWindowSeconds', 1, 366 * 86_400);
  }
  let secondaryQuotaLimit: number | null | undefined;
  if (body.secondaryQuotaLimit !== undefined) {
    if (body.secondaryQuotaLimit === null) {
      secondaryQuotaLimit = null;
    } else if (
      typeof body.secondaryQuotaLimit !== 'number' ||
      !Number.isFinite(body.secondaryQuotaLimit) ||
      body.secondaryQuotaLimit <= 0
    ) {
      invalid('secondaryQuotaLimit must be null or a finite number greater than 0.');
    } else {
      secondaryQuotaLimit = body.secondaryQuotaLimit;
    }
  }
  let secondaryOverrideUsed: number | null | undefined;
  if (body.secondaryOverrideUsed !== undefined) {
    if (body.secondaryOverrideUsed === null) {
      secondaryOverrideUsed = null;
    } else if (
      typeof body.secondaryOverrideUsed !== 'number' ||
      !Number.isFinite(body.secondaryOverrideUsed) ||
      body.secondaryOverrideUsed < 0
    ) {
      invalid('secondaryOverrideUsed must be null or a finite non-negative number.');
    } else {
      secondaryOverrideUsed = body.secondaryOverrideUsed;
    }
  }
  const secondaryResetAt =
    body.secondaryResetAt !== undefined ? validateIsoTimestamp(body.secondaryResetAt, 'secondaryResetAt') : undefined;

  let enabled: boolean | undefined;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') invalid('enabled must be a boolean.');
    enabled = body.enabled;
  }

  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(planName !== undefined ? { planName } : {}),
    ...(accountLabel !== undefined ? { accountLabel } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(billingCycle !== undefined ? { billingCycle } : {}),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(quotaUnit !== undefined ? { quotaUnit } : {}),
    ...(quotaLimit !== undefined ? { quotaLimit } : {}),
    ...(monthlyPriceUsd !== undefined ? { monthlyPriceUsd } : {}),
    ...(overrideUsed !== undefined ? { overrideUsed } : {}),
    ...(secondaryWindowLabel !== undefined ? { secondaryWindowLabel } : {}),
    ...(secondaryWindowSeconds !== undefined ? { secondaryWindowSeconds } : {}),
    ...(secondaryQuotaLimit !== undefined ? { secondaryQuotaLimit } : {}),
    ...(secondaryOverrideUsed !== undefined ? { secondaryOverrideUsed } : {}),
    ...(secondaryResetAt !== undefined ? { secondaryResetAt } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
};

export const validateAgentSubscriptionsBody = (body: JsonObject): SubscriptionSnapshotInput[] => {
  if (!Array.isArray(body.snapshots)) invalid('snapshots must be an array.');
  if (body.snapshots.length > 100) invalid('snapshots must contain at most 100 entries.');
  return body.snapshots.map((raw, idx) => {
    if (!isPlainObject(raw)) invalid(`snapshots[${idx}] must be an object.`);
    const id = raw.id !== undefined ? validateRequiredString(raw.id, `snapshots[${idx}].id`, 128) : undefined;
    const provider = validateRequiredString(raw.provider, `snapshots[${idx}].provider`, 64).toLowerCase();
    const harness = validateRequiredString(raw.harness, `snapshots[${idx}].harness`, 64).toLowerCase();
    const planName =
      raw.planName !== undefined ? validateRequiredString(raw.planName, `snapshots[${idx}].planName`, 128) : undefined;
    const accountLabel = validateOptionalEmptyableString(raw.accountLabel, `snapshots[${idx}].accountLabel`, 128);
    if (typeof raw.primaryUsed !== 'number' || !Number.isFinite(raw.primaryUsed) || raw.primaryUsed < 0) {
      invalid(`snapshots[${idx}].primaryUsed must be a finite non-negative number.`);
    }
    const primaryUsed = raw.primaryUsed;

    let primaryLimit: number | undefined;
    if (raw.primaryLimit !== undefined) {
      if (typeof raw.primaryLimit !== 'number' || !Number.isFinite(raw.primaryLimit) || raw.primaryLimit <= 0) {
        invalid(`snapshots[${idx}].primaryLimit must be a finite number greater than 0.`);
      }
      primaryLimit = raw.primaryLimit;
    }
    const primaryResetAt =
      raw.primaryResetAt !== undefined
        ? validateIsoTimestamp(raw.primaryResetAt, `snapshots[${idx}].primaryResetAt`)
        : undefined;

    let secondaryUsed: number | null | undefined;
    if (raw.secondaryUsed !== undefined) {
      if (raw.secondaryUsed === null) {
        secondaryUsed = null;
      } else if (
        typeof raw.secondaryUsed !== 'number' ||
        !Number.isFinite(raw.secondaryUsed) ||
        raw.secondaryUsed < 0
      ) {
        invalid(`snapshots[${idx}].secondaryUsed must be null or a finite non-negative number.`);
      } else {
        secondaryUsed = raw.secondaryUsed;
      }
    }

    let secondaryLimit: number | null | undefined;
    if (raw.secondaryLimit !== undefined) {
      if (raw.secondaryLimit === null) {
        secondaryLimit = null;
      } else if (
        typeof raw.secondaryLimit !== 'number' ||
        !Number.isFinite(raw.secondaryLimit) ||
        raw.secondaryLimit <= 0
      ) {
        invalid(`snapshots[${idx}].secondaryLimit must be null or a finite number greater than 0.`);
      } else {
        secondaryLimit = raw.secondaryLimit;
      }
    }

    const secondaryResetAt =
      raw.secondaryResetAt !== undefined
        ? validateIsoTimestamp(raw.secondaryResetAt, `snapshots[${idx}].secondaryResetAt`)
        : undefined;

    return {
      ...(id !== undefined ? { id } : {}),
      provider,
      harness,
      ...(planName !== undefined ? { planName } : {}),
      ...(accountLabel !== undefined ? { accountLabel } : {}),
      primaryUsed,
      ...(primaryLimit !== undefined ? { primaryLimit } : {}),
      ...(primaryResetAt !== undefined ? { primaryResetAt } : {}),
      ...(secondaryUsed !== undefined ? { secondaryUsed } : {}),
      ...(secondaryLimit !== undefined ? { secondaryLimit } : {}),
      ...(secondaryResetAt !== undefined ? { secondaryResetAt } : {}),
    };
  });
};

export const validateQueueStatsWindow = (raw: string | null): QueueStatsWindow => {
  if (!raw) return '24h';
  return validateEnum(raw, QUEUE_STATS_WINDOWS, 'window');
};

export const validateMachineHistoryWindow = (raw: string | null): MachineHistoryWindow => {
  if (!raw) return '1h';
  return validateEnum(raw, MACHINE_HISTORY_WINDOWS, 'window');
};

export const validateWorkloadSort = (raw: string | null): WorkloadSort => {
  if (!raw) return 'updated_desc';
  return validateEnum(raw, WORKLOAD_SORTS, 'sort');
};

export const validateWorkloadStatusFilter = (raw: string | null): WorkloadStatus | undefined => {
  if (!raw || raw === 'all') return undefined;
  return validateEnum(raw, WORKLOAD_STATUSES, 'status');
};

export const validateJobStatusFilter = (raw: string | null): ForgeJobStatus | undefined => {
  if (!raw || raw === 'all') return undefined;
  return validateEnum(raw, FORGE_JOB_STATUSES, 'status');
};

const STRICT_UNSIGNED_INT_REGEX = /^\d+$/;

export const parsePagination = (
  url: URL,
  defaultLimit = 50,
  maxLimit = 200,
): { readonly page: number; readonly limit: number } => {
  const pageRaw = url.searchParams.get('page');
  const limitRaw = url.searchParams.get('limit');
  if (pageRaw !== null && pageRaw !== '' && !STRICT_UNSIGNED_INT_REGEX.test(pageRaw)) {
    invalid('page must be a positive integer.');
  }
  if (limitRaw !== null && limitRaw !== '' && !STRICT_UNSIGNED_INT_REGEX.test(limitRaw)) {
    invalid(`limit must be an integer between 1 and ${maxLimit}.`);
  }
  const page = pageRaw ? Number.parseInt(pageRaw, 10) : 1;
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : defaultLimit;
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
    invalid('page must be an integer between 1 and 1000000.');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    invalid(`limit must be an integer between 1 and ${maxLimit}.`);
  }
  return { page, limit };
};
