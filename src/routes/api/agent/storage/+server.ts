import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  handleForgeStoreError,
  validateRequiredString,
  validateStorageVolumesArray,
} from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['storage:write'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const machineId = validateRequiredString(parsed.body.machineId, 'machineId', 128);
    const boundError = enforceMachineBoundApiKey(auth, machineId);
    if (boundError) return boundError;

    const volumes = validateStorageVolumesArray(parsed.body.volumes, 'volumes');
    const result = getForgeStore().replaceMachineStorage(machineId, volumes);
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
