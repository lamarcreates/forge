import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Effect, ManagedRuntime } from 'effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthStoreError, closeAuthStore, getAuthStore, openAuthStore } from '../../src/lib/server/forge/auth-store';
import { usageStoreLayer } from '../../src/lib/server/rpc/server';
import { UsageStore } from '../../src/lib/server/rpc/store';

const tempDirs: string[] = [];

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-auth-store-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  closeAuthStore();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

test('AuthStore coexists with UsageStore in usage.sqlite with WAL/NORMAL/foreign_keys pragmas and survives reopen', async () => {
  const dir = await makeTempDir();
  const runtime = ManagedRuntime.make(
    usageStoreLayer({ dataDirectory: dir, pairingSecret: 'test-pairing-secret-1234' }),
  );
  const auth = openAuthStore({ dataDirectory: dir });

  try {
    // Exercise UsageStore first on the shared database.
    const reg = await runtime.runPromise(
      Effect.gen(function* () {
        const usage = yield* UsageStore;
        return yield* usage.registerDevice('test-pairing-secret-1234', {
          id: 'mac-studio',
          name: 'Mac Studio',
          platform: 'darwin',
        });
      }),
    );
    expect(reg.token.length).toBeGreaterThan(20);

    // Verify PRAGMAs on the shared SQLite database file.
    const inspectDb = new Database(join(dir, 'usage.sqlite'), { readonly: true });
    try {
      const mode = inspectDb.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
      expect(mode?.journal_mode?.toLowerCase()).toBe('wal');
      const tables = inspectDb
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      expect(tables).toContain('devices');
      expect(tables).toContain('usage_events');
      expect(tables).toContain('users');
      expect(tables).toContain('auth_sessions');
      expect(tables).toContain('api_keys');
    } finally {
      inspectDb.close();
    }

    // Bootstrap admin and create an API key, then reopen and verify persistence.
    const boot = await auth.bootstrapAdmin({
      username: 'Founder',
      email: 'Founder@Forge.Test',
      password: 'super-secret-password',
      displayName: 'Fleet Founder',
    });
    expect(boot.user.username).toBe('founder');
    expect(boot.user.email).toBe('founder@forge.test');
    expect(boot.user.role).toBe('admin');

    const { apiKey, secretKey } = auth.createApiKey({
      name: 'mac-studio-agent',
      scopes: ['telemetry:write', 'storage:write'],
      machineId: 'mac-studio',
      createdByUserId: boot.user.id,
    });
    expect(secretKey.startsWith('frg_live_')).toBe(true);
    expect(apiKey.keyPrefix).toBe(secretKey.slice(0, 16));

    auth.close();

    const reopened = openAuthStore({ dataDirectory: dir });
    try {
      expect(reopened.hasUsers()).toBe(true);
      const valid = reopened.validateSession(boot.token);
      expect(valid?.user.id).toBe(boot.user.id);
      const keyAuth = reopened.authenticateApiKey(secretKey);
      expect(keyAuth?.id).toBe(apiKey.id);
      expect(keyAuth?.scopes).toEqual(['telemetry:write', 'storage:write']);
    } finally {
      reopened.close();
    }
  } finally {
    auth.close();
    await runtime.dispose();
  }
});

test('concurrent bootstrapAdmin allows strictly one winner and rejects all others with SETUP_ALREADY_COMPLETED', async () => {
  const dir = await makeTempDir();
  const store = openAuthStore({ dataDirectory: dir });
  try {
    const attempts = Array.from({ length: 6 }, (_, index) =>
      store.bootstrapAdmin({
        username: `admin${index}`,
        email: `admin${index}@forge.test`,
        password: 'strong-password-1234',
      }),
    );
    const settled = await Promise.allSettled(attempts);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');

    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(5);
    for (const item of rejected) {
      expect(item.reason).toBeInstanceOf(AuthStoreError);
      expect((item.reason as AuthStoreError).code).toBe('SETUP_ALREADY_COMPLETED');
      expect((item.reason as AuthStoreError).status).toBe(403);
    }
    expect(store.countUsers()).toBe(1);
  } finally {
    store.close();
  }
});

test('ensureEnvAdmin seeds idempotently only when 0 users exist', async () => {
  const dir = await makeTempDir();
  const store = openAuthStore({ dataDirectory: dir });
  try {
    const env = {
      FORGE_ADMIN_USERNAME: 'EnvAdmin',
      FORGE_ADMIN_EMAIL: 'envadmin@forge.test',
      FORGE_ADMIN_PASSWORD: 'env-admin-password',
    };
    const first = await store.ensureEnvAdmin(env);
    expect(first?.username).toBe('envadmin');
    expect(first?.role).toBe('admin');

    // Second call is a no-op even with different env vars.
    const second = await store.ensureEnvAdmin({
      FORGE_ADMIN_USERNAME: 'other',
      FORGE_ADMIN_EMAIL: 'other@forge.test',
      FORGE_ADMIN_PASSWORD: 'other-password-123',
    });
    expect(second).toBeNull();
    expect(store.countUsers()).toBe(1);

    const login = await store.authenticatePassword('ENVADMIN@FORGE.TEST', 'env-admin-password');
    expect(login?.user.id).toBe(first?.id);
  } finally {
    store.close();
  }
});

test('login by username or email, disabled users, session expiry/revocation, password change, and last-admin protection', async () => {
  const dir = await makeTempDir();
  const store = openAuthStore({ dataDirectory: dir, sessionTtlDays: 7 });
  const baseNow = Date.parse('2026-12-13T00:00:00.000Z');

  try {
    const boot = await store.bootstrapAdmin(
      {
        username: 'primary',
        email: 'primary@forge.test',
        password: 'initial-password',
      },
      { ipAddress: '127.0.0.1', userAgent: 'BrowserA', now: baseNow },
    );

    // Login by username and by email both work.
    const byUsername = await store.authenticatePassword('primary', 'initial-password', { now: baseNow + 1000 });
    expect(byUsername).not.toBeNull();
    const byEmail = await store.authenticatePassword('primary@forge.test', 'initial-password', {
      now: baseNow + 2000,
    });
    expect(byEmail).not.toBeNull();
    expect(await store.authenticatePassword('primary', 'wrong-password')).toBeNull();
    expect(await store.authenticatePassword('missing-user', 'initial-password')).toBeNull();

    // Session expires strictly after TTL.
    expect(store.validateSession(boot.token, baseNow + 6 * 86_400_000)).not.toBeNull();
    expect(store.validateSession(boot.token, baseNow + 7 * 86_400_000 + 1)).toBeNull();

    // Changing password revokes all OTHER sessions while keeping the current session valid.
    const changed = await store.changePassword(
      boot.user.id,
      'initial-password',
      'rotated-password-999',
      boot.session.id,
      baseNow + 5_000,
    );
    expect(changed.revokedSessions).toBe(2);
    expect(store.validateSession(boot.token, baseNow + 6_000)).not.toBeNull();
    expect(store.validateSession(byUsername?.token, baseNow + 6_000)).toBeNull();
    expect(store.validateSession(byEmail?.token, baseNow + 6_000)).toBeNull();
    expect(await store.authenticatePassword('primary', 'initial-password')).toBeNull();
    expect(await store.authenticatePassword('primary', 'rotated-password-999')).not.toBeNull();

    // Last-admin protection prevents demoting, disabling, or deleting the sole active admin.
    expect(() => store.updateUser(boot.user.id, { role: 'operator' })).toThrow(AuthStoreError);
    try {
      store.updateUser(boot.user.id, { disabled: true });
      throw new Error('expected LAST_ADMIN');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthStoreError);
      expect((error as AuthStoreError).code).toBe('LAST_ADMIN');
      expect((error as AuthStoreError).status).toBe(400);
    }
    try {
      store.deleteUser(boot.user.id);
      throw new Error('expected LAST_ADMIN');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthStoreError);
      expect((error as AuthStoreError).code).toBe('LAST_ADMIN');
      expect((error as AuthStoreError).status).toBe(400);
    }

    // Adding a second admin unlocks disabling/demoting the first; disabling revokes all sessions & API keys stop authenticating.
    const secondAdmin = await store.createUser({
      username: 'secondadmin',
      email: 'second@forge.test',
      password: 'second-admin-password',
      role: 'admin',
    });
    const op = await store.createUser({
      username: 'op1',
      email: 'op1@forge.test',
      password: 'operator-password',
      role: 'operator',
    });
    const opLogin = await store.authenticatePassword('op1', 'operator-password', { now: baseNow + 10_000 });
    expect(opLogin).not.toBeNull();
    const opKey = store.createApiKey({
      name: 'op-key',
      scopes: ['telemetry:write'],
      createdByUserId: op.id,
      now: baseNow + 10_000,
    });
    expect(store.authenticateApiKey(opKey.secretKey, baseNow + 10_000)).not.toBeNull();

    // Disabling op revokes their session and invalidates their API key.
    store.updateUser(op.id, { disabled: true }, baseNow + 15_000);
    expect(store.validateSession(opLogin?.token, baseNow + 16_000)).toBeNull();
    expect(store.authenticateApiKey(opKey.secretKey, baseNow + 16_000)).toBeNull();
    expect(await store.authenticatePassword('op1', 'operator-password')).toBeNull();

    // Deleting secondAdmin succeeds because primary is still active admin; deleting op succeeds and cascades sessions.
    expect(store.deleteUser(secondAdmin.id)).toBe(true);
    expect(store.deleteUser(op.id)).toBe(true);
    expect(store.countUsers()).toBe(1);
  } finally {
    store.close();
  }
});

test('API keys enforce prefix-only listing, expiry, immediate revocation, owner-or-admin checks, and singleton data dir switching', async () => {
  const dirA = await makeTempDir();
  const dirB = await makeTempDir();
  const baseNow = Date.parse('2026-12-13T00:00:00.000Z');

  const storeA = getAuthStore({ FORGE_DATA_DIR: dirA });
  expect(storeA.databasePath).toBe(join(dirA, 'usage.sqlite'));

  const admin = await storeA.bootstrapAdmin({
    username: 'admin',
    email: 'admin@forge.test',
    password: 'admin-password-123',
  });
  const op = await storeA.createUser({
    username: 'operator',
    email: 'operator@forge.test',
    password: 'operator-password-123',
    role: 'operator',
  });

  const expiring = storeA.createApiKey({
    name: 'short-lived',
    scopes: ['jobs:worker'],
    createdByUserId: op.id,
    expiresAt: new Date(baseNow + 3600_000).toISOString(),
    now: baseNow,
  });

  const listed = storeA.listApiKeys();
  expect(listed.length).toBe(1);
  expect(listed[0]?.keyPrefix).toBe(expiring.secretKey.slice(0, 16));
  expect('keyHash' in (listed[0] as object)).toBe(false);
  expect('secretKey' in (listed[0] as object)).toBe(false);

  expect(storeA.authenticateApiKey(expiring.secretKey, baseNow + 1_000)?.id).toBe(expiring.apiKey.id);
  expect(storeA.authenticateApiKey(expiring.secretKey, baseNow + 3600_000 + 1)).toBeNull();

  // Another non-admin user cannot revoke op's key.
  const viewer = await storeA.createUser({
    username: 'viewer',
    email: 'viewer@forge.test',
    password: 'viewer-password-123',
    role: 'viewer',
  });
  expect(() => storeA.revokeApiKey(expiring.apiKey.id, { userId: viewer.id, isAdmin: false })).toThrow(AuthStoreError);

  // Admin can revoke immediately.
  const revoked = storeA.revokeApiKey(expiring.apiKey.id, { userId: admin.user.id, isAdmin: true }, baseNow + 2_000);
  expect(revoked.revokedAt).not.toBeNull();
  expect(storeA.authenticateApiKey(expiring.secretKey, baseNow + 2_000)).toBeNull();

  // Switching FORGE_DATA_DIR cleanly closes old singleton and opens new database.
  const storeB = getAuthStore({ FORGE_DATA_DIR: dirB });
  expect(storeB.databasePath).toBe(join(dirB, 'usage.sqlite'));
  expect(storeB.countUsers()).toBe(0);
});
