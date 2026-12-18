import { afterEach, describe, expect, test } from 'bun:test';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForgeAuthSession, ForgeAuthUser, ForgeUserRole } from '../../src/app';
import { makeDashboardClient, rpcClientLayer, UsageClient } from '../../src/lib/client/rpc';
import { allowDashboardBrowserAdmin } from '../../src/lib/server/auth';
import { disposeRpcServer, handleRpcRequest, LocalUsage, makeRpcWebHandler } from '../../src/lib/server/rpc/server';

const tempDirs: string[] = [];
const originalForgeDataDir = process.env.FORGE_DATA_DIR;
const originalOrigin = process.env.ORIGIN;

const makeSessionLocals = (role: ForgeUserRole | null): App.Locals => {
  if (role === null) {
    return {
      dashboardAuthenticated: true,
      passcodeEnabled: true,
      user: null,
      session: null,
      apiKey: null,
      authMethod: null,
    };
  }
  const now = new Date().toISOString();
  const user: ForgeAuthUser = {
    id: `user-${role}`,
    username: role,
    email: `${role}@forge.local`,
    displayName: role,
    role,
    disabledAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const session: ForgeAuthSession = {
    id: `sess-${role}`,
    userId: user.id,
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    revokedAt: null,
    lastSeenAt: now,
    ipAddress: '127.0.0.1',
    userAgent: 'bun:test',
  };
  return {
    dashboardAuthenticated: true,
    passcodeEnabled: false,
    user,
    session,
    apiKey: null,
    authMethod: 'session',
  };
};

afterEach(async () => {
  await disposeRpcServer();
  if (originalForgeDataDir === undefined) delete process.env.FORGE_DATA_DIR;
  else process.env.FORGE_DATA_DIR = originalForgeDataDir;
  if (originalOrigin === undefined) delete process.env.ORIGIN;
  else process.env.ORIGIN = originalOrigin;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Viewer RBAC enforcement on POST /rpc and browser admin gating (B1)', () => {
  test('allowDashboardBrowserAdmin denies viewer role and permits admin, operator, and legacy passcode sessions', () => {
    expect(allowDashboardBrowserAdmin(makeSessionLocals('viewer'))).toBe(false);
    expect(allowDashboardBrowserAdmin(makeSessionLocals('operator'))).toBe(true);
    expect(allowDashboardBrowserAdmin(makeSessionLocals('admin'))).toBe(true);
    expect(allowDashboardBrowserAdmin(makeSessionLocals(null))).toBe(true);
  });

  test('viewer session is rejected on all RPC admin mutations while read RPCs and operator/admin mutations succeed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forge-b1-rpc-rbac-'));
    tempDirs.push(directory);
    const pairingSecret = 'test-b1-viewer-rbac-pairing-secret';
    const localDevice = { id: 'hub-local', name: 'Hub', platform: 'linux' };
    const handler = makeRpcWebHandler(
      { dataDirectory: directory, pairingSecret },
      Layer.succeed(LocalUsage, {
        device: localDevice,
        collect: Effect.succeed({
          events: [],
          sources: [],
          warnings: [],
          pricingUpdatedAt: '2026-12-18T00:00:00.000Z',
        }),
      }),
    );

    const roleHeader = 'x-test-role';
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const rawRole = request.headers.get(roleHeader);
        const role: ForgeUserRole | null =
          rawRole === 'viewer' || rawRole === 'operator' || rawRole === 'admin' ? rawRole : null;
        return handler.handler(request, false, allowDashboardBrowserAdmin(makeSessionLocals(role)));
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const endpoint = `${origin}/rpc`;

    const makeRoleClient = (role: ForgeUserRole | 'legacy') =>
      makeDashboardClient(endpoint, {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('origin', origin);
          headers.set(roleHeader, role);
          return fetch(input, { ...init, headers });
        },
      });

    const collectorRuntime = ManagedRuntime.make(rpcClientLayer(endpoint));
    const viewerClient = makeRoleClient('viewer');
    const operatorClient = makeRoleClient('operator');
    const adminClient = makeRoleClient('admin');

    try {
      const registered = await collectorRuntime.runPromise(
        Effect.flatMap(UsageClient, (client) =>
          client.RegisterDevice({
            pairingSecret,
            device: { id: 'dev-victim-1', name: 'Victim Device', platform: 'linux' },
          }),
        ),
      );
      expect(registered.device.id).toBe('dev-victim-1');

      // Read RPCs succeed for viewer; GetAdminAccess and GetPricing report secretRequired: true
      expect((await viewerClient.getUsage()).totals.tokens).toBe(0);
      expect((await viewerClient.getDevices()).some((d) => d.id === 'dev-victim-1')).toBe(true);
      const viewerPricing = await viewerClient.getPricing();
      expect(viewerPricing.secretRequired).toBe(true);
      expect(await viewerClient.getAdminAccess()).toEqual({
        secretRequired: true,
        localDeviceId: localDevice.id,
      });

      // Every RPC admin mutation fails closed with Unauthorized for viewer
      const viewerMutations: Array<() => Promise<unknown>> = [
        () =>
          viewerClient.setPricingRule(
            {
              model: 'claude-viewer-hack',
              kind: 'rates',
              nickname: 'Hacked',
              rates: { inputPerMillion: 1, outputPerMillion: 2 },
            },
            '',
          ),
        () => viewerClient.deletePricingRule('claude-viewer-hack', ''),
        () => viewerClient.refreshPricing(''),
        () => viewerClient.renameDevice('dev-victim-1', 'HACKED-BY-VIEWER', ''),
        () => viewerClient.revokeDevice('dev-victim-1', ''),
        () => viewerClient.restoreDevice('dev-victim-1', ''),
      ];
      for (const mutate of viewerMutations) {
        let caught: unknown = null;
        try {
          await mutate();
        } catch (err) {
          caught = err;
        }
        expect(caught).not.toBeNull();
        expect(String(caught)).toMatch(/secret|unauthorized|denied|required/i);
      }

      // Victim device remained untouched
      const afterViewer = (await adminClient.getDevices()).find((d) => d.id === 'dev-victim-1');
      expect(afterViewer?.name).toBe('Victim Device');
      expect(afterViewer?.revokedAt).toBeNull();

      // Operator and admin sessions continue to succeed with browser admin proof
      expect(await operatorClient.getAdminAccess()).toEqual({
        secretRequired: false,
        localDeviceId: localDevice.id,
      });
      const renamed = await operatorClient.renameDevice('dev-victim-1', 'Operator Renamed', '');
      expect(renamed.name).toBe('Operator Renamed');

      const ruleSaved = await adminClient.setPricingRule(
        {
          model: 'claude-admin-test',
          kind: 'rates',
          nickname: 'Admin Test',
          rates: { inputPerMillion: 3, outputPerMillion: 15 },
        },
        '',
      );
      expect(ruleSaved.rules.some((r) => r.model === 'claude-admin-test')).toBe(true);
      const ruleDeleted = await adminClient.deletePricingRule('claude-admin-test', '');
      expect(ruleDeleted.rules.some((r) => r.model === 'claude-admin-test')).toBe(false);
    } finally {
      await viewerClient.dispose();
      await operatorClient.dispose();
      await adminClient.dispose();
      await collectorRuntime.dispose();
      await server.stop(true);
      await handler.dispose();
    }
  });

  test('handleRpcRequest threads allowBrowserAdmin flag end-to-end', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forge-b1-rpc-server-'));
    tempDirs.push(directory);
    process.env.FORGE_DATA_DIR = directory;
    process.env.ORIGIN = 'http://127.0.0.1:8787';

    const makeRpcPayload = (tag: string, payload: unknown = null) =>
      `${JSON.stringify({ _tag: 'Request', id: '1', tag, payload, headers: [] })}\n`;

    const viewerReq = new Request('http://127.0.0.1:8787/rpc', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:8787',
        'content-type': 'application/ndjson',
      },
      body: makeRpcPayload('GetAdminAccess'),
    });
    const viewerRes = await handleRpcRequest(viewerReq, false, allowDashboardBrowserAdmin(makeSessionLocals('viewer')));
    expect(viewerRes.status).toBe(200);
    expect(await viewerRes.text()).toContain('"secretRequired":true');

    const adminReq = new Request('http://127.0.0.1:8787/rpc', {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:8787',
        'content-type': 'application/ndjson',
      },
      body: makeRpcPayload('GetAdminAccess'),
    });
    const adminRes = await handleRpcRequest(adminReq, false, allowDashboardBrowserAdmin(makeSessionLocals('admin')));
    expect(adminRes.status).toBe(200);
    expect(await adminRes.text()).toContain('"secretRequired":false');
  });
});
