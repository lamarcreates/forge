import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { enforceMachineBoundApiKey, handleForgeStoreError, validateJobClaimBody } from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['jobs:worker'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const input = validateJobClaimBody(parsed.body);
    const boundError = enforceMachineBoundApiKey(auth, input.machineId);
    if (boundError) return boundError;

    const job = getForgeStore().claimJob(input);
    return json({ job }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
