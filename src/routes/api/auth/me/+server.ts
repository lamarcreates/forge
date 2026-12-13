import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireUser } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError, readJsonBody } from '#lib/server/forge/http';

export const GET: RequestHandler = ({ locals }) => {
  const auth = requireUser(locals);
  if (!auth.ok) return auth.response;
  return json({ user: auth.user, session: auth.session }, { status: 200, headers: noStoreHeaders });
};

export const PATCH: RequestHandler = async ({ locals, request }) => {
  const auth = requireUser(locals);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const { displayName } = parsed.body;
  if (typeof displayName !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'displayName must be a string.');
  }

  try {
    const user = getAuthStore().updateUser(auth.user.id, { displayName });
    return json({ user }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
