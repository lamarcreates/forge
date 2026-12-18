import { describe, expect, test } from 'bun:test';
import {
  createForgeApi,
  ForgeApiError,
  isAbortError,
  isForgeApiError,
  type FetchFn,
} from '../../src/lib/client/forge-api';

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

const makeMockFetch = (
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { readonly fetch: FetchFn; readonly calls: RecordedCall[] } => {
  const calls: RecordedCall[] = [];
  const fetch: FetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetch, calls };
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('forge-api client', () => {
  test('serializes listMachines query params, omits "all" & empty, and sets same-origin credentials', async () => {
    const { fetch, calls } = makeMockFetch(() => jsonResponse({ machines: [], summary: {} }));
    const api = createForgeApi(fetch);

    await api.listMachines({ status: 'all', tag: 'gpu', os: 'linux', q: '  studio  ' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/machines?tag=gpu&os=linux&q=studio');
    expect(calls[0]!.init?.method).toBe('GET');
    expect(calls[0]!.init?.credentials).toBe('same-origin');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.accept).toBe('application/json');
    expect(headers['content-type']).toBeUndefined();
  });

  test('encodes special machine, workload, job, and subscription IDs in path params', async () => {
    const { fetch, calls } = makeMockFetch(() => jsonResponse({ ok: true }));
    const api = createForgeApi(fetch);

    await api.getMachine('node/a:1.2', { window: '24h' });
    await api.patchMachine('node/a:1.2', { draining: true });
    await api.deleteMachine('node/a:1.2', { force: true });
    await api.getWorkload('wl/x?y');
    await api.getJob('job/1#2');
    await api.cancelJob('job/1#2', { reason: 'operator stop' });
    await api.retryJob('job/1#2');
    await api.deleteSubscription('sub/1:2');

    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual([
      'GET /api/machines/node%2Fa%3A1.2?window=24h',
      'PATCH /api/machines/node%2Fa%3A1.2',
      'DELETE /api/machines/node%2Fa%3A1.2?force=true',
      'GET /api/workloads/wl%2Fx%3Fy',
      'GET /api/jobs/job%2F1%232',
      'POST /api/jobs/job%2F1%232/cancel',
      'POST /api/jobs/job%2F1%232/retry',
      'DELETE /api/subscriptions/sub%2F1%3A2',
    ]);
  });

  test('serializes workloads, jobs, queue stats, storage, and subscriptions filters properly', async () => {
    const { fetch, calls } = makeMockFetch(() => jsonResponse({ ok: true }));
    const api = createForgeApi(fetch);

    await api.listWorkloads({
      machine: 'm-1',
      status: 'running',
      harness: 'claude',
      q: 'build',
      sort: 'started_desc',
      page: 2,
      limit: 25,
    });
    await api.listJobs({ status: 'all', priority: 'critical', machine: 'm-1', page: 3 });
    await api.getQueueStats({ window: '6h' });
    await api.listStorage({ health: 'warning', machine: 'm-1' });
    await api.listSubscriptions({ includeDisabled: false });
    await api.listSubscriptions({ includeDisabled: true, provider: 'anthropic' });
    await api.getHealth();

    expect(calls.map((c) => c.url)).toEqual([
      '/api/workloads?machine=m-1&status=running&harness=claude&q=build&sort=started_desc&page=2&limit=25',
      '/api/jobs?priority=critical&machine=m-1&page=3',
      '/api/queue/stats?window=6h',
      '/api/storage?machine=m-1&health=warning',
      '/api/subscriptions',
      '/api/subscriptions?provider=anthropic&includeDisabled=true',
      '/api/health',
    ]);
  });

  test('parses Forge error envelope into ForgeApiError with status, code, details, and required scope', async () => {
    const { fetch } = makeMockFetch(() =>
      jsonResponse(
        {
          error: {
            code: 'INSUFFICIENT_SCOPE',
            message: 'Missing required scope',
            required: 'jobs:submit',
            details: { role: 'viewer' },
          },
        },
        403,
      ),
    );
    const api = createForgeApi(fetch);

    let caught: unknown;
    try {
      await api.createJob({ title: 'Test', type: 'echo' });
    } catch (err) {
      caught = err;
    }

    expect(isForgeApiError(caught)).toBe(true);
    const err = caught as ForgeApiError;
    expect(err.status).toBe(403);
    expect(err.code).toBe('INSUFFICIENT_SCOPE');
    expect(err.message).toBe('Missing required scope');
    expect(err.required).toBe('jobs:submit');
    expect(err.details).toEqual({ role: 'viewer' });
  });

  test('falls back to status-based error code when response body is non-JSON', async () => {
    const { fetch } = makeMockFetch(() => new Response('Not Found', { status: 404, statusText: 'Not Found' }));
    const api = createForgeApi(fetch);

    let caught: unknown;
    try {
      await api.getMachine('missing');
    } catch (err) {
      caught = err;
    }

    expect(isForgeApiError(caught)).toBe(true);
    expect((caught as ForgeApiError).status).toBe(404);
    expect((caught as ForgeApiError).code).toBe('NOT_FOUND');
  });

  test('forwards AbortSignal and identifies AbortError correctly', async () => {
    const controller = new AbortController();
    const { fetch, calls } = makeMockFetch((_url, init) => {
      expect(init?.signal).toBe(controller.signal);
      throw new DOMException('Aborted', 'AbortError');
    });
    const api = createForgeApi(fetch);

    let caught: unknown;
    try {
      await api.listMachines(undefined, { signal: controller.signal });
    } catch (err) {
      caught = err;
    }

    expect(calls).toHaveLength(1);
    expect(isAbortError(caught)).toBe(true);
    expect(isForgeApiError(caught)).toBe(false);
  });
});
