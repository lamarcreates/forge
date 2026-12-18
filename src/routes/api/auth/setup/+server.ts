import { json, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';
import { authErrorResponse, noStoreHeaders, sessionMaxAgeSeconds } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import { handleAuthStoreError, readJsonBody } from '#lib/server/forge/http';
import { extractClientIp } from '#lib/server/forge/rate-limit';

export const POST: RequestHandler = async (event) => {
  const store = getAuthStore();
  await store.ensureEnvAdmin();
  if (store.hasUsers()) {
    return authErrorResponse(403, 'SETUP_ALREADY_COMPLETED', 'Initial setup has already been completed.');
  }

  const parsed = await readJsonBody(event.request);
  if (!parsed.ok) return parsed.response;

  const { username, email, password, displayName } = parsed.body;
  if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'username, email, and password are required.');
  }
  if (displayName !== undefined && typeof displayName !== 'string') {
    return authErrorResponse(400, 'INVALID_INPUT', 'displayName must be a string.');
  }

  try {
    const result = await store.bootstrapAdmin(
      {
        username,
        email,
        password,
        ...(displayName !== undefined ? { displayName } : {}),
      },
      {
        ipAddress: extractClientIp(event),
        userAgent: event.request.headers.get('user-agent'),
      },
    );

    event.cookies.set(sessionCookie, result.token, sessionCookieOptions(event.url, sessionMaxAgeSeconds()));
    return json({ user: result.user }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return handleAuthStoreError(error);
  }
};
