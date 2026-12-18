import { json, type RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { loginDestination, parseBearerToken, sessionCookie, validSession } from '#lib/server/auth';
import { compressPricingPage } from '#lib/server/rpc/compression';
import type { ForgeApiKeyPrincipal, ForgeAuthSession, ForgeAuthUser } from '../../app';

export const noStoreHeaders = { 'cache-control': 'private, no-store' } as const;

export interface ForgeAuthProvider {
  readonly ensureReady?: (() => Promise<void> | void) | undefined;
  readonly hasUsers: () => boolean;
  readonly validateSession: (
    rawToken: string | undefined,
  ) => { readonly user: ForgeAuthUser; readonly session: ForgeAuthSession } | null;
  readonly authenticateApiKey: (rawKey: string | undefined) => ForgeApiKeyPrincipal | null;
}

export type DashboardAuthSource = ((event: RequestEvent) => string | null) | ForgeAuthProvider;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FORM_CONTENT_TYPES = new Set(['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']);
const PUBLIC_AUTH_PATHS = new Set([
  '/setup',
  '/api/auth/setup',
  '/login',
  '/api/auth/login',
  '/logout',
  '/api/auth/logout',
]);

const normalizePathname = (pathname: string): string => {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
};

const apiError = (status: number, code: string, message: string): Response =>
  json({ error: { code, message } }, { status, headers: noStoreHeaders });

const requestMediaType = (request: Request): string =>
  request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';

const enforceCsrf = (
  event: RequestEvent,
  options: { readonly isApiPath: boolean; readonly isRpcPath: boolean; readonly isCookieAuthenticated: boolean },
): Response | null => {
  if (!MUTATING_METHODS.has(event.request.method)) return null;

  const origin = event.request.headers.get('origin');
  const secFetchSite = event.request.headers.get('sec-fetch-site')?.toLowerCase();

  if (options.isApiPath) {
    if (origin !== null && origin !== event.url.origin) {
      return apiError(403, 'FORBIDDEN', 'Cross-origin requests are not allowed.');
    }
    if (secFetchSite === 'cross-site') {
      return apiError(403, 'FORBIDDEN', 'Cross-origin requests are not allowed.');
    }
    if (options.isCookieAuthenticated && origin === null && FORM_CONTENT_TYPES.has(requestMediaType(event.request))) {
      return apiError(403, 'FORBIDDEN', 'Cross-origin requests are not allowed.');
    }
    return null;
  }

  if (options.isRpcPath) {
    if (
      options.isCookieAuthenticated &&
      ((origin !== null && origin !== event.url.origin) ||
        secFetchSite === 'cross-site' ||
        (origin === null && FORM_CONTENT_TYPES.has(requestMediaType(event.request))))
    ) {
      return new Response('Cross-origin requests are not allowed.', { status: 403, headers: noStoreHeaders });
    }
    return null;
  }

  if (origin !== event.url.origin || secFetchSite === 'cross-site') {
    return new Response('Cross-origin requests are not allowed.', { status: 403, headers: noStoreHeaders });
  }

  return null;
};

const runLegacyPasscodeHandle = async (
  getPasscode: (event: RequestEvent) => string | null,
  event: RequestEvent,
  resolve: Parameters<Handle>[0]['resolve'],
): Promise<Response> => {
  const passcode = getPasscode(event);
  event.locals.passcodeEnabled = passcode !== null;
  event.locals.dashboardAuthenticated = false;
  const pathname = normalizePathname(event.url.pathname);
  const isApiPath = pathname === '/api' || pathname.startsWith('/api/');
  const isRpcPath = event.route.id === '/rpc' || pathname === '/rpc';

  if (passcode === null) {
    if (!isApiPath && !isRpcPath) {
      const csrfFailure = enforceCsrf(event, { isApiPath: false, isRpcPath: false, isCookieAuthenticated: false });
      if (csrfFailure) return csrfFailure;
    }
    const response = await resolve(event);
    // SSR includes thousands of model names. Compress only the canonical
    // private-network read; leave authenticated, reflected and error pages alone.
    return event.route.id === '/settings/pricing' &&
      event.request.method === 'GET' &&
      !event.url.search &&
      response.status === 200
      ? compressPricingPage(event.request, response)
      : response;
  }
  event.setHeaders(noStoreHeaders);
  // Cloudflare is never public by accident, even with a missing runtime binding.
  if (passcode.length < 16 || passcode.length > 1024)
    return new Response('Dashboard passcode is not configured.', { status: 503, headers: noStoreHeaders });
  event.locals.dashboardAuthenticated = await validSession(event.cookies.get(sessionCookie), passcode);
  if (event.locals.dashboardAuthenticated) event.locals.authMethod = 'passcode';
  if (event.url.pathname.startsWith('/_app/')) return resolve(event);

  const csrfFailure = enforceCsrf(event, {
    isApiPath,
    isRpcPath,
    isCookieAuthenticated: event.locals.dashboardAuthenticated,
  });
  if (csrfFailure) return csrfFailure;

  if (event.route.id === '/login' || event.route.id === '/logout') {
    return resolve(event);
  }
  // The host sends requests without a session to a separate collector RPC
  // group. It exposes authenticated uploads, never dashboard reads.
  if (isRpcPath) return resolve(event);
  // Package installers cannot send a dashboard session. The hub restricts
  // downloads to its explicit CLI artifact allowlist.
  if (event.route.id === '/downloads/[file]' && ['GET', 'HEAD'].includes(event.request.method)) return resolve(event);
  if (!event.locals.dashboardAuthenticated) {
    if (event.url.pathname === '/api/health') {
      const response = await resolve(event);
      return json({ status: response.ok ? 'ok' : 'unavailable' }, { status: response.status, headers: noStoreHeaders });
    }
    if (event.request.method !== 'GET' || event.url.pathname.startsWith('/api/'))
      return new Response('Sign in to access the dashboard.', { status: 401, headers: noStoreHeaders });
    const nextPath = loginDestination(event.url.pathname + event.url.search);
    return new Response(null, {
      status: 303,
      headers: {
        ...noStoreHeaders,
        location: `/login?next=${encodeURIComponent(nextPath)}`,
      },
    });
  }
  return resolve(event);
};

const runForgeAuthHandle = async (
  provider: ForgeAuthProvider,
  event: RequestEvent,
  resolve: Parameters<Handle>[0]['resolve'],
): Promise<Response> => {
  event.locals.passcodeEnabled = true;
  event.locals.dashboardAuthenticated = false;
  event.locals.user = null;
  event.locals.session = null;
  event.locals.apiKey = null;
  event.locals.authMethod = null;
  event.locals.setupRequired = false;
  event.setHeaders(noStoreHeaders);

  const rawPathname = event.url.pathname;
  const pathname = normalizePathname(rawPathname);

  if (rawPathname.startsWith('/_app/') || pathname === '/favicon.svg') {
    return resolve(event);
  }

  await provider.ensureReady?.();
  const setupRequired = !provider.hasUsers();
  event.locals.setupRequired = setupRequired;

  const isApiPath = pathname === '/api' || pathname.startsWith('/api/');
  const isRpcPath = event.route.id === '/rpc' || pathname === '/rpc';
  const authHeader = event.request.headers.get('authorization');
  const hasBearerHeader = authHeader !== null && /^bearer\b/i.test(authHeader.trim());

  if (isApiPath && hasBearerHeader) {
    const bearer = parseBearerToken(authHeader);
    const apiKey = bearer ? provider.authenticateApiKey(bearer) : null;
    if (!apiKey) {
      return apiError(401, 'UNAUTHORIZED', 'Invalid or expired API key.');
    }
    event.locals.apiKey = apiKey;
    event.locals.authMethod = 'api_key';
  } else {
    const cookieToken = event.cookies.get(sessionCookie);
    if (cookieToken) {
      const resolved = provider.validateSession(cookieToken);
      if (resolved) {
        event.locals.user = resolved.user;
        event.locals.session = resolved.session;
        event.locals.authMethod = 'session';
        event.locals.dashboardAuthenticated = true;
      }
    }
  }

  const csrfFailure = enforceCsrf(event, {
    isApiPath,
    isRpcPath,
    isCookieAuthenticated: event.locals.authMethod === 'session' || event.locals.dashboardAuthenticated,
  });
  if (csrfFailure) return csrfFailure;

  // Collector RPC isolation: unauthenticated and API-key-only POST /rpc routes to /collector.
  if (isRpcPath) {
    return resolve(event);
  }

  // CLI installer artifacts remain publicly downloadable via GET/HEAD.
  if (
    (event.route.id === '/downloads/[file]' || pathname.startsWith('/downloads/')) &&
    (event.request.method === 'GET' || event.request.method === 'HEAD')
  ) {
    return resolve(event);
  }

  // Unauthenticated GET /api/health returns minimal status even before initial setup.
  if (pathname === '/api/health' && event.request.method === 'GET') {
    if (event.locals.dashboardAuthenticated || event.locals.apiKey) return resolve(event);
    const response = await resolve(event);
    return json({ status: response.ok ? 'ok' : 'unavailable' }, { status: response.status, headers: noStoreHeaders });
  }

  if (PUBLIC_AUTH_PATHS.has(pathname)) {
    return resolve(event);
  }

  if (isApiPath) {
    if (!event.locals.user && !event.locals.apiKey) {
      return apiError(401, 'UNAUTHORIZED', 'Authentication required.');
    }
    return resolve(event);
  }

  if (!event.locals.dashboardAuthenticated) {
    if (event.request.method !== 'GET') {
      return new Response('Sign in to access the dashboard.', { status: 401, headers: noStoreHeaders });
    }
    const nextPath = loginDestination(rawPathname + event.url.search);
    const location = setupRequired ? '/setup' : `/login?next=${encodeURIComponent(nextPath)}`;
    return new Response(null, {
      status: 303,
      headers: {
        ...noStoreHeaders,
        location,
      },
    });
  }

  return resolve(event);
};

export function createDashboardHandle(authSource: DashboardAuthSource): Handle {
  if (typeof authSource === 'function') {
    return ({ event, resolve }) => runLegacyPasscodeHandle(authSource, event, resolve);
  }
  return ({ event, resolve }) => runForgeAuthHandle(authSource, event, resolve);
}
