import { json, type RequestHandler } from '@sveltejs/kit';
import {
  authErrorResponse,
  isUserRole,
  noStoreHeaders,
  requireSessionOrApiKey,
  type UserRole,
} from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError, readJsonBody } from '#lib/server/forge/http';

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, { scopes: ['admin'], roles: ['admin'] });
  if (!auth.ok) return auth.response;

  const userId = params.id;
  if (!userId) {
    return authErrorResponse(400, 'INVALID_INPUT', 'User ID is required.');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const { displayName, role, disabled } = parsed.body;
  if (displayName !== undefined && typeof displayName !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'displayName must be a string.');
  }
  let parsedRole: UserRole | undefined;
  if (role !== undefined) {
    if (typeof role !== 'string' || !isUserRole(role)) {
      return authErrorResponse(400, 'INVALID_INPUT', 'role must be admin, operator, or viewer.');
    }
    parsedRole = role;
  }
  if (disabled !== undefined && typeof disabled !== 'boolean') {
    return authErrorResponse(400, 'INVALID_INPUT', 'disabled must be a boolean.');
  }

  try {
    const user = getAuthStore().updateUser(userId, {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(parsedRole !== undefined ? { role: parsedRole } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
    });
    return json({ user }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};

export const DELETE: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, { scopes: ['admin'], roles: ['admin'] });
  if (!auth.ok) return auth.response;

  const userId = params.id;
  if (!userId) {
    return authErrorResponse(400, 'INVALID_INPUT', 'User ID is required.');
  }

  try {
    getAuthStore().deleteUser(userId);
    return json({ deleted: true, id: userId }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
