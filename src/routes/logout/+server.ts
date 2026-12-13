import { redirect, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';

export const POST: RequestHandler = async ({ cookies, url, platform }) => {
  const token = typeof cookies.get === 'function' ? cookies.get(sessionCookie) : undefined;
  if (token && !platform?.env) {
    const { getAuthStore } = await import('#lib/server/forge/auth-store');
    getAuthStore().revokeSessionByToken(token);
  }
  cookies.delete(sessionCookie, sessionCookieOptions(url));
  redirect(303, '/login');
};
