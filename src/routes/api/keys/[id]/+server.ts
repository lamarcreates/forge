import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError } from '#lib/server/forge/http';

export const DELETE: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const keyId = params.id;
  if (!keyId) {
    return authErrorResponse(400, 'INVALID_INPUT', 'API key ID is required.');
  }

  const actor =
    auth.authMethod === 'api_key'
      ? { userId: null, isAdmin: true }
      : { userId: auth.user.id, isAdmin: auth.user.role === 'admin' };

  try {
    getAuthStore().revokeApiKey(keyId, actor);
    return json({ revoked: true, id: keyId }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
