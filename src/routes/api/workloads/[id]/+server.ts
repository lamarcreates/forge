import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  getBoundApiKeyMachineId,
  handleForgeStoreError,
  validateWorkloadPatchBody,
} from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'workloads:write', 'telemetry:write'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Workload id is required.');

  try {
    const workload = getForgeStore().getWorkload(id);
    const boundError = enforceMachineBoundApiKey(auth, workload.machineId);
    if (boundError) return boundError;
    return json({ workload }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['workloads:write'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Workload id is required.');

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const patch = validateWorkloadPatchBody(parsed.body);
    const allowedMachineId = getBoundApiKeyMachineId(auth);
    const rejectMirroredJob = auth.authMethod === 'api_key' && !auth.apiKey.scopes.includes('admin');
    const workload = getForgeStore().updateWorkload(id, patch, undefined, {
      allowedMachineId,
      rejectMirroredJob,
    });
    return json({ workload }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
