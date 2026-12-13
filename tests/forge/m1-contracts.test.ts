import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { BunServices } from '@effect/platform-bun';
import { Effect, Result } from 'effect';
import type { RequestEvent } from '@sveltejs/kit';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  readDefaultRange,
  readHiddenProjects,
  saveDefaultRange,
  saveHiddenProjects,
} from '../../src/lib/client/dashboard-url';
import { createDashboardHandle } from '../../src/lib/server/dashboard-handle';
import { dashboardPasscode } from '../../src/lib/server/host/cloudflare';
import { forgeNodeAdapter } from '../../src/lib/server/node-adapter';
import { resolveConfiguredOrigin, resolveRequestOrigin } from '../../src/lib/server/origin';
import { noLocalUsage } from '../../src/lib/server/rpc/hub';
import { configDirectory } from '../../src/lib/server/rpc/identity';
import { dataDirectory, makeRpcWebHandler } from '../../src/lib/server/rpc/server';
import { traceSourceConfig } from '../../src/lib/server/traces/source';
import { readT3Metadata } from '../../src/lib/server/usage/t3';
import { releaseVersion } from '../../src/lib/shared/version';
import { applyThemePreference, readStoredTheme } from '../../src/lib/ui/atoms';
import { POST as logoutPost } from '../../src/routes/logout/+server';
import { GET as usageRedirect } from '../../src/routes/usage/+server';

const captureRedirect = async (url: string) => {
  try {
    await usageRedirect({ url: new URL(url) } as Parameters<typeof usageRedirect>[0]);
  } catch (thrown) {
    return thrown as { status?: number; location?: string };
  }
  throw new Error('Expected redirect to be thrown');
};

test('/usage permanently redirects (308) to /tokens preserving all query parameters', async () => {
  expect(await captureRedirect('https://forge.test/usage')).toEqual({
    status: 308,
    location: '/tokens',
  });
  expect(await captureRedirect('https://forge.test/usage?range=7d&split=models')).toEqual({
    status: 308,
    location: '/tokens?range=7d&split=models',
  });
  const complex = '?range=30d&models=claude-opus-4-6&projects=%5B%22a%2Cb%22%5D&tag=1&tag=2';
  expect(await captureRedirect(`https://forge.test/usage${complex}`)).toEqual({
    status: 308,
    location: `/tokens${complex}`,
  });
});

test('/downloads/[file] allows Forge and legacy artifacts, rejects unlisted/traversal paths, and prefers FORGE_DOWNLOAD_DIR', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-downloads-test-'));
  const dataDir = join(root, 'data');
  const primaryDir = join(root, 'primary');
  const legacyDir = join(root, 'legacy');
  const previousForge = process.env.FORGE_DOWNLOAD_DIR;
  const previousLegacy = process.env.TOKEN_TRACKER_DOWNLOAD_DIR;
  const handler = makeRpcWebHandler(
    { dataDirectory: dataDir, pairingSecret: 'forge-downloads-test-secret', autoRefreshPricing: false },
    noLocalUsage,
  );
  try {
    await mkdir(primaryDir, { recursive: true });
    await mkdir(legacyDir, { recursive: true });
    const forgeArtifacts = [
      `forge-${releaseVersion}.tgz`,
      'forge-linux-x64',
      'forge-linux-arm64',
      'forge-darwin-x64',
      'forge-darwin-arm64',
      'forge-windows-x64.exe',
      'forge-windows-arm64.exe',
    ];
    const legacyArtifacts = [
      'token-tracker-0.4.1.tgz',
      'token-tracker-linux-x64',
      'token-tracker-darwin-arm64',
      'token-tracker-windows-x64.exe',
    ];
    for (const name of [...forgeArtifacts, ...legacyArtifacts, 'secret.txt', 'forge-evil.sh']) {
      await writeFile(join(primaryDir, name), `primary:${name}`);
      await writeFile(join(legacyDir, name), `legacy:${name}`);
    }

    // FORGE_DOWNLOAD_DIR takes precedence over TOKEN_TRACKER_DOWNLOAD_DIR.
    process.env.FORGE_DOWNLOAD_DIR = primaryDir;
    process.env.TOKEN_TRACKER_DOWNLOAD_DIR = legacyDir;
    for (const name of [...forgeArtifacts, ...legacyArtifacts]) {
      const response = await handler.handler(new Request(`https://forge.test/downloads/${name}`));
      expect(response.status, name).toBe(200);
      expect(await response.text()).toBe(`primary:${name}`);
      expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${name}"`);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-type')).toBe(
        name.endsWith('.tgz') ? 'application/gzip' : 'application/octet-stream',
      );
    }

    // Unlisted and traversal paths are rejected.
    for (const badPath of [
      '/downloads/secret.txt',
      '/downloads/forge-evil.sh',
      '/downloads/token-tracker-9.9.9.tgz',
      '/downloads/..%2fsecret.txt',
      '/downloads/../etc/passwd',
    ]) {
      const response = await handler.handler(new Request(`https://forge.test${badPath}`));
      expect(response.status, badPath).toBe(404);
    }

    // Legacy TOKEN_TRACKER_DOWNLOAD_DIR fallback works when FORGE_DOWNLOAD_DIR is unset.
    delete process.env.FORGE_DOWNLOAD_DIR;
    const fallbackResponse = await handler.handler(new Request('https://forge.test/downloads/forge-linux-x64'));
    expect(fallbackResponse.status).toBe(200);
    expect(await fallbackResponse.text()).toBe('legacy:forge-linux-x64');

    // Relative download directories are rejected.
    process.env.FORGE_DOWNLOAD_DIR = './relative-downloads';
    const relativeResponse = await handler.handler(new Request('https://forge.test/downloads/forge-linux-x64'));
    expect(relativeResponse.status).toBe(404);
  } finally {
    if (previousForge === undefined) delete process.env.FORGE_DOWNLOAD_DIR;
    else process.env.FORGE_DOWNLOAD_DIR = previousForge;
    if (previousLegacy === undefined) delete process.env.TOKEN_TRACKER_DOWNLOAD_DIR;
    else process.env.TOKEN_TRACKER_DOWNLOAD_DIR = previousLegacy;
    await handler.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('FORGE_* environment variables take precedence over TOKEN_TRACKER_* fallbacks', () => {
  expect(dataDirectory({}, { XDG_DATA_HOME: '/xdg/data' })).toBe('/xdg/data/forge');
  expect(dataDirectory({}, { TOKEN_TRACKER_DATA_DIR: '/legacy/data' })).toBe('/legacy/data');
  expect(dataDirectory({}, { FORGE_DATA_DIR: '/forge/data', TOKEN_TRACKER_DATA_DIR: '/legacy/data' })).toBe(
    '/forge/data',
  );

  expect(configDirectory('linux', { XDG_CONFIG_HOME: '/xdg/cfg' }, '/home/u')).toBe('/xdg/cfg/forge');
  expect(configDirectory('linux', { TOKEN_TRACKER_CONFIG_DIR: '/legacy/cfg' }, '/home/u')).toBe('/legacy/cfg');
  expect(
    configDirectory('linux', { FORGE_CONFIG_DIR: '/forge/cfg', TOKEN_TRACKER_CONFIG_DIR: '/legacy/cfg' }, '/home/u'),
  ).toBe('/forge/cfg');

  const traces = traceSourceConfig('/tmp/forge', {
    FORGE_TRACES_URL: 'https://forge-ch.example.com',
    TOKEN_TRACKER_TRACES_URL: 'https://legacy-ch.example.com',
    FORGE_TRACES_USER: 'forge_reader',
    TOKEN_TRACKER_TRACES_USER: 'legacy_reader',
    FORGE_TRACES_SINCE: '2026-10-01T00:00:00Z',
    TOKEN_TRACKER_TRACES_SINCE: '2025-01-01T00:00:00Z',
    FORGE_TRACES_INTERVAL_MINUTES: '10',
    TOKEN_TRACKER_TRACES_INTERVAL_MINUTES: '30',
    FORGE_TRACES_PROJECTS: '/forge/projects.json',
    TOKEN_TRACKER_TRACES_PROJECTS: '/legacy/projects.json',
    FORGE_TRACES_PASSWORD_FILE: '/forge/pass',
    TOKEN_TRACKER_TRACES_PASSWORD_FILE: '/legacy/pass',
  });
  expect(Result.isSuccess(traces)).toBe(true);
  if (Result.isSuccess(traces)) {
    expect(traces.success).toEqual({
      url: 'https://forge-ch.example.com',
      user: 'forge_reader',
      passwordFile: '/forge/pass',
      since: '2026-10-01T00:00:00.000Z',
      intervalMs: 600_000,
      projectsFile: '/forge/projects.json',
      stateFile: '/tmp/forge/trace-source.json',
    });
  }

  const baseEnv = {
    HUB: { fetch: async () => new Response('ok') },
    LOGIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  expect(
    dashboardPasscode({ platform: { env: { ...baseEnv, TOKEN_TRACKER_DASHBOARD_PASSCODE: 'legacy-pass' } } }),
  ).toBe('legacy-pass');
  expect(
    dashboardPasscode({
      platform: {
        env: { ...baseEnv, FORGE_DASHBOARD_PASSCODE: 'forge-pass', TOKEN_TRACKER_DASHBOARD_PASSCODE: 'legacy-pass' },
      },
    }),
  ).toBe('forge-pass');
});

test('T3 metadata reads FORGE_T3_* with TOKEN_TRACKER_T3_* fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-t3-env-'));
  const forgeT3 = join(root, 'forge-t3');
  const legacyT3 = join(root, 'legacy-t3');
  const prevForgeDir = process.env.FORGE_T3_DATA_DIR;
  const prevLegacyDir = process.env.TOKEN_TRACKER_T3_DATA_DIR;
  const prevForgeUrl = process.env.FORGE_T3_URL;
  const prevLegacyUrl = process.env.TOKEN_TRACKER_T3_URL;
  const seedT3 = async (dir: string, envId: string, threadId: string, title: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'environment-id'), envId);
    const db = new Database(join(dir, 'statev2.sqlite'));
    try {
      db.exec(`
        CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, deleted_at TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, updated_at TEXT, payload_json TEXT);
      `);
      db.run('INSERT INTO projection_projects VALUES (?, ?, ?)', ['p1', 'Forge', '/work/forge']);
      db.run('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL, ?)', [
        threadId,
        'p1',
        title,
        JSON.stringify({ worktreePath: '/work/forge' }),
      ]);
      db.run('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)', [
        `pending:run:${threadId}`,
        threadId,
        '2026-10-01T00:00:00Z',
        JSON.stringify({ nativeThreadRef: { nativeId: 'sess-1', driver: 'claudeAgent', strength: 'strong' } }),
      ]);
    } finally {
      db.close();
    }
  };
  try {
    await seedT3(forgeT3, 'env-forge', 'thread-forge', 'Forge thread');
    await seedT3(legacyT3, 'env-legacy', 'thread-legacy', 'Legacy thread');

    process.env.FORGE_T3_DATA_DIR = forgeT3;
    process.env.TOKEN_TRACKER_T3_DATA_DIR = legacyT3;
    process.env.FORGE_T3_URL = 'https://t3.forge.example';
    process.env.TOKEN_TRACKER_T3_URL = 'https://t3.legacy.example';
    const primary = await Effect.runPromise(readT3Metadata({ home: root }).pipe(Effect.provide(BunServices.layer)));
    expect(primary.get('claude:sess-1')?.sessionTitle).toBe('Forge thread');
    expect(primary.get('claude:sess-1')?.t3ThreadUrl).toBe('https://t3.forge.example/env-forge/thread-forge');

    delete process.env.FORGE_T3_DATA_DIR;
    delete process.env.FORGE_T3_URL;
    const fallback = await Effect.runPromise(readT3Metadata({ home: root }).pipe(Effect.provide(BunServices.layer)));
    expect(fallback.get('claude:sess-1')?.sessionTitle).toBe('Legacy thread');
    expect(fallback.get('claude:sess-1')?.t3ThreadUrl).toBe('https://t3.legacy.example/env-legacy/thread-legacy');
  } finally {
    if (prevForgeDir === undefined) delete process.env.FORGE_T3_DATA_DIR;
    else process.env.FORGE_T3_DATA_DIR = prevForgeDir;
    if (prevLegacyDir === undefined) delete process.env.TOKEN_TRACKER_T3_DATA_DIR;
    else process.env.TOKEN_TRACKER_T3_DATA_DIR = prevLegacyDir;
    if (prevForgeUrl === undefined) delete process.env.FORGE_T3_URL;
    else process.env.FORGE_T3_URL = prevForgeUrl;
    if (prevLegacyUrl === undefined) delete process.env.TOKEN_TRACKER_T3_URL;
    else process.env.TOKEN_TRACKER_T3_URL = prevLegacyUrl;
    await rm(root, { recursive: true, force: true });
  }
});

test('browser preference helpers default to dark theme, read legacy keys, and write forge-* keys', () => {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
    removeItem: (key: string) => {
      backing.delete(key);
    },
  };
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'window', { value: { localStorage: storage }, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    expect(readStoredTheme()).toBe('dark');
    backing.set('token-tracker-theme', 'light');
    expect(readStoredTheme()).toBe('light');
    applyThemePreference('system', true);
    expect(backing.get('forge-theme')).toBe('system');
    expect(readStoredTheme()).toBe('system');

    backing.set('token-tracker-default-range', '7d');
    expect(readDefaultRange()).toBe('7d');
    saveDefaultRange('90d');
    expect(backing.get('forge-default-range')).toBe('90d');
    expect(readDefaultRange()).toBe('90d');

    backing.set('token-tracker-hidden-projects', JSON.stringify(['legacy/repo']));
    expect(readHiddenProjects()).toEqual(['legacy/repo']);
    saveHiddenProjects(['forge/repo']);
    expect(backing.get('forge-hidden-projects')).toBe(JSON.stringify(['forge/repo']));
    expect(readHiddenProjects()).toEqual(['forge/repo']);
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else Object.defineProperty(globalThis, 'window', { value: previousWindow, configurable: true });
    if (previousStorage === undefined) Reflect.deleteProperty(globalThis, 'localStorage');
    else Object.defineProperty(globalThis, 'localStorage', { value: previousStorage, configurable: true });
  }
});

test('Forge CLI help exposes the forge root command', async () => {
  const child = Bun.spawn([process.execPath, resolve('src/cli/run.ts'), '--help'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, stderr).toBe(0);
  expect(stdout).toContain('forge');
  expect(stdout).toContain('Forge fleet control');
});

test('self-hosted origin resolver honors ORIGIN, infers plain HTTP sockets, respects PROTOCOL_HEADER, and ignores spoofed headers', () => {
  expect(resolveConfiguredOrigin(undefined)).toBeUndefined();
  expect(resolveConfiguredOrigin('   ')).toBeUndefined();
  expect(resolveConfiguredOrigin('http://127.0.0.1:18811/')).toBe('http://127.0.0.1:18811');
  expect(resolveConfiguredOrigin('https://forge.example.com/')).toBe('https://forge.example.com');
  expect(() => resolveConfiguredOrigin('not-a-url')).toThrow('Invalid ORIGIN');
  expect(() => resolveConfiguredOrigin('ftp://forge.example.com')).toThrow('Invalid ORIGIN');

  // Explicit runtime ORIGIN wins over incoming headers/socket.
  expect(
    resolveRequestOrigin(
      { headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } },
      { configuredOrigin: resolveConfiguredOrigin('http://127.0.0.1:18811') },
    ),
  ).toBe('http://127.0.0.1:18811');
  expect(
    resolveRequestOrigin(
      { headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } },
      { configuredOrigin: resolveConfiguredOrigin('https://forge.example.com') },
    ),
  ).toBe('https://forge.example.com');

  // Direct plain HTTP socket without ORIGIN or PROTOCOL_HEADER resolves to http:// (not https://).
  expect(resolveRequestOrigin({ headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } })).toBe(
    'http://127.0.0.1:18811',
  );
  // Untrusted x-forwarded-proto header is ignored when PROTOCOL_HEADER is unset.
  expect(
    resolveRequestOrigin({
      headers: { host: '127.0.0.1:18811', 'x-forwarded-proto': 'https' },
      socket: { encrypted: false },
    }),
  ).toBe('http://127.0.0.1:18811');
  // Encrypted TLS socket without ORIGIN or PROTOCOL_HEADER resolves to https://.
  expect(resolveRequestOrigin({ headers: { host: 'forge.example.com' }, socket: { encrypted: true } })).toBe(
    'https://forge.example.com',
  );

  // Trusted PROTOCOL_HEADER respects reverse-proxy HTTPS and falls back to plain HTTP when absent.
  expect(
    resolveRequestOrigin(
      { headers: { host: 'forge.example.com', 'x-forwarded-proto': 'https' }, socket: { encrypted: false } },
      { protocolHeader: 'x-forwarded-proto' },
    ),
  ).toBe('https://forge.example.com');
  expect(
    resolveRequestOrigin(
      { headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } },
      { protocolHeader: 'x-forwarded-proto' },
    ),
  ).toBe('http://127.0.0.1:18811');
  expect(() =>
    resolveRequestOrigin(
      { headers: { host: 'forge.example.com', 'x-forwarded-proto': 'https:' }, socket: { encrypted: false } },
      { protocolHeader: 'x-forwarded-proto' },
    ),
  ).toThrow('invalid because it includes');
  expect(() =>
    resolveRequestOrigin(
      { headers: { host: 'forge.example.com', 'x-forwarded-proto': 'javascript' }, socket: { encrypted: false } },
      { protocolHeader: 'x-forwarded-proto' },
    ),
  ).toThrow('unsupported protocol');
  expect(() => resolveRequestOrigin({ headers: {} })).toThrow('Could not determine host');
});

test('forgeNodeAdapter injects ORIGIN and socket-aware origin resolution into @sveltejs/adapter-node', async () => {
  const adapter = forgeNodeAdapter();
  expect(typeof adapter.vite).toBe('function');
  const viteCfg = typeof adapter.vite === 'function' ? adapter.vite({ config: {} as never }) : (adapter.vite ?? {});
  const postPlugins = Array.isArray(viteCfg.plugins) ? viteCfg.plugins : (viteCfg.plugins?.post ?? []);
  const plugin = postPlugins.find((p) => p.name === 'forge-adapter-node-origin');
  expect(plugin).toBeDefined();
  const transform = typeof plugin?.transform === 'function' ? plugin.transform : plugin?.transform?.handler;
  expect(typeof transform).toBe('function');

  const envPath = resolve('node_modules/@sveltejs/adapter-node/src/env.js');
  const handlerPath = resolve('node_modules/@sveltejs/adapter-node/src/handler.js');
  const envResult = await transform?.call({} as never, await readFile(envPath, 'utf8'), envPath);
  const envCode = typeof envResult === 'string' ? envResult : envResult?.code;
  expect(envCode).toContain("'ORIGIN'");

  const handlerResult = await transform?.call({} as never, await readFile(handlerPath, 'utf8'), handlerPath);
  const handlerCode = typeof handlerResult === 'string' ? handlerResult : handlerResult?.code;
  expect(handlerCode).toContain('__forgeResolveConfiguredOrigin');
  expect(handlerCode).toContain('__forgeResolveRequestOrigin(req');
});

test('dashboard handle sets private, no-store on unauth 303 redirects and enforces origin checks for HTTP vs HTTPS', async () => {
  const passcode = 'forge-test-passcode-1234567890';
  const handle = createDashboardHandle(() => passcode);

  const runHandle = async (options: {
    url: string;
    routeId: string;
    method?: string;
    originHeader?: string;
    cookie?: string;
  }) => {
    const headers = new Headers();
    if (options.originHeader !== undefined) headers.set('origin', options.originHeader);
    const request = new Request(options.url, { method: options.method ?? 'GET', headers });
    const event = {
      request,
      url: new URL(options.url),
      route: { id: options.routeId },
      locals: { passcodeEnabled: false, dashboardAuthenticated: false },
      cookies: { get: () => options.cookie },
      setHeaders: () => {},
    } as unknown as RequestEvent;
    let resolvedProtocol: string | null = null;
    const response = await handle({
      event,
      resolve: async (ev) => {
        resolvedProtocol = ev.url.protocol;
        return new Response('ok', { status: 200 });
      },
    });
    return { response, resolvedProtocol };
  };

  // Unauthenticated UI GET redirects 303 with private, no-store.
  const unauthRoot = await runHandle({ url: 'http://127.0.0.1:18811/tokens?range=7d', routeId: '/tokens' });
  expect(unauthRoot.response.status).toBe(303);
  expect(unauthRoot.response.headers.get('location')).toBe('/login?next=%2Ftokens%3Frange%3D7d');
  expect(unauthRoot.response.headers.get('cache-control')).toBe('private, no-store');

  // Unauthenticated API GET returns 401 with private, no-store.
  const unauthApi = await runHandle({ url: 'http://127.0.0.1:18811/api/machines', routeId: '/api/machines' });
  expect(unauthApi.response.status).toBe(401);
  expect(unauthApi.response.headers.get('cache-control')).toBe('private, no-store');

  // Short passcode fails closed 503 with private, no-store.
  const shortHandle = createDashboardHandle(() => 'short');
  const shortRes = await shortHandle({
    event: {
      request: new Request('http://127.0.0.1:18811/'),
      url: new URL('http://127.0.0.1:18811/'),
      route: { id: '/' },
      locals: { passcodeEnabled: false, dashboardAuthenticated: false },
      cookies: { get: () => undefined },
      setHeaders: () => {},
    } as unknown as RequestEvent,
    resolve: async () => new Response('ok'),
  });
  expect(shortRes.status).toBe(503);
  expect(shortRes.headers.get('cache-control')).toBe('private, no-store');

  // Plain HTTP resolved origin allows same-origin POST /login & /logout and yields secure=false (http:).
  const httpOrigin = resolveRequestOrigin({ headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } });
  const httpLogin = await runHandle({
    url: `${httpOrigin}/login`,
    routeId: '/login',
    method: 'POST',
    originHeader: 'http://127.0.0.1:18811',
  });
  expect(httpLogin.response.status).toBe(200);
  expect(httpLogin.resolvedProtocol === 'https:').toBe(false);

  const httpLogout = await runHandle({
    url: `${httpOrigin}/logout`,
    routeId: '/logout',
    method: 'POST',
    originHeader: 'http://127.0.0.1:18811',
  });
  expect(httpLogout.response.status).toBe(200);

  // Cross-origin and missing-origin POST /login & /logout are rejected 403 with private, no-store.
  const crossOrigin = await runHandle({
    url: `${httpOrigin}/login`,
    routeId: '/login',
    method: 'POST',
    originHeader: 'https://evil.example',
  });
  expect(crossOrigin.response.status).toBe(403);
  expect(crossOrigin.response.headers.get('cache-control')).toBe('private, no-store');

  const missingOrigin = await runHandle({
    url: `${httpOrigin}/login`,
    routeId: '/login',
    method: 'POST',
  });
  expect(missingOrigin.response.status).toBe(403);
  expect(missingOrigin.response.headers.get('cache-control')).toBe('private, no-store');

  // HTTPS resolved origin allows same-origin HTTPS POST /login, yields secure=true (https:), and rejects http:// origin.
  const httpsOrigin = resolveRequestOrigin(
    { headers: { host: '127.0.0.1:18811' }, socket: { encrypted: false } },
    { configuredOrigin: resolveConfiguredOrigin('https://forge.example.com') },
  );
  const httpsLogin = await runHandle({
    url: `${httpsOrigin}/login`,
    routeId: '/login',
    method: 'POST',
    originHeader: 'https://forge.example.com',
  });
  expect(httpsLogin.response.status).toBe(200);
  expect(httpsLogin.resolvedProtocol === 'https:').toBe(true);

  const schemeMismatch = await runHandle({
    url: `${httpsOrigin}/login`,
    routeId: '/login',
    method: 'POST',
    originHeader: 'http://forge.example.com',
  });
  expect(schemeMismatch.response.status).toBe(403);
});

test('app.html inline theme bootstrap defaults corrupted localStorage values to dark', async () => {
  const html = await readFile(resolve('src/app.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  expect(match).not.toBeNull();
  const script = match?.[1] ?? '';

  const runBootstrap = (stored: string | null, prefersDark: boolean) => {
    const documentElement = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
    runInNewContext(script, {
      localStorage: { getItem: (k: string) => (k === 'forge-theme' ? stored : null) },
      matchMedia: () => ({ matches: prefersDark }),
      document: { documentElement },
    });
    return documentElement.dataset.theme;
  };

  expect(runBootstrap(null, false)).toBe('dark');
  expect(runBootstrap('corrupted-theme', false)).toBe('dark');
  expect(runBootstrap('light', true)).toBe('light');
  expect(runBootstrap('system', false)).toBe('light');
  expect(runBootstrap('system', true)).toBe('dark');
});

test('POST /logout deletes forge-session with matching cookie attributes for plain HTTP and HTTPS', async () => {
  const invokeLogout = async (requestUrl: string) => {
    const calls: Array<{ name: string; options: Record<string, unknown> }> = [];
    const cookies = {
      delete: (name: string, options: Record<string, unknown>) => {
        calls.push({ name, options });
      },
    };
    let thrown: { status?: number; location?: string } | undefined;
    try {
      await logoutPost({ cookies, url: new URL(requestUrl) } as unknown as Parameters<typeof logoutPost>[0]);
    } catch (error) {
      thrown = error as { status?: number; location?: string };
    }
    return { calls, thrown };
  };

  const httpResult = await invokeLogout('http://forge.lan:8787/logout');
  expect(httpResult.calls).toEqual([
    {
      name: 'forge-session',
      options: { path: '/', httpOnly: true, sameSite: 'strict', secure: false },
    },
  ]);
  expect(httpResult.thrown).toEqual({ status: 303, location: '/login' });

  const httpsResult = await invokeLogout('https://forge.example.test/logout');
  expect(httpsResult.calls).toEqual([
    {
      name: 'forge-session',
      options: { path: '/', httpOnly: true, sameSite: 'strict', secure: true },
    },
  ]);
  expect(httpsResult.thrown).toEqual({ status: 303, location: '/login' });
});
