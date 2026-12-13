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

export const GET: RequestHandler = ({ locals }) => {
  const auth = requireSessionOrApiKey(locals, { scopes: ['admin'], roles: ['admin'] });
  if (!auth.ok) return auth.response;

  const users = getAuthStore().listUsers();
  return json({ users }, { status: 200, headers: noStoreHeaders });
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, { scopes: ['admin'], roles: ['admin'] });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const { username, email, password, displayName, role } = parsed.body;
  if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'username, email, and password are required.');
  }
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

  try {
    const user = await getAuthStore().createUser({
      username,
      email,
      password,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(parsedRole !== undefined ? { role: parsedRole } : {}),
    });
    return json({ user }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
