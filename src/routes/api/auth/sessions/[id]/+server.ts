import { json, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';
import { authErrorResponse, noStoreHeaders, requireUser } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';

export const DELETE: RequestHandler = ({ locals, params, cookies, url }) => {
  const auth = requireUser(locals);
  if (!auth.ok) return auth.response;

  const sessionId = params.id;
  if (!sessionId) {
    return authErrorResponse(400, 'INVALID_INPUT', 'Session ID is required.');
  }

  const revoked = getAuthStore().revokeSessionById(sessionId, auth.user.id);
  if (!revoked) {
    return authErrorResponse(404, 'NOT_FOUND', 'Session not found.');
  }

  if (sessionId === auth.session.id) {
    cookies.delete(sessionCookie, sessionCookieOptions(url));
  }

  return json({ revoked: true, id: sessionId }, { status: 200, headers: noStoreHeaders });
};
