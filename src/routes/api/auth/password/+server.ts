import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireUser } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError, readJsonBody } from '#lib/server/forge/http';

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireUser(locals);
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  const { currentPassword, newPassword } = parsed.body;
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'currentPassword and newPassword are required.');
  }

  try {
    const result = await getAuthStore().changePassword(auth.user.id, currentPassword, newPassword, auth.session.id);
    return json({ ok: true, revokedSessions: result.revokedSessions }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
