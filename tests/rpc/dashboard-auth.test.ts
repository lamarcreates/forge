import { expect, test } from 'bun:test';
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Layer } from 'effect';
import { createSession, sessionCookie, validSession } from '../../src/lib/server/auth';
import { dashboardPasscode, handleHubRequest, readPricingCatalog } from '../../src/lib/server/host/cloudflare';
import { makeHubWebHandler, sqlHubServices } from '../../src/lib/server/rpc/hub';

const passcode = 'test-only-dashboard-passcode';
const pairingSecret = 'test-only-collector-pairing-secret';
const message = (tag: string, payload: unknown = {}, id = '1') =>
  JSON.stringify({ _tag: 'Request', id, tag, payload: tag === 'GetDevices' ? null : payload, headers: [] }) + '\n';

test('Cloudflare forwarding separates signed-in dashboard reads from authenticated collector RPC', async () => {
  const hub = makeHubWebHandler(
    sqlHubServices(pairingSecret).pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))),
    { trustBrowser: false, autoRefreshPricing: false },
  );
  const platform = {
    env: {
      HUB: { fetch: (request: Request) => hub.handler(request) },
      TOKEN_TRACKER_DASHBOARD_PASSCODE: passcode,
      LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
    },
  };
  const request = async (body: string, cookie?: string, pathname = '/rpc') => {
    const authenticated = await validSession(cookie, passcode);
    return handleHubRequest({
      request: new Request(`https://dashboard.test${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/ndjson', cookie: `${sessionCookie}=${cookie ?? ''}` },
        body,
      }),
      platform,
      locals: { passcodeEnabled: true, dashboardAuthenticated: authenticated },
    });
  };
  const rpc = async (tag: string, payload: unknown = {}, cookie?: string) =>
    (await request(message(tag, payload), cookie)).text();
  const device = { id: 'laptop', name: 'Private laptop', platform: 'darwin' };
  try {
    // Missing bindings fail closed instead of making a public dashboard.
    expect(dashboardPasscode({})).toBe('');
    expect(dashboardPasscode({ platform })).toBe(passcode);
    expect(
      dashboardPasscode({
        platform: {
          env: {
            ...platform.env,
            FORGE_DASHBOARD_PASSCODE: 'forge-primary-passcode',
            TOKEN_TRACKER_DASHBOARD_PASSCODE: passcode,
          },
        },
      }),
    ).toBe('forge-primary-passcode');
    const registered = await rpc('RegisterDevice', { device, pairingSecret });
    const decoded: { exit?: { value?: { token?: string } } } = JSON.parse(registered.trim());
    const token = decoded.exit?.value?.token;
    expect(typeof token).toBe('string');
    expect(await rpc('SyncUsage', { deviceId: device.id, token, batch: { device, events: [] } })).toContain('accepted');
    expect(await rpc('GetPricingPolicy')).toContain('Unauthorized');
    const forgedProof = await request(
      JSON.stringify({
        _tag: 'Request',
        id: '1',
        tag: 'GetPricingPolicy',
        payload: {},
        headers: [
          ['x-forge-pricing-policy-access', ''],
          ['x-forge-pricing-access', ''],
          ['x-forge-collector-access', ''],
          ['x-token-tracker-pricing-policy-access', ''],
          ['x-token-tracker-collector-access', ''],
        ],
      }) + '\n',
    );
    expect(await forgedProof.text()).toContain('Unauthorized');
    expect(await rpc('GetPricingPolicy', { deviceId: device.id, token: 'wrong-token' })).toContain('Unauthorized');
    expect(await rpc('GetPricingPolicy', { deviceId: device.id, token })).toContain('catalog');
    expect(await rpc('GetPricingPolicy', { pairingSecret })).toContain('catalog');
    for (const tag of [
      'GetUsage',
      'GetSessionExport',
      'GetUsagePage',
      'GetUsagePageUpdate',
      'GetUsageView',
      'GetUsageViewUpdate',
      'GetUsageBucket',
      'GetUsageFilters',
      'GetUsageInfo',
      'GetHubInfo',
      'GetDevices',
      'GetPricing',
      'GetPricingCatalog',
      'GetUnresolvedPricing',
    ]) {
      const anonymous = await rpc(tag);
      expect(anonymous).not.toContain('Private laptop');
      expect(anonymous).not.toContain('totals');
      expect(anonymous).not.toContain('unresolved');
      expect(anonymous).toContain('Unknown');
    }
    const mixed = await request(message('GetPricingPolicy', { pairingSecret }) + message('GetDevices', {}, '2'));
    expect(await mixed.text()).not.toContain('Private laptop');
    for (const path of ['/%72pc', '/rpc/'])
      expect(await (await request(message('GetDevices'), undefined, path)).text()).not.toContain('Private laptop');
    const cookie = await createSession(passcode);
    expect(await rpc('GetDevices', {}, cookie)).toContain('Private laptop');
    expect(await rpc('GetSessionExport', {}, cookie)).toContain('sessions');
    expect(await rpc('GetUsage', {}, cookie)).toContain('totals');
    expect(await rpc('GetUsageView', { query: {}, page: 1 }, cookie)).toContain('filterCounts');
    expect(await rpc('GetUsageFilters', {}, cookie)).toContain('filterRevision');
    expect(await rpc('GetUsageBucket', { query: {}, bucket: '2026-10-01' }, cookie)).toContain('Success');
    expect(await rpc('GetPricing', {}, cookie)).toContain('unresolved');
    expect(await rpc('GetPricingCatalog', null, cookie)).toContain('secretRequired');
    const url = new URL('https://dashboard.test/settings/pricing');
    const ssrCatalog = (dashboardAuthenticated: boolean) =>
      readPricingCatalog({
        request: new Request(url),
        url,
        platform,
        locals: { passcodeEnabled: true, dashboardAuthenticated },
      });
    expect(ssrCatalog(false)).rejects.toThrow();
    expect((await ssrCatalog(true)).secretRequired).toBe(true);
    expect(await rpc('GetUnresolvedPricing', {}, cookie)).toContain('unresolved');
    expect(await rpc('GetDevices', {}, cookie + 'tampered')).not.toContain('Private laptop');
    expect(await rpc('SetPricingRule', { rule: { model: 'test', kind: 'free' }, adminSecret: '' }, cookie)).toContain(
      'Unauthorized',
    );
  } finally {
    await hub.dispose();
  }
});

test('collector-only requests cannot borrow a self-hosted browser pricing grant', async () => {
  const hub = makeHubWebHandler(
    sqlHubServices(pairingSecret).pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))),
    { trustBrowser: true, autoRefreshPricing: false },
  );
  const request = () =>
    new Request('https://dashboard.test/rpc', {
      method: 'POST',
      headers: { origin: 'https://dashboard.test', 'content-type': 'application/ndjson' },
      body: message('SetPricingRule', { rule: { model: 'test', kind: 'free' }, adminSecret: '' }),
    });
  try {
    expect(await (await hub.handler(request(), true)).text()).toContain('Unauthorized');
    expect(await (await hub.handler(request())).text()).toContain('rules');
  } finally {
    await hub.dispose();
  }
});

test('Forge DB auth isolates unauthenticated and API-key-only POST /rpc to CollectorRpc while browser sessions unlock UsageRpc', async () => {
  const hub = makeHubWebHandler(
    sqlHubServices(pairingSecret).pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))),
    { trustBrowser: true, autoRefreshPricing: false },
  );
  const { createDashboardHandle } = await import('../../src/lib/server/dashboard-handle');
  const { openAuthStore } = await import('../../src/lib/server/forge/auth-store');
  const store = openAuthStore({ databasePath: ':memory:' });
  const handle = createDashboardHandle({
    hasUsers: () => store.hasUsers(),
    validateSession: (token) => store.validateSession(token),
    authenticateApiKey: (key) => store.authenticateApiKey(key),
  });

  const rpcViaHandle = async (
    body: string,
    options: {
      cookie?: string;
      bearer?: string;
      origin?: string | null;
      secFetchSite?: string;
      contentType?: string;
    } = {},
  ) => {
    const headers = new Headers({
      'content-type': options.contentType ?? 'application/ndjson',
    });
    if (options.origin === undefined) headers.set('origin', 'http://127.0.0.1:8787');
    else if (options.origin !== null) headers.set('origin', options.origin);
    if (options.secFetchSite) headers.set('sec-fetch-site', options.secFetchSite);
    if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
    const req = new Request('http://127.0.0.1:8787/rpc', { method: 'POST', headers, body });
    const event = {
      request: req,
      url: new URL('http://127.0.0.1:8787/rpc'),
      route: { id: '/rpc' },
      locals: { passcodeEnabled: false, dashboardAuthenticated: false },
      cookies: { get: (name: string) => (name === sessionCookie ? options.cookie : undefined) },
      setHeaders: () => {},
    } as unknown as Parameters<typeof handle>[0]['event'];

    return handle({
      event,
      resolve: (ev) => hub.handler(ev.request, !ev.locals.dashboardAuthenticated),
    });
  };

  try {
    const boot = await store.bootstrapAdmin({
      username: 'admin',
      email: 'admin@forge.test',
      password: 'admin-password-123',
    });
    const { secretKey } = store.createApiKey({
      name: 'agent-key',
      scopes: ['admin'],
      createdByUserId: boot.user.id,
    });

    const device = { id: 'forge-box', name: 'Forge Private Box', platform: 'linux' };
    // Unauthenticated collector pairing & sync succeed via /collector (even without Origin).
    const registered = await (
      await rpcViaHandle(message('RegisterDevice', { device, pairingSecret }), { origin: null })
    ).text();
    const deviceToken = (JSON.parse(registered.trim()) as { exit?: { value?: { token?: string } } }).exit?.value?.token;
    expect(typeof deviceToken).toBe('string');
    expect(
      await (
        await rpcViaHandle(
          message('SyncUsage', { deviceId: device.id, token: deviceToken, batch: { device, events: [] } }),
          { origin: null },
        )
      ).text(),
    ).toContain('accepted');

    // Unauthenticated & API-key-only POST /rpc cannot read dashboard GetDevices or borrow browser pricing grant.
    expect(await (await rpcViaHandle(message('GetDevices'))).text()).not.toContain('Forge Private Box');
    expect(await (await rpcViaHandle(message('GetDevices'), { bearer: secretKey })).text()).not.toContain(
      'Forge Private Box',
    );
    expect(
      await (
        await rpcViaHandle(message('SetPricingRule', { rule: { model: 'test', kind: 'free' }, adminSecret: '' }), {
          bearer: secretKey,
        })
      ).text(),
    ).toContain('Unauthorized');

    // Cookie-authenticated POST /rpc with Sec-Fetch-Site: cross-site (no Origin) is rejected 403 + private, no-store.
    const crossSiteRpc = await rpcViaHandle(message('GetDevices'), {
      cookie: boot.token,
      origin: null,
      secFetchSite: 'cross-site',
    });
    expect(crossSiteRpc.status).toBe(403);
    expect(crossSiteRpc.headers.get('cache-control')).toBe('private, no-store');
    expect(await crossSiteRpc.text()).not.toContain('Forge Private Box');

    // Cookie-authenticated POST /rpc with form Content-Type and missing Origin is rejected 403 + private, no-store.
    for (const contentType of [
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=----forge',
      'text/plain; charset=utf-8',
    ]) {
      const formRpc = await rpcViaHandle(message('GetDevices'), {
        cookie: boot.token,
        origin: null,
        contentType,
      });
      expect(formRpc.status).toBe(403);
      expect(formRpc.headers.get('cache-control')).toBe('private, no-store');
      expect(await formRpc.text()).not.toContain('Forge Private Box');
    }

    // Authenticated browser session unlocks dashboard UsageRpc.
    expect(await (await rpcViaHandle(message('GetDevices'), { cookie: boot.token })).text()).toContain(
      'Forge Private Box',
    );
  } finally {
    store.close();
    await hub.dispose();
  }
});
