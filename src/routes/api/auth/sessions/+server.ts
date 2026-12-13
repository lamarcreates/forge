import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireUser } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';

export const GET: RequestHandler = ({ locals }) => {
  const auth = requireUser(locals);
  if (!auth.ok) return auth.response;

  const sessions = getAuthStore().listUserSessions(auth.user.id);
  return json({ sessions, currentSessionId: auth.session.id }, { status: 200, headers: noStoreHeaders });
};
