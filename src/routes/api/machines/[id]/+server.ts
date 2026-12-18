import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  handleForgeStoreError,
  validateMachineHistoryWindow,
  validateMachinePatchBody,
} from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, params, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'telemetry:write', 'workloads:write', 'storage:write', 'jobs:worker', 'jobs:submit'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Machine id is required.');

  const boundError = enforceMachineBoundApiKey(auth, id);
  if (boundError) return boundError;

  try {
    const window = validateMachineHistoryWindow(url.searchParams.get('window'));
    const detail = getForgeStore().getMachineDetail(id, window);
    return json(detail, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Machine id is required.');

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const patch = validateMachinePatchBody(parsed.body);
    const machine = getForgeStore().updateMachine(id, patch);
    return json({ machine }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const DELETE: RequestHandler = ({ locals, params, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Machine id is required.');

  const force = url.searchParams.get('force') === 'true';

  try {
    const result = getForgeStore().deleteMachine(id, { force });
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
