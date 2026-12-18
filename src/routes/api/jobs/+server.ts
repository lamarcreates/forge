import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  getBoundApiKeyMachineId,
  handleForgeStoreError,
  parsePagination,
  validateJobCreateBody,
  validateJobStatusFilter,
} from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'jobs:submit', 'jobs:worker'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  try {
    const boundMachineId = getBoundApiKeyMachineId(auth);
    const requestedMachine = url.searchParams.get('machine')?.trim() || undefined;
    if (boundMachineId !== null && requestedMachine !== undefined && requestedMachine !== boundMachineId) {
      const boundError = enforceMachineBoundApiKey(auth, requestedMachine);
      if (boundError) return boundError;
    }
    const status = validateJobStatusFilter(url.searchParams.get('status'));
    const priority = url.searchParams.get('priority') ?? undefined;
    const machine = boundMachineId ?? requestedMachine;
    const type = url.searchParams.get('type') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;
    const { page, limit } = parsePagination(url);

    const result = getForgeStore().listJobs({
      ...(status !== undefined ? { status } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(machine !== undefined ? { machine } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(q !== undefined ? { q } : {}),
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
    scopes: ['jobs:submit'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const input = validateJobCreateBody(parsed.body);
    const boundMachineId = getBoundApiKeyMachineId(auth);
    if (boundMachineId !== null && input.targetMachineId !== undefined && input.targetMachineId !== null) {
      const boundError = enforceMachineBoundApiKey(auth, input.targetMachineId);
      if (boundError) return boundError;
    }
    const effectiveInput = boundMachineId !== null ? { ...input, targetMachineId: boundMachineId } : input;
    const createdBy = auth.authMethod === 'session' ? `user:${auth.user.username}` : `key:${auth.apiKey.keyPrefix}`;
    const job = getForgeStore().enqueueJob(effectiveInput, createdBy);
    return json({ job }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
