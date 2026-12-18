import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { getBoundApiKeyMachineId, handleForgeStoreError, validateJobHeartbeatBody } from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['jobs:worker'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Job id is required.');

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const input = validateJobHeartbeatBody(parsed.body);
    const job = getForgeStore().heartbeatJob(id, input, undefined, {
      allowedMachineId: getBoundApiKeyMachineId(auth),
    });
    return json({ job }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
