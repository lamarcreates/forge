import type {
  ForgeHealthSummary,
  ForgeJob,
  ForgeJobCreateInput,
  ForgeJobDetailResponse,
  ForgeJobListResponse,
  ForgeJobStatus,
  MachineDetailResponse,
  MachineHistoryWindow,
  MachineListResponse,
  MachinePatchInput,
  MachineView,
  QueueStatsResponse,
  QueueStatsWindow,
  StorageListResponse,
  SubscriptionCreateInput,
  SubscriptionListResponse,
  SubscriptionPatchInput,
  SubscriptionView,
  Workload,
  WorkloadCreateInput,
  WorkloadListResponse,
  WorkloadPatchInput,
  WorkloadSort,
  WorkloadStatus,
} from '#lib/shared/forge';

export class ForgeApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly required?: string | undefined;

  constructor(status: number, code: string, message: string, details?: unknown, required?: string) {
    super(message);
    this.name = 'ForgeApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.required = required;
  }
}

export const isForgeApiError = (error: unknown): error is ForgeApiError => error instanceof ForgeApiError;

export const isAbortError = (error: unknown): boolean =>
  (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') ||
  (error instanceof Error && error.name === 'AbortError');

export interface RequestGuard {
  readonly begin: () => AbortController;
  readonly isCurrent: (controller: AbortController) => boolean;
  readonly release: (controller: AbortController) => boolean;
  readonly abort: () => void;
}

export const createRequestGuard = (): RequestGuard => {
  let active: AbortController | null = null;
  return {
    begin: () => {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      return controller;
    },
    isCurrent: (controller: AbortController) => active === controller && !controller.signal.aborted,
    release: (controller: AbortController) => {
      if (active !== controller) return false;
      active = null;
      return true;
    },
    abort: () => {
      active?.abort();
      active = null;
    },
  };
};

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ForgeRequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: FetchFn | undefined;
}

export interface MachineListParams {
  readonly status?: string | undefined;
  readonly tag?: string | undefined;
  readonly os?: string | undefined;
  readonly q?: string | undefined;
}

export interface MachineDetailParams {
  readonly window?: MachineHistoryWindow | undefined;
}

export interface MachineDeleteParams {
  readonly force?: boolean | undefined;
}

export interface WorkloadListParams {
  readonly machine?: string | undefined;
  readonly status?: WorkloadStatus | 'all' | undefined;
  readonly harness?: string | undefined;
  readonly q?: string | undefined;
  readonly sort?: WorkloadSort | undefined;
  readonly page?: number | undefined;
  readonly limit?: number | undefined;
}

export interface JobListParams {
  readonly status?: ForgeJobStatus | 'all' | undefined;
  readonly priority?: 'all' | 'critical' | 'high' | 'normal' | 'low' | number | undefined;
  readonly machine?: string | undefined;
  readonly type?: string | undefined;
  readonly q?: string | undefined;
  readonly page?: number | undefined;
  readonly limit?: number | undefined;
}

export interface JobCancelInput {
  readonly reason?: string | undefined;
}

export interface QueueStatsParams {
  readonly window?: QueueStatsWindow | undefined;
}

export interface StorageListParams {
  readonly machine?: string | undefined;
  readonly health?: 'all' | 'warning' | 'critical' | undefined;
  readonly q?: string | undefined;
}

export interface SubscriptionListParams {
  readonly provider?: string | undefined;
  readonly harness?: string | undefined;
  readonly includeDisabled?: boolean | undefined;
}

export type HealthResponse =
  | ({
      readonly status: 'ok';
    } & Partial<ForgeHealthSummary & { readonly product: string; readonly version: string }>)
  | { readonly status: 'unavailable' };

export interface ForgeApiClient {
  readonly listMachines: (params?: MachineListParams, options?: ForgeRequestOptions) => Promise<MachineListResponse>;
  readonly getMachine: (
    id: string,
    params?: MachineDetailParams,
    options?: ForgeRequestOptions,
  ) => Promise<MachineDetailResponse>;
  readonly patchMachine: (
    id: string,
    body: MachinePatchInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly machine: MachineView }>;
  readonly deleteMachine: (
    id: string,
    params?: MachineDeleteParams,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly deleted: true }>;

  readonly listWorkloads: (params?: WorkloadListParams, options?: ForgeRequestOptions) => Promise<WorkloadListResponse>;
  readonly getWorkload: (id: string, options?: ForgeRequestOptions) => Promise<{ readonly workload: Workload }>;
  readonly createWorkload: (
    body: WorkloadCreateInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly workload: Workload }>;
  readonly patchWorkload: (
    id: string,
    body: WorkloadPatchInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly workload: Workload }>;

  readonly listJobs: (params?: JobListParams, options?: ForgeRequestOptions) => Promise<ForgeJobListResponse>;
  readonly getJob: (id: string, options?: ForgeRequestOptions) => Promise<ForgeJobDetailResponse>;
  readonly createJob: (body: ForgeJobCreateInput, options?: ForgeRequestOptions) => Promise<{ readonly job: ForgeJob }>;
  readonly cancelJob: (
    id: string,
    body?: JobCancelInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly job: ForgeJob }>;
  readonly retryJob: (id: string, options?: ForgeRequestOptions) => Promise<{ readonly job: ForgeJob }>;
  readonly getQueueStats: (params?: QueueStatsParams, options?: ForgeRequestOptions) => Promise<QueueStatsResponse>;

  readonly listStorage: (params?: StorageListParams, options?: ForgeRequestOptions) => Promise<StorageListResponse>;

  readonly listSubscriptions: (
    params?: SubscriptionListParams,
    options?: ForgeRequestOptions,
  ) => Promise<SubscriptionListResponse>;
  readonly createSubscription: (
    body: SubscriptionCreateInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly subscription: SubscriptionView }>;
  readonly patchSubscription: (
    id: string,
    body: SubscriptionPatchInput,
    options?: ForgeRequestOptions,
  ) => Promise<{ readonly subscription: SubscriptionView }>;
  readonly deleteSubscription: (id: string, options?: ForgeRequestOptions) => Promise<{ readonly deleted: true }>;

  readonly getHealth: (options?: ForgeRequestOptions) => Promise<HealthResponse>;
}

const buildQuery = (entries: Readonly<Record<string, string | number | boolean | null | undefined>>): string => {
  const sp = new URLSearchParams();
  for (const [key, raw] of Object.entries(entries)) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      sp.set(key, trimmed);
      continue;
    }
    sp.set(key, String(raw));
  }
  const serialized = sp.toString();
  return serialized ? `?${serialized}` : '';
};

const fallbackErrorCode = (status: number): string => {
  if (status === 400) return 'INVALID_INPUT';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 429) return 'RATE_LIMITED';
  return 'HTTP_ERROR';
};

interface RawErrorPayload {
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly details?: unknown;
    readonly required?: unknown;
  };
}

export const createForgeApi = (defaultFetch?: FetchFn): ForgeApiClient => {
  const requestJson = async <T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: unknown,
    options?: ForgeRequestOptions,
  ): Promise<T> => {
    const fetchImpl = options?.fetch ?? defaultFetch ?? globalThis.fetch;
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };

    const response = await fetchImpl(path, init);
    if (!response.ok) {
      let code = fallbackErrorCode(response.status);
      let message = response.statusText || `Request failed (${response.status})`;
      let details: unknown;
      let required: string | undefined;

      try {
        const payload = (await response.json()) as RawErrorPayload;
        if (payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object') {
          if (typeof payload.error.code === 'string' && payload.error.code) code = payload.error.code;
          if (typeof payload.error.message === 'string' && payload.error.message) message = payload.error.message;
          if ('details' in payload.error) details = payload.error.details;
          if (typeof payload.error.required === 'string') required = payload.error.required;
        }
      } catch {
        // Ignore malformed or empty error body.
      }
      throw new ForgeApiError(response.status, code, message, details, required);
    }

    return (await response.json()) as T;
  };

  return {
    listMachines: (params, options) => {
      const qs = buildQuery({
        status: params?.status && params.status !== 'all' ? params.status : undefined,
        tag: params?.tag,
        os: params?.os,
        q: params?.q,
      });
      return requestJson<MachineListResponse>(`/api/machines${qs}`, 'GET', undefined, options);
    },

    getMachine: (id, params, options) => {
      const qs = buildQuery({ window: params?.window });
      return requestJson<MachineDetailResponse>(
        `/api/machines/${encodeURIComponent(id)}${qs}`,
        'GET',
        undefined,
        options,
      );
    },

    patchMachine: (id, body, options) =>
      requestJson<{ readonly machine: MachineView }>(`/api/machines/${encodeURIComponent(id)}`, 'PATCH', body, options),

    deleteMachine: (id, params, options) => {
      const qs = buildQuery({ force: params?.force ? true : undefined });
      return requestJson<{ readonly deleted: true }>(
        `/api/machines/${encodeURIComponent(id)}${qs}`,
        'DELETE',
        undefined,
        options,
      );
    },

    listWorkloads: (params, options) => {
      const qs = buildQuery({
        machine: params?.machine,
        status: params?.status && params.status !== 'all' ? params.status : undefined,
        harness: params?.harness,
        q: params?.q,
        sort: params?.sort,
        page: params?.page,
        limit: params?.limit,
      });
      return requestJson<WorkloadListResponse>(`/api/workloads${qs}`, 'GET', undefined, options);
    },

    getWorkload: (id, options) =>
      requestJson<{ readonly workload: Workload }>(
        `/api/workloads/${encodeURIComponent(id)}`,
        'GET',
        undefined,
        options,
      ),

    createWorkload: (body, options) =>
      requestJson<{ readonly workload: Workload }>('/api/workloads', 'POST', body, options),

    patchWorkload: (id, body, options) =>
      requestJson<{ readonly workload: Workload }>(`/api/workloads/${encodeURIComponent(id)}`, 'PATCH', body, options),

    listJobs: (params, options) => {
      const qs = buildQuery({
        status: params?.status && params.status !== 'all' ? params.status : undefined,
        priority: params?.priority !== undefined && params.priority !== 'all' ? params.priority : undefined,
        machine: params?.machine,
        type: params?.type,
        q: params?.q,
        page: params?.page,
        limit: params?.limit,
      });
      return requestJson<ForgeJobListResponse>(`/api/jobs${qs}`, 'GET', undefined, options);
    },

    getJob: (id, options) =>
      requestJson<ForgeJobDetailResponse>(`/api/jobs/${encodeURIComponent(id)}`, 'GET', undefined, options),

    createJob: (body, options) => requestJson<{ readonly job: ForgeJob }>('/api/jobs', 'POST', body, options),

    cancelJob: (id, body, options) =>
      requestJson<{ readonly job: ForgeJob }>(`/api/jobs/${encodeURIComponent(id)}/cancel`, 'POST', body, options),

    retryJob: (id, options) =>
      requestJson<{ readonly job: ForgeJob }>(`/api/jobs/${encodeURIComponent(id)}/retry`, 'POST', undefined, options),

    getQueueStats: (params, options) => {
      const qs = buildQuery({ window: params?.window });
      return requestJson<QueueStatsResponse>(`/api/queue/stats${qs}`, 'GET', undefined, options);
    },

    listStorage: (params, options) => {
      const qs = buildQuery({
        machine: params?.machine,
        health: params?.health && params.health !== 'all' ? params.health : undefined,
        q: params?.q,
      });
      return requestJson<StorageListResponse>(`/api/storage${qs}`, 'GET', undefined, options);
    },

    listSubscriptions: (params, options) => {
      const qs = buildQuery({
        provider: params?.provider,
        harness: params?.harness,
        includeDisabled: params?.includeDisabled === true ? true : undefined,
      });
      return requestJson<SubscriptionListResponse>(`/api/subscriptions${qs}`, 'GET', undefined, options);
    },

    createSubscription: (body, options) =>
      requestJson<{ readonly subscription: SubscriptionView }>('/api/subscriptions', 'POST', body, options),

    patchSubscription: (id, body, options) =>
      requestJson<{ readonly subscription: SubscriptionView }>(
        `/api/subscriptions/${encodeURIComponent(id)}`,
        'PATCH',
        body,
        options,
      ),

    deleteSubscription: (id, options) =>
      requestJson<{ readonly deleted: true }>(
        `/api/subscriptions/${encodeURIComponent(id)}`,
        'DELETE',
        undefined,
        options,
      ),

    getHealth: (options) => requestJson<HealthResponse>('/api/health', 'GET', undefined, options),
  };
};

export const forgeApi: ForgeApiClient = createForgeApi();
