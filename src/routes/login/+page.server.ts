import { fail, redirect, type Actions, type ServerLoad } from '@sveltejs/kit';
import {
  createSession,
  loginDestination,
  matchesPasscode,
  sessionCookie,
  sessionCookieOptions,
  sessionMaxAge,
} from '#lib/server/auth';
import { sessionMaxAgeSeconds } from '#lib/server/forge/auth-guard';
import { extractClientIp, loginRateLimiter } from '#lib/server/forge/rate-limit';

export const load: ServerLoad = ({ locals, url, platform }) => {
  if (platform?.env) {
    if (!locals.passcodeEnabled || locals.dashboardAuthenticated) {
      redirect(303, loginDestination(url.searchParams.get('next')));
    }
    return { mode: 'passcode' as const };
  }
  if (locals.setupRequired) {
    redirect(303, '/setup');
  }
  if (locals.dashboardAuthenticated) {
    redirect(303, loginDestination(url.searchParams.get('next')));
  }
  return { mode: 'forge' as const };
};

export const actions: Actions = {
  default: async (event) => {
    // Cloudflare hosted passcode mode.
    if (event.platform?.env) {
      const { dashboardPasscode } = await import('#hub');
      const passcode = dashboardPasscode(event);
      if (!passcode || passcode.length < 16) return fail(503, { message: 'Dashboard passcode is not configured.' });
      const limiter = event.platform.env.LOGIN_RATE_LIMITER;
      if (!limiter) return fail(503, { message: 'Sign in is temporarily unavailable.' });
      const { success } = await limiter.limit({ key: event.getClientAddress() });
      if (!success) return fail(429, { message: 'Too many attempts. Try again in a minute.' });
      const data = await event.request.formData();
      const candidate = data.get('passcode');
      if (typeof candidate !== 'string' || candidate.length > 1024 || !(await matchesPasscode(candidate, passcode))) {
        return fail(401, { message: 'Incorrect passcode.' });
      }
      event.cookies.set(sessionCookie, await createSession(passcode), sessionCookieOptions(event.url, sessionMaxAge));
      redirect(303, loginDestination(event.url.searchParams.get('next')));
    }

    const data = await event.request.formData();
    const rawIdentifier = data.get('identifier');
    const rawPassword = data.get('password');
    const identifier = typeof rawIdentifier === 'string' ? rawIdentifier.trim() : '';
    const password = typeof rawPassword === 'string' ? rawPassword : '';

    const ip = extractClientIp(event);
    const limit = loginRateLimiter.checkLogin(ip, identifier);
    if (!limit.allowed) {
      // cache-control: private, no-store is already set by createDashboardHandle.
      event.setHeaders({
        'retry-after': String(limit.retryAfterSeconds),
      });
      return fail(429, {
        message: `Too many failed login attempts. Try again in ${limit.retryAfterSeconds}s.`,
        identifier,
      });
    }

    const { getAuthStore } = await import('#lib/server/forge/auth-store');
    const store = getAuthStore();
    await store.ensureEnvAdmin();
    const result = await store.authenticatePassword(identifier, password, {
      ipAddress: ip,
      userAgent: event.request.headers.get('user-agent'),
    });

    if (!result) {
      loginRateLimiter.recordLoginFailure(ip, identifier);
      return fail(401, {
        message: 'Invalid username/email or password.',
        identifier,
      });
    }

    loginRateLimiter.recordLoginSuccess(ip, identifier);
    event.cookies.set(sessionCookie, result.token, sessionCookieOptions(event.url, sessionMaxAgeSeconds()));
    redirect(303, loginDestination(event.url.searchParams.get('next')));
  },
};
