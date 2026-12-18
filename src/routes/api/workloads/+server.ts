import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  handleForgeStoreError,
  parsePagination,
  validateWorkloadCreateBody,
  validateWorkloadSort,
  validateWorkloadStatusFilter,
} from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'workloads:write', 'telemetry:write'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  try {
    const machine = url.searchParams.get('machine') ?? undefined;
    const status = validateWorkloadStatusFilter(url.searchParams.get('status'));
    const harness = url.searchParams.get('harness') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;
    const sort = validateWorkloadSort(url.searchParams.get('sort'));
    const { page, limit } = parsePagination(url);

    const result = getForgeStore().listWorkloads({
      ...(machine !== undefined ? { machine } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(q !== undefined ? { q } : {}),
      sort,
      page,
      limit,
    });
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['workloads:write'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const input = validateWorkloadCreateBody(parsed.body);
    const boundError = enforceMachineBoundApiKey(auth, input.machineId);
    if (boundError) return boundError;
    const workload = getForgeStore().createWorkload(input);
    return json({ workload }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
