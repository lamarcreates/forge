import { afterEach, expect, test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionCookie } from '../../src/lib/server/auth';
import { createDashboardHandle, type ForgeAuthProvider } from '../../src/lib/server/dashboard-handle';
import {
  ALL_API_KEY_SCOPES,
  requireRole,
  requireSessionOrApiKey,
  requireUser,
} from '../../src/lib/server/forge/auth-guard';
import { closeAuthStore, openAuthStore, type AuthStore } from '../../src/lib/server/forge/auth-store';
import { loginRateLimiter } from '../../src/lib/server/forge/rate-limit';
import { POST as loginApiPost } from '../../src/routes/api/auth/login/+server';
import { POST as logoutApiPost } from '../../src/routes/api/auth/logout/+server';
import { GET as meGet, PATCH as mePatch } from '../../src/routes/api/auth/me/+server';
import { POST as passwordPost } from '../../src/routes/api/auth/password/+server';
import { GET as sessionsGet } from '../../src/routes/api/auth/sessions/+server';
import { DELETE as sessionDelete } from '../../src/routes/api/auth/sessions/[id]/+server';
import { POST as setupApiPost } from '../../src/routes/api/auth/setup/+server';
import { GET as usersGet, POST as usersPost } from '../../src/routes/api/auth/users/+server';
import { DELETE as userDelete, PATCH as userPatch } from '../../src/routes/api/auth/users/[id]/+server';
import { GET as keysGet, POST as keysPost } from '../../src/routes/api/keys/+server';
import { DELETE as keyDelete } from '../../src/routes/api/keys/[id]/+server';
import { actions as loginPageActions } from '../../src/routes/login/+page.server';
import { actions as setupPageActions } from '../../src/routes/setup/+page.server';

const tempDirs: string[] = [];
const originalForgeDataDir = process.env.FORGE_DATA_DIR;

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-auth-routes-'));
  tempDirs.push(dir);
  return dir;
};

const makeProvider = (store: AuthStore): ForgeAuthProvider => ({
  hasUsers: () => store.hasUsers(),
  validateSession: (token) => store.validateSession(token),
  authenticateApiKey: (key) => store.authenticateApiKey(key),
});

const runHandle = async (
  handle: ReturnType<typeof createDashboardHandle>,
  options: {
    url: string;
    routeId?: string | null;
    method?: string;
    headers?: Record<string, string>;
    cookie?: string;
    resolveResponse?: () => Response;
  },
) => {
  const headers = new Headers(options.headers);
  const request = new Request(options.url, { method: options.method ?? 'GET', headers });
  const responseHeaders: Record<string, string> = {};
  const locals: App.Locals = { passcodeEnabled: false, dashboardAuthenticated: false };
  const event = {
    request,
    url: new URL(options.url),
    route: { id: options.routeId ?? new URL(options.url).pathname },
    locals,
    cookies: {
      get: (name: string) => (name === sessionCookie ? options.cookie : undefined),
    },
    setHeaders: (next: Record<string, string>) => {
      Object.assign(responseHeaders, next);
    },
  } as unknown as RequestEvent;

  const response = await handle({
    event,
    resolve: async () =>
      options.resolveResponse?.() ?? new Response(JSON.stringify({ status: 'ok', devices: 2 }), { status: 200 }),
  });

  return { response, locals, responseHeaders };
};

afterEach(async () => {
  closeAuthStore();
  loginRateLimiter.clear();
  if (originalForgeDataDir === undefined) delete process.env.FORGE_DATA_DIR;
  else process.env.FORGE_DATA_DIR = originalForgeDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

test('mandatory Forge auth guard handles setup redirect, login redirect, health, Bearer auth, CSRF, and /rpc pass-through', async () => {
  const dir = await makeTempDir();
  const store = openAuthStore({ dataDirectory: dir });
  const handle = createDashboardHandle(makeProvider(store));

  try {
    // 0 users -> UI GET redirects 303 to /setup with private, no-store.
    const zeroUserRoot = await runHandle(handle, { url: 'http://127.0.0.1:8787/' });
    expect(zeroUserRoot.response.status).toBe(303);
    expect(zeroUserRoot.response.headers.get('location')).toBe('/setup');
    expect(zeroUserRoot.response.headers.get('cache-control')).toBe('private, no-store');

    // 0 users -> unauthenticated GET /api/health still returns minimal 200 { status: 'ok' } with no-store.
    const unauthHealth0 = await runHandle(handle, { url: 'http://127.0.0.1:8787/api/health' });
    expect(unauthHealth0.response.status).toBe(200);
    expect(unauthHealth0.response.headers.get('cache-control')).toBe('private, no-store');
    expect(await unauthHealth0.response.json()).toEqual({ status: 'ok' });

    // 0 users -> unauthenticated /api/* returns 401 JSON.
    const unauthApi = await runHandle(handle, { url: 'http://127.0.0.1:8787/api/machines' });
    expect(unauthApi.response.status).toBe(401);
    expect(unauthApi.response.headers.get('cache-control')).toBe('private, no-store');
    expect(await unauthApi.response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });

    // Bootstrap first admin user.
    const boot = await store.bootstrapAdmin({
      username: 'admin',
      email: 'admin@forge.test',
      password: 'admin-password-123',
    });

    // >=1 users -> unauthenticated UI GET redirects 303 to /login?next=...
    const unauthTokens = await runHandle(handle, { url: 'http://127.0.0.1:8787/tokens?range=7d' });
    expect(unauthTokens.response.status).toBe(303);
    expect(unauthTokens.response.headers.get('location')).toBe('/login?next=%2Ftokens%3Frange%3D7d');
    expect(unauthTokens.response.headers.get('cache-control')).toBe('private, no-store');

    // Valid session unlocks UI and full /api/health.
    const authRoot = await runHandle(handle, { url: 'http://127.0.0.1:8787/', cookie: boot.token });
    expect(authRoot.response.status).toBe(200);
    expect(authRoot.locals.dashboardAuthenticated).toBe(true);
    expect(authRoot.locals.user?.username).toBe('admin');

    const authHealth = await runHandle(handle, { url: 'http://127.0.0.1:8787/api/health', cookie: boot.token });
    expect(authHealth.response.status).toBe(200);
    expect(await authHealth.response.json()).toEqual({ status: 'ok', devices: 2 });

    // Valid Bearer API key authenticates /api/* without setting dashboardAuthenticated=true, and works without Origin.
    const { secretKey, apiKey } = store.createApiKey({
      name: 'agent-1',
      scopes: ['telemetry:write'],
      createdByUserId: boot.user.id,
    });

    const bearerPost = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/agent/heartbeat',
      method: 'POST',
      headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/json' },
    });
    expect(bearerPost.response.status).toBe(200);
    expect(bearerPost.locals.authMethod).toBe('api_key');
    expect(bearerPost.locals.apiKey?.id).toBe(apiKey.id);
    expect(bearerPost.locals.dashboardAuthenticated).toBe(false);

    // Invalid Bearer token fails closed 401 even if a valid session cookie is also attached.
    const invalidBearer = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/keys',
      cookie: boot.token,
      headers: { authorization: 'Bearer frg_live_invalid_token_value_1234567890' },
    });
    expect(invalidBearer.response.status).toBe(401);

    // API-key-only POST /rpc passes through with dashboardAuthenticated=false so Bun host routes strictly to /collector.
    const rpcWithKey = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/rpc',
      routeId: '/rpc',
      method: 'POST',
      headers: { authorization: `Bearer ${secretKey}` },
    });
    expect(rpcWithKey.response.status).toBe(200);
    expect(rpcWithKey.locals.dashboardAuthenticated).toBe(false);

    // CSRF checks on form routes (/login, /setup, /logout) require exact Origin.
    for (const path of ['/login', '/setup', '/logout']) {
      const missingOrigin = await runHandle(handle, {
        url: `http://127.0.0.1:8787${path}`,
        routeId: path,
        method: 'POST',
      });
      expect(missingOrigin.response.status).toBe(403);

      const wrongOrigin = await runHandle(handle, {
        url: `http://127.0.0.1:8787${path}`,
        routeId: path,
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      });
      expect(wrongOrigin.response.status).toBe(403);

      const sameOrigin = await runHandle(handle, {
        url: `http://127.0.0.1:8787${path}`,
        routeId: path,
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:8787' },
      });
      expect(sameOrigin.response.status).toBe(200);
    }

    // CSRF checks on mutating /api/* reject cross-origin Origin, cross-site Sec-Fetch-Site, and cookie+form without Origin.
    const apiWrongOrigin = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/keys',
      method: 'POST',
      cookie: boot.token,
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    });
    expect(apiWrongOrigin.response.status).toBe(403);

    const apiCrossSite = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/keys',
      method: 'POST',
      cookie: boot.token,
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    });
    expect(apiCrossSite.response.status).toBe(403);

    const apiCookieFormNoOrigin = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/keys',
      method: 'POST',
      cookie: boot.token,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(apiCookieFormNoOrigin.response.status).toBe(403);

    const apiCookieJsonNoOrigin = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/keys',
      method: 'POST',
      cookie: boot.token,
      headers: { 'content-type': 'application/json' },
    });
    expect(apiCookieJsonNoOrigin.response.status).toBe(200);

    // Non-API, non-/rpc form routes (e.g. /settings/data) also require same-origin Origin and non-cross-site Sec-Fetch-Site.
    const settingsDataMissingOrigin = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/settings/data',
      routeId: '/settings/data',
      method: 'POST',
      cookie: boot.token,
    });
    expect(settingsDataMissingOrigin.response.status).toBe(403);
    expect(settingsDataMissingOrigin.response.headers.get('cache-control')).toBe('private, no-store');

    const settingsDataCrossSite = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/settings/data',
      routeId: '/settings/data',
      method: 'POST',
      cookie: boot.token,
      headers: { origin: 'http://127.0.0.1:8787', 'sec-fetch-site': 'cross-site' },
    });
    expect(settingsDataCrossSite.response.status).toBe(403);
    expect(settingsDataCrossSite.response.headers.get('cache-control')).toBe('private, no-store');

    // Cookie-authenticated POST /rpc rejects Sec-Fetch-Site: cross-site (without Origin) and cross-origin Origin.
    const rpcCrossSite = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/rpc',
      routeId: '/rpc',
      method: 'POST',
      cookie: boot.token,
      headers: { 'content-type': 'application/ndjson', 'sec-fetch-site': 'cross-site' },
    });
    expect(rpcCrossSite.response.status).toBe(403);
    expect(rpcCrossSite.response.headers.get('cache-control')).toBe('private, no-store');

    const rpcWrongOrigin = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/rpc',
      routeId: '/rpc',
      method: 'POST',
      cookie: boot.token,
      headers: { 'content-type': 'application/ndjson', origin: 'https://evil.example' },
    });
    expect(rpcWrongOrigin.response.status).toBe(403);
    expect(rpcWrongOrigin.response.headers.get('cache-control')).toBe('private, no-store');

    // Unauthenticated headless POST /rpc (collector) still passes through without Origin.
    const rpcHeadless = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/rpc',
      routeId: '/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/ndjson' },
    });
    expect(rpcHeadless.response.status).toBe(200);

    // Bodyless DELETE /api/* (Bearer and cookie) and POST /api/auth/logout without Origin/Content-Type succeed,
    // while Origin: null, wrong Origin, cross-site Sec-Fetch-Site, and cookie+form Content-Type fail with 403 + no-store.
    const adminKey = store.createApiKey({
      name: 'admin-automation',
      scopes: ['admin'],
      createdByUserId: boot.user.id,
    });
    for (const reqOpts of [
      {
        url: 'http://127.0.0.1:8787/api/keys/key-1',
        method: 'DELETE',
        headers: { authorization: `Bearer ${adminKey.secretKey}` },
      },
      { url: 'http://127.0.0.1:8787/api/keys/key-1', method: 'DELETE', cookie: boot.token },
      { url: 'http://127.0.0.1:8787/api/auth/users/user-1', method: 'DELETE', cookie: boot.token },
      { url: 'http://127.0.0.1:8787/api/auth/sessions/sess-1', method: 'DELETE', cookie: boot.token },
      { url: 'http://127.0.0.1:8787/api/auth/logout', method: 'POST', cookie: boot.token },
    ]) {
      const ok = await runHandle(handle, reqOpts);
      expect(ok.response.status).toBe(200);
    }

    for (const blockedOpts of [
      {
        url: 'http://127.0.0.1:8787/api/keys/key-1',
        method: 'DELETE',
        headers: { authorization: `Bearer ${adminKey.secretKey}`, origin: 'https://evil.example' },
      },
      {
        url: 'http://127.0.0.1:8787/api/keys/key-1',
        method: 'DELETE',
        cookie: boot.token,
        headers: { origin: 'null' },
      },
      {
        url: 'http://127.0.0.1:8787/api/auth/logout',
        method: 'POST',
        cookie: boot.token,
        headers: { 'sec-fetch-site': 'cross-site' },
      },
      {
        url: 'http://127.0.0.1:8787/api/keys',
        method: 'POST',
        cookie: boot.token,
        headers: { 'content-type': 'text/plain' },
      },
      {
        url: 'http://127.0.0.1:8787/api/keys',
        method: 'POST',
        cookie: boot.token,
        headers: { 'content-type': 'multipart/form-data; boundary=----abc' },
      },
    ]) {
      const blocked = await runHandle(handle, blockedOpts);
      expect(blocked.response.status).toBe(403);
      expect(blocked.response.headers.get('cache-control')).toBe('private, no-store');
      expect(((await blocked.response.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  } finally {
    store.close();
  }
});

test('auth-guard helpers enforce roles and all 7 API key scopes with 403 INSUFFICIENT_SCOPE', async () => {
  const unauth: App.Locals = { passcodeEnabled: true, dashboardAuthenticated: false };
  expect(requireUser(unauth).ok).toBe(false);
  expect(requireRole(unauth, ['admin']).ok).toBe(false);
  const unauthGuard = requireSessionOrApiKey(unauth, { scopes: ['telemetry:write'] });
  expect(unauthGuard.ok).toBe(false);
  if (!unauthGuard.ok) expect(unauthGuard.response.status).toBe(401);

  const viewerLocals: App.Locals = {
    passcodeEnabled: true,
    dashboardAuthenticated: true,
    user: {
      id: 'u-viewer',
      username: 'viewer',
      email: 'viewer@forge.test',
      displayName: 'Viewer',
      role: 'viewer',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
      disabledAt: null,
    },
    session: {
      id: 's-1',
      userId: 'u-viewer',
      createdAt: '2026-12-13T00:00:00.000Z',
      expiresAt: '2027-01-13T00:00:00.000Z',
      lastSeenAt: '2026-12-13T00:00:00.000Z',
      ipAddress: null,
      userAgent: null,
      revokedAt: null,
    },
  };
  expect(requireUser(viewerLocals).ok).toBe(true);
  const viewerAdminCheck = requireRole(viewerLocals, ['admin']);
  expect(viewerAdminCheck.ok).toBe(false);
  if (!viewerAdminCheck.ok) expect(viewerAdminCheck.response.status).toBe(403);

  const viewerWriteCheck = requireSessionOrApiKey(viewerLocals, { scopes: ['telemetry:write'] });
  expect(viewerWriteCheck.ok).toBe(false);
  if (!viewerWriteCheck.ok) expect(viewerWriteCheck.response.status).toBe(403);

  // Verify every single one of the 7 scopes individually and admin wildcard.
  expect(ALL_API_KEY_SCOPES.length).toBe(7);
  for (const scope of ALL_API_KEY_SCOPES) {
    const keyLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: false,
      authMethod: 'api_key',
      apiKey: {
        id: `k-${scope}`,
        name: `key-${scope}`,
        keyPrefix: 'frg_live_1234567',
        scopes: [scope],
        machineId: null,
        createdByUserId: null,
        createdAt: '2026-12-13T00:00:00.000Z',
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    };
    expect(requireSessionOrApiKey(keyLocals, { scopes: [scope] }).ok).toBe(true);
    if (scope !== 'admin') {
      const otherScope = scope === 'telemetry:write' ? 'jobs:worker' : 'telemetry:write';
      const denied = requireSessionOrApiKey(keyLocals, { scopes: [otherScope] });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.response.status).toBe(403);
        const body = (await denied.response.json()) as { error: { code: string; required: string } };
        expect(body.error.code).toBe('INSUFFICIENT_SCOPE');
        expect(body.error.required).toBe(otherScope);
      }
    } else {
      // Admin scope satisfies every other scope.
      for (const target of ALL_API_KEY_SCOPES) {
        expect(requireSessionOrApiKey(keyLocals, { scopes: [target] }).ok).toBe(true);
      }
    }
  }
});

test('Auth & API Key REST endpoints enforce full lifecycle, rate limit, RBAC, and scope checks', async () => {
  const dir = await makeTempDir();
  process.env.FORGE_DATA_DIR = dir;

  const cookieJar = new Map<string, string>();
  const makeCookies = () => ({
    get: (name: string) => cookieJar.get(name),
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  });

  // 1. POST /api/auth/setup creates admin & sets forge-session cookie.
  const setupRes = await setupApiPost({
    request: new Request('http://127.0.0.1:8787/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'boss',
        email: 'boss@forge.test',
        password: 'boss-password-123',
        displayName: 'Boss Admin',
      }),
    }),
    url: new URL('http://127.0.0.1:8787/api/auth/setup'),
    cookies: makeCookies(),
    getClientAddress: () => '127.0.0.1',
  } as unknown as Parameters<typeof setupApiPost>[0]);
  expect(setupRes.status).toBe(201);
  expect(setupRes.headers.get('cache-control')).toBe('private, no-store');
  const setupData = (await setupRes.json()) as { user: { id: string; role: string } };
  expect(setupData.user.role).toBe('admin');
  const firstToken = cookieJar.get(sessionCookie);
  expect(typeof firstToken).toBe('string');

  // Second setup returns 403 SETUP_ALREADY_COMPLETED (even with an empty body).
  const setupAgain = await setupApiPost({
    request: new Request('http://127.0.0.1:8787/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'hacker', email: 'h@forge.test', password: 'password-1234' }),
    }),
    url: new URL('http://127.0.0.1:8787/api/auth/setup'),
    cookies: makeCookies(),
    getClientAddress: () => '127.0.0.1',
  } as unknown as Parameters<typeof setupApiPost>[0]);
  expect(setupAgain.status).toBe(403);
  expect(((await setupAgain.json()) as { error: { code: string } }).error.code).toBe('SETUP_ALREADY_COMPLETED');

  const setupEmptyAgain = await setupApiPost({
    request: new Request('http://127.0.0.1:8787/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
    url: new URL('http://127.0.0.1:8787/api/auth/setup'),
    cookies: makeCookies(),
    getClientAddress: () => '127.0.0.1',
  } as unknown as Parameters<typeof setupApiPost>[0]);
  expect(setupEmptyAgain.status).toBe(403);
  expect(((await setupEmptyAgain.json()) as { error: { code: string } }).error.code).toBe('SETUP_ALREADY_COMPLETED');

  // 2. Rate limit on POST /api/auth/login returns 429 + Retry-After after 10 failures.
  for (let i = 0; i < 10; i++) {
    const failRes = await loginApiPost({
      request: new Request('http://127.0.0.1:8787/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'boss', password: 'wrong-password' }),
      }),
      url: new URL('http://127.0.0.1:8787/api/auth/login'),
      cookies: makeCookies(),
      getClientAddress: () => '10.20.30.40',
    } as unknown as Parameters<typeof loginApiPost>[0]);
    expect(failRes.status).toBe(401);
  }
  const limitedRes = await loginApiPost({
    request: new Request('http://127.0.0.1:8787/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'boss', password: 'boss-password-123' }),
    }),
    url: new URL('http://127.0.0.1:8787/api/auth/login'),
    cookies: makeCookies(),
    getClientAddress: () => '10.20.30.40',
  } as unknown as Parameters<typeof loginApiPost>[0]);
  expect(limitedRes.status).toBe(429);
  expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(limitedRes.headers.get('cache-control')).toBe('private, no-store');

  // Clean IP logs in cleanly via email.
  const loginRes = await loginApiPost({
    request: new Request('http://127.0.0.1:8787/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'boss@forge.test', password: 'boss-password-123' }),
    }),
    url: new URL('http://127.0.0.1:8787/api/auth/login'),
    cookies: makeCookies(),
    getClientAddress: () => '10.20.30.41',
  } as unknown as Parameters<typeof loginApiPost>[0]);
  expect(loginRes.status).toBe(200);
  const secondToken = cookieJar.get(sessionCookie);
  expect(secondToken).not.toBe(firstToken);

  // Build admin locals from active session.
  const store = openAuthStore({ dataDirectory: dir });
  try {
    const resolved = store.validateSession(secondToken);
    expect(resolved).not.toBeNull();
    const adminLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: true,
      user: resolved?.user ?? null,
      session: resolved?.session ?? null,
      authMethod: 'session',
    };

    // 3. GET/PATCH /api/auth/me, GET /api/auth/sessions, POST /api/auth/password, DELETE /api/auth/sessions/:id.
    const meRes = await meGet({ locals: adminLocals } as unknown as Parameters<typeof meGet>[0]);
    expect(meRes.status).toBe(200);
    const patchedMe = await mePatch({
      locals: adminLocals,
      request: new Request('http://127.0.0.1:8787/api/auth/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'Updated Boss' }),
      }),
    } as unknown as Parameters<typeof mePatch>[0]);
    expect(((await patchedMe.json()) as { user: { displayName: string } }).user.displayName).toBe('Updated Boss');

    const sessionsBefore = await sessionsGet({ locals: adminLocals } as unknown as Parameters<typeof sessionsGet>[0]);
    expect(((await sessionsBefore.json()) as { sessions: unknown[] }).sessions.length).toBe(2);

    const pwRes = await passwordPost({
      locals: adminLocals,
      request: new Request('http://127.0.0.1:8787/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'boss-password-123', newPassword: 'boss-password-456' }),
      }),
    } as unknown as Parameters<typeof passwordPost>[0]);
    expect(pwRes.status).toBe(200);
    expect(((await pwRes.json()) as { revokedSessions: number }).revokedSessions).toBe(1);

    const missingSessDel = await sessionDelete({
      locals: adminLocals,
      params: { id: 'nonexistent' },
      cookies: makeCookies(),
      url: new URL('http://127.0.0.1:8787/api/auth/sessions/nonexistent'),
    } as unknown as Parameters<typeof sessionDelete>[0]);
    expect(missingSessDel.status).toBe(404);

    // 4. Admin users CRUD + last-admin 400 + non-admin 403.
    const createOpRes = await usersPost({
      locals: adminLocals,
      request: new Request('http://127.0.0.1:8787/api/auth/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'opuser',
          email: 'op@forge.test',
          password: 'op-password-123',
          role: 'operator',
        }),
      }),
    } as unknown as Parameters<typeof usersPost>[0]);
    expect(createOpRes.status).toBe(201);
    const createdOp = ((await createOpRes.json()) as { user: { id: string; role: string } }).user;

    const listUsersRes = await usersGet({ locals: adminLocals } as unknown as Parameters<typeof usersGet>[0]);
    expect(((await listUsersRes.json()) as { users: unknown[] }).users.length).toBe(2);

    const lastAdminDemote = await userPatch({
      locals: adminLocals,
      params: { id: setupData.user.id },
      request: new Request(`http://127.0.0.1:8787/api/auth/users/${setupData.user.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'viewer' }),
      }),
    } as unknown as Parameters<typeof userPatch>[0]);
    expect(lastAdminDemote.status).toBe(400);
    expect(((await lastAdminDemote.json()) as { error: { code: string } }).error.code).toBe('LAST_ADMIN');

    const lastAdminDel = await userDelete({
      locals: adminLocals,
      params: { id: setupData.user.id },
    } as unknown as Parameters<typeof userDelete>[0]);
    expect(lastAdminDel.status).toBe(400);

    // 5. API keys POST contract, GET prefix-only, operator cannot grant admin scope, DELETE revokes immediately.
    const keyRes = await keysPost({
      locals: adminLocals,
      request: new Request('http://127.0.0.1:8787/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'worker-box',
          scopes: ['telemetry:write', 'jobs:worker'],
          machineId: 'box-1',
        }),
      }),
    } as unknown as Parameters<typeof keysPost>[0]);
    expect(keyRes.status).toBe(201);
    const createdKey = (await keyRes.json()) as {
      id: string;
      name: string;
      keyPrefix: string;
      secretKey: string;
      scopes: string[];
      machineId: string | null;
      createdAt: string;
      expiresAt: string | null;
    };
    expect(createdKey.secretKey.startsWith('frg_live_')).toBe(true);
    expect(createdKey.keyPrefix).toBe(createdKey.secretKey.slice(0, 16));
    expect(createdKey.machineId).toBe('box-1');

    const keysListRes = await keysGet({ locals: adminLocals } as unknown as Parameters<typeof keysGet>[0]);
    expect(keysListRes.status).toBe(200);
    const listedKeys = ((await keysListRes.json()) as { keys: Record<string, unknown>[] }).keys;
    expect(listedKeys.length).toBe(1);
    expect(listedKeys[0]?.keyPrefix).toBe(createdKey.keyPrefix);
    expect(listedKeys[0]?.secretKey).toBeUndefined();
    expect(listedKeys[0]?.keyHash).toBeUndefined();

    // Non-admin Bearer key receives 403 INSUFFICIENT_SCOPE on /api/keys and /api/auth/users.
    const nonAdminKeyPrincipal = store.authenticateApiKey(createdKey.secretKey);
    expect(nonAdminKeyPrincipal).not.toBeNull();
    const keyLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: false,
      authMethod: 'api_key',
      apiKey: nonAdminKeyPrincipal,
    };
    const keyOnUsers = await usersGet({ locals: keyLocals } as unknown as Parameters<typeof usersGet>[0]);
    expect(keyOnUsers.status).toBe(403);
    expect(((await keyOnUsers.json()) as { error: { code: string; required: string } }).error).toMatchObject({
      code: 'INSUFFICIENT_SCOPE',
      required: 'admin',
    });

    // Operator cannot grant 'admin' scope.
    const opAuth = await store.authenticatePassword('opuser', 'op-password-123');
    const opLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: true,
      authMethod: 'session',
      user: opAuth?.user ?? null,
      session: opAuth?.session ?? null,
    };
    const opEscalate = await keysPost({
      locals: opLocals,
      request: new Request('http://127.0.0.1:8787/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'bad-key', scopes: ['admin'] }),
      }),
    } as unknown as Parameters<typeof keysPost>[0]);
    expect(opEscalate.status).toBe(403);

    // Revoke key immediately.
    const revokeRes = await keyDelete({
      locals: adminLocals,
      params: { id: createdKey.id },
    } as unknown as Parameters<typeof keyDelete>[0]);
    expect(revokeRes.status).toBe(200);
    expect(store.authenticateApiKey(createdKey.secretKey)).toBeNull();

    // Delete operator cleanly.
    const delOpRes = await userDelete({
      locals: adminLocals,
      params: { id: createdOp.id },
    } as unknown as Parameters<typeof userDelete>[0]);
    expect(delOpRes.status).toBe(200);

    // 6. POST /api/auth/logout revokes session and clears cookie.
    const logoutRes = await logoutApiPost({
      cookies: makeCookies(),
      url: new URL('http://127.0.0.1:8787/api/auth/logout'),
    } as unknown as Parameters<typeof logoutApiPost>[0]);
    expect(logoutRes.status).toBe(200);
    expect(cookieJar.has(sessionCookie)).toBe(false);
    expect(store.validateSession(secondToken)).toBeNull();
  } finally {
    store.close();
  }
});

test('Rate-limited /login form action returns 429 + Retry-After without throwing header_already_set', async () => {
  const dir = await makeTempDir();
  process.env.FORGE_DATA_DIR = dir;
  const store = openAuthStore({ dataDirectory: dir });
  try {
    await store.bootstrapAdmin({
      username: 'formboss',
      email: 'formboss@forge.test',
      password: 'formboss-password-123',
    });
  } finally {
    store.close();
  }

  const submitFormLogin = async (password: string) => {
    const setHeadersMap = new Map<string, string>();
    // Simulate createDashboardHandle having already set cache-control: private, no-store,
    // and SvelteKit throwing header_already_set if any header key is set a second time.
    const strictSetHeaders = (headers: Record<string, string>) => {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (setHeadersMap.has(lower)) {
          throw new Error(`header_already_set: \`${lower}\` header is already set`);
        }
        setHeadersMap.set(lower, value);
      }
    };
    strictSetHeaders({ 'cache-control': 'private, no-store' });

    const body = new URLSearchParams({ identifier: 'formboss', password });
    const result = await loginPageActions.default({
      request: new Request('http://127.0.0.1:8787/login', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:8787',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
      }),
      url: new URL('http://127.0.0.1:8787/login'),
      cookies: {
        get: () => undefined,
        set: () => {},
        delete: () => {},
      },
      getClientAddress: () => '10.99.88.77',
      setHeaders: strictSetHeaders,
    } as unknown as Parameters<NonNullable<typeof loginPageActions.default>>[0]);

    return { result, headers: setHeadersMap };
  };

  for (let i = 0; i < 10; i++) {
    const attempt = await submitFormLogin(`wrong-password-${i}`);
    expect((attempt.result as { status?: number })?.status).toBe(401);
  }

  const rateLimited = await submitFormLogin('formboss-password-123');
  expect((rateLimited.result as { status?: number })?.status).toBe(429);
  expect(rateLimited.headers.get('cache-control')).toBe('private, no-store');
  expect(Number(rateLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
});

test('POST /setup form action returns 403 immediately after setup completes even on empty or mismatched form input', async () => {
  const dir = await makeTempDir();
  process.env.FORGE_DATA_DIR = dir;
  const store = openAuthStore({ dataDirectory: dir });
  try {
    await store.bootstrapAdmin({
      username: 'setupadmin',
      email: 'setupadmin@forge.test',
      password: 'setupadmin-password-123',
    });
  } finally {
    store.close();
  }

  for (const fields of [
    new URLSearchParams(),
    new URLSearchParams({
      username: 'second',
      email: 'second@forge.test',
      password: 'password-123',
      confirmPassword: 'different-password',
    }),
  ]) {
    const result = await setupPageActions.default({
      request: new Request('http://127.0.0.1:8787/setup', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:8787',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: fields,
      }),
      url: new URL('http://127.0.0.1:8787/setup'),
      cookies: {
        get: () => undefined,
        set: () => {},
        delete: () => {},
      },
      getClientAddress: () => '127.0.0.1',
    } as unknown as Parameters<NonNullable<typeof setupPageActions.default>>[0]);

    expect((result as { status?: number; data?: { message?: string } })?.status).toBe(403);
    expect((result as { data?: { message?: string } })?.data?.message).toBe(
      'Initial setup has already been completed.',
    );
  }
});

test('DELETE /api/keys/:id returns 403 FORBIDDEN for viewer on both existing and non-existent IDs without revoking keys', async () => {
  const dir = await makeTempDir();
  process.env.FORGE_DATA_DIR = dir;
  const store = openAuthStore({ dataDirectory: dir });
  try {
    const admin = await store.bootstrapAdmin({
      username: 'keyadmin',
      email: 'keyadmin@forge.test',
      password: 'keyadmin-password-123',
    });
    const viewerUser = await store.createUser({
      username: 'keyviewer',
      email: 'keyviewer@forge.test',
      password: 'keyviewer-password-123',
      role: 'viewer',
    });
    const viewerAuth = await store.authenticatePassword('keyviewer', 'keyviewer-password-123');
    expect(viewerAuth).not.toBeNull();

    const created = store.createApiKey({
      name: 'agent-key',
      scopes: ['telemetry:write'],
      createdByUserId: admin.user.id,
    });
    // Also test a key previously owned by the user before demotion to viewer
    const ownKey = store.createApiKey({
      name: 'demoted-viewer-key',
      scopes: ['telemetry:write'],
      createdByUserId: viewerUser.id,
    });

    const viewerLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: true,
      authMethod: 'session',
      user: viewerAuth?.user ?? null,
      session: viewerAuth?.session ?? null,
    };

    for (const targetId of [created.apiKey.id, ownKey.apiKey.id, '00000000-0000-4000-8000-000000000000']) {
      const res = await keyDelete({
        locals: viewerLocals,
        params: { id: targetId },
      } as unknown as Parameters<typeof keyDelete>[0]);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }

    // Admin's key remains active and authenticable; viewer's unrevoked row is untouched by DELETE (403)
    // yet blocked at authentication time because its creator is a read-only viewer (C1-1 defense-in-depth).
    expect(store.authenticateApiKey(created.secretKey)).not.toBeNull();
    expect(store.listApiKeys().find((k) => k.id === ownKey.apiKey.id)?.revokedAt).toBeNull();
    expect(store.authenticateApiKey(ownKey.secretKey)).toBeNull();
  } finally {
    store.close();
  }
});

test('Demoting admin/operator revokes disallowed API keys and authenticateApiKey enforces creator role bounds (C1-1)', async () => {
  const dir = await makeTempDir();
  process.env.FORGE_DATA_DIR = dir;
  const store = openAuthStore({ dataDirectory: dir });
  try {
    const primaryAdmin = await store.bootstrapAdmin({
      username: 'primaryadmin',
      email: 'primary@forge.test',
      password: 'primary-password-123',
    });
    const adminToViewer = await store.createUser({
      username: 'demote_a2v',
      email: 'a2v@forge.test',
      password: 'a2v-password-123',
      role: 'admin',
    });
    const adminToOperator = await store.createUser({
      username: 'demote_a2o',
      email: 'a2o@forge.test',
      password: 'a2o-password-123',
      role: 'admin',
    });
    const opToViewer = await store.createUser({
      username: 'demote_o2v',
      email: 'o2v@forge.test',
      password: 'o2v-password-123',
      role: 'operator',
    });

    const primaryLocals: App.Locals = {
      passcodeEnabled: true,
      dashboardAuthenticated: true,
      authMethod: 'session',
      user: primaryAdmin.user,
      session: primaryAdmin.session,
    };

    const a2vKey = store.createApiKey({
      name: 'a2v-admin-key',
      scopes: ['admin'],
      createdByUserId: adminToViewer.id,
    });
    const a2oAdminKey = store.createApiKey({
      name: 'a2o-admin-key',
      scopes: ['admin', 'jobs:submit'],
      createdByUserId: adminToOperator.id,
    });
    const a2oSubmitKey = store.createApiKey({
      name: 'a2o-submit-key',
      scopes: ['jobs:submit'],
      createdByUserId: adminToOperator.id,
    });
    const o2vSubmitKey = store.createApiKey({
      name: 'o2v-submit-key',
      scopes: ['jobs:submit'],
      createdByUserId: opToViewer.id,
    });
    const systemOrphanKey = store.createApiKey({
      name: 'system-orphan-admin-key',
      scopes: ['admin'],
      createdByUserId: null,
    });

    // 1. Demote admin -> viewer: old admin key is revoked and cannot self-repromote (401 via handle).
    const demoteA2VRes = await userPatch({
      locals: primaryLocals,
      params: { id: adminToViewer.id },
      request: new Request(`http://127.0.0.1:8787/api/auth/users/${adminToViewer.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'viewer' }),
      }),
    } as unknown as Parameters<typeof userPatch>[0]);
    expect(demoteA2VRes.status).toBe(200);
    expect(store.listApiKeys().find((k) => k.id === a2vKey.apiKey.id)?.revokedAt).not.toBeNull();
    expect(store.authenticateApiKey(a2vKey.secretKey)).toBeNull();

    const handle = createDashboardHandle(makeProvider(store));
    const selfPromoteRes = await runHandle(handle, {
      url: `http://127.0.0.1:8787/api/auth/users/${adminToViewer.id}`,
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${a2vKey.secretKey}`,
        'content-type': 'application/json',
      },
      resolveResponse: () => new Response('should-not-reach', { status: 200 }),
    });
    expect(selfPromoteRes.response.status).toBe(401);
    expect(store.getUserById(adminToViewer.id)?.role).toBe('viewer');

    // 2. Demote admin -> operator: old admin-scoped key is revoked & rejected (401),
    // while non-admin jobs:submit key stays active and valid.
    const demoteA2ORes = await userPatch({
      locals: primaryLocals,
      params: { id: adminToOperator.id },
      request: new Request(`http://127.0.0.1:8787/api/auth/users/${adminToOperator.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'operator' }),
      }),
    } as unknown as Parameters<typeof userPatch>[0]);
    expect(demoteA2ORes.status).toBe(200);
    expect(store.listApiKeys().find((k) => k.id === a2oAdminKey.apiKey.id)?.revokedAt).not.toBeNull();
    expect(store.authenticateApiKey(a2oAdminKey.secretKey)).toBeNull();
    expect(store.listApiKeys().find((k) => k.id === a2oSubmitKey.apiKey.id)?.revokedAt).toBeNull();
    expect(store.authenticateApiKey(a2oSubmitKey.secretKey)?.id).toBe(a2oSubmitKey.apiKey.id);

    const a2oAdminBlockedRes = await runHandle(handle, {
      url: `http://127.0.0.1:8787/api/auth/users/${adminToOperator.id}`,
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${a2oAdminKey.secretKey}`,
        'content-type': 'application/json',
      },
      resolveResponse: () => new Response('should-not-reach', { status: 200 }),
    });
    expect(a2oAdminBlockedRes.response.status).toBe(401);

    const a2oSubmitAllowedRes = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/jobs',
      method: 'POST',
      headers: {
        authorization: `Bearer ${a2oSubmitKey.secretKey}`,
        'content-type': 'application/json',
      },
      resolveResponse: () => new Response('ok', { status: 201 }),
    });
    expect(a2oSubmitAllowedRes.response.status).toBe(201);

    // 3. Demote operator -> viewer: old jobs:submit key is revoked & rejected (401) on POST /api/jobs.
    const demoteO2VRes = await userPatch({
      locals: primaryLocals,
      params: { id: opToViewer.id },
      request: new Request(`http://127.0.0.1:8787/api/auth/users/${opToViewer.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'viewer' }),
      }),
    } as unknown as Parameters<typeof userPatch>[0]);
    expect(demoteO2VRes.status).toBe(200);
    expect(store.listApiKeys().find((k) => k.id === o2vSubmitKey.apiKey.id)?.revokedAt).not.toBeNull();
    expect(store.authenticateApiKey(o2vSubmitKey.secretKey)).toBeNull();

    const o2vJobBlockedRes = await runHandle(handle, {
      url: 'http://127.0.0.1:8787/api/jobs',
      method: 'POST',
      headers: {
        authorization: `Bearer ${o2vSubmitKey.secretKey}`,
        'content-type': 'application/json',
      },
      resolveResponse: () => new Response('should-not-reach', { status: 201 }),
    });
    expect(o2vJobBlockedRes.response.status).toBe(401);

    // 4. Defense-in-depth in authenticateApiKey: even if an unrevoked DB row exists for a viewer
    // or an admin-scoped row exists for an operator, authenticateApiKey still rejects it.
    const unrevokedViewerRow = store.createApiKey({
      name: 'rogue-viewer-row',
      scopes: ['jobs:submit'],
      createdByUserId: opToViewer.id,
    });
    const unrevokedOpAdminRow = store.createApiKey({
      name: 'rogue-op-admin-row',
      scopes: ['admin'],
      createdByUserId: adminToOperator.id,
    });
    expect(store.authenticateApiKey(unrevokedViewerRow.secretKey)).toBeNull();
    expect(store.authenticateApiKey(unrevokedOpAdminRow.secretKey)).toBeNull();

    // 5. Orphaned/system keys (createdByUserId === null) continue working normally.
    expect(store.authenticateApiKey(systemOrphanKey.secretKey)?.id).toBe(systemOrphanKey.apiKey.id);
  } finally {
    store.close();
  }
});
