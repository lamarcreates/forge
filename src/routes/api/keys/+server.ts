import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError, readJsonBody } from '#lib/server/forge/http';

export const GET: RequestHandler = ({ locals }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const store = getAuthStore();
  const keys =
    auth.authMethod === 'api_key' || auth.user.role === 'admin'
      ? store.listApiKeys()
      : store.listApiKeys({ createdByUserId: auth.user.id });

  return json({ keys }, { status: 200, headers: noStoreHeaders });
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const { name, scopes, machineId, expiresAt } = parsed.body;
  if (typeof name !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'name is required.');
  }
  if (!Array.isArray(scopes) || !scopes.every((scope): scope is string => typeof scope === 'string')) {
    return authErrorResponse(400, 'INVALID_INPUT', 'scopes must be a non-empty array of scope strings.');
  }
  if (machineId !== undefined && machineId !== null && typeof machineId !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'machineId must be a string or null.');
  }
  if (expiresAt !== undefined && expiresAt !== null && typeof expiresAt !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'expiresAt must be an ISO timestamp string or null.');
  }

  if (auth.authMethod === 'session' && auth.user.role !== 'admin' && scopes.includes('admin')) {
    return authErrorResponse(403, 'FORBIDDEN', 'Only admins can create API keys with the admin scope.');
  }

  try {
    const createdByUserId = auth.authMethod === 'session' ? auth.user.id : auth.apiKey.createdByUserId;
    const { apiKey, secretKey } = getAuthStore().createApiKey({
      name,
      scopes,
      machineId: machineId ?? null,
      expiresAt: expiresAt ?? null,
      createdByUserId,
    });

    return json(
      {
        id: apiKey.id,
        name: apiKey.name,
        keyPrefix: apiKey.keyPrefix,
        secretKey,
        scopes: apiKey.scopes,
        machineId: apiKey.machineId,
        createdAt: apiKey.createdAt,
        expiresAt: apiKey.expiresAt,
      },
      { status: 201, headers: noStoreHeaders },
    );
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
