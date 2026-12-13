import { json, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';
import { authErrorResponse, noStoreHeaders, sessionMaxAgeSeconds } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { readJsonBody } from '#lib/server/forge/http';
import { extractClientIp, loginRateLimiter } from '#lib/server/forge/rate-limit';

export const POST: RequestHandler = async (event) => {
  const parsed = await readJsonBody(event.request);
  if (!parsed.ok) return parsed.response;

  const rawIdentifier = parsed.body.identifier;
  const rawPassword = parsed.body.password;
  if (typeof rawIdentifier !== 'string' || typeof rawPassword !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'identifier and password are required.');
  }

  const identifier = rawIdentifier.trim();
  const ip = extractClientIp(event);
  const limit = loginRateLimiter.checkLogin(ip, identifier);
  if (!limit.allowed) {
    return authErrorResponse(
      429,
      'RATE_LIMITED',
      'Too many failed login attempts. Try again shortly.',
      { retryAfterSeconds: limit.retryAfterSeconds },
      { 'retry-after': String(limit.retryAfterSeconds) },
    );
  }

  const store = getAuthStore();
  await store.ensureEnvAdmin();
  const result = await store.authenticatePassword(identifier, rawPassword, {
    ipAddress: ip,
    userAgent: event.request.headers.get('user-agent'),
  });

  if (!result) {
    loginRateLimiter.recordLoginFailure(ip, identifier);
    return authErrorResponse(401, 'INVALID_CREDENTIALS', 'Invalid username/email or password.');
  }

  loginRateLimiter.recordLoginSuccess(ip, identifier);
  event.cookies.set(sessionCookie, result.token, sessionCookieOptions(event.url, sessionMaxAgeSeconds()));
  return json({ user: result.user }, { status: 200, headers: noStoreHeaders });
};
