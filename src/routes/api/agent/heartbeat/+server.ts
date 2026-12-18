import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey, type ApiKeyScope } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { enforceMachineBoundApiKey, handleForgeStoreError, validateHeartbeatBody } from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, request }) => {
  const baseAuth = requireSessionOrApiKey(locals, {
    scopes: ['telemetry:write'],
    roles: ['admin', 'operator'],
  });
  if (!baseAuth.ok) return baseAuth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const requiredScopes: ApiKeyScope[] = ['telemetry:write'];
  if (parsed.body.storage !== undefined) requiredScopes.push('storage:write');
  if (parsed.body.workloads !== undefined) requiredScopes.push('workloads:write');

  const auth = requireSessionOrApiKey(locals, {
    scopes: requiredScopes,
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  try {
    const validated = validateHeartbeatBody(parsed.body);
    const boundError = enforceMachineBoundApiKey(auth, validated.machineId);
    if (boundError) return boundError;

    const result = getForgeStore().recordHeartbeat(validated);
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
