import { json, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';
import { noStoreHeaders } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';

export const POST: RequestHandler = ({ cookies, url }) => {
  const token = cookies.get(sessionCookie);
  if (token) {
    getAuthStore().revokeSessionByToken(token);
  }
  cookies.delete(sessionCookie, sessionCookieOptions(url));
  return json({ ok: true }, { status: 200, headers: noStoreHeaders });
};
