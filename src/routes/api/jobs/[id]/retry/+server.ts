import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError } from '#lib/server/forge/validation';

export const POST: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Job id is required.');

  try {
    const actor = auth.authMethod === 'session' ? `user:${auth.user.username}` : `key:${auth.apiKey.keyPrefix}`;
    const job = getForgeStore().retryJob(id, actor);
    return json({ job }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
