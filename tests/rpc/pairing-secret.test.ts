import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePairingSecret, usageStoreLayer } from '../../src/lib/server/rpc/server';
import { UsageStore } from '../../src/lib/server/rpc/store';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ensurePairingSecret startup initialization', () => {
  test('creates pairing-secret with mode 0600, is idempotent, and is reused verbatim by hubFiles/usageStoreLayer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forge-pairing-secret-'));
    tempDirs.push(dir);
    const secretPath = join(dir, 'pairing-secret');

    expect(existsSync(secretPath)).toBe(false);

    const first = await ensurePairingSecret({ dataDirectory: dir }, {});
    expect(first.directory).toBe(dir);
    expect(first.pairingSecret.length).toBeGreaterThanOrEqual(16);
    expect(existsSync(secretPath)).toBe(true);

    const fileContent = (await readFile(secretPath, 'utf8')).trim();
    expect(fileContent).toBe(first.pairingSecret);
    expect((await stat(secretPath)).mode & 0o777).toBe(0o600);

    // Second call must reuse the exact same secret without overwriting it.
    const second = await ensurePairingSecret({ dataDirectory: dir }, {});
    expect(second.pairingSecret).toBe(first.pairingSecret);

    // UsageStore (backed by hubFiles) must accept the startup-generated pairing secret directly.
    const registered = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* UsageStore;
        return yield* store.registerDevice(first.pairingSecret, {
          id: 'startup-secret-device-1',
          name: 'Startup Secret Device',
          platform: 'linux',
          collectorVersion: '1.0.0',
        });
      }).pipe(Effect.provide(usageStoreLayer({ dataDirectory: dir }))),
    );
    expect(registered.device.name).toBe('Startup Secret Device');
    expect((await readFile(secretPath, 'utf8')).trim()).toBe(first.pairingSecret);
  });

  test('respects FORGE_PAIRING_SECRET and TOKEN_TRACKER_PAIRING_SECRET env fallbacks without writing disk file', async () => {
    const dir1 = await mkdtemp(join(tmpdir(), 'forge-pairing-env-1-'));
    const dir2 = await mkdtemp(join(tmpdir(), 'forge-pairing-env-2-'));
    tempDirs.push(dir1, dir2);

    const fromForgeEnv = await ensurePairingSecret(
      { dataDirectory: dir1 },
      { FORGE_PAIRING_SECRET: 'forge-env-secret-1234567890' },
    );
    expect(fromForgeEnv.pairingSecret).toBe('forge-env-secret-1234567890');
    expect(existsSync(join(dir1, 'pairing-secret'))).toBe(false);

    const fromLegacyEnv = await ensurePairingSecret(
      { dataDirectory: dir2 },
      { TOKEN_TRACKER_PAIRING_SECRET: 'legacy-env-secret-1234567890' },
    );
    expect(fromLegacyEnv.pairingSecret).toBe('legacy-env-secret-1234567890');
    expect(existsSync(join(dir2, 'pairing-secret'))).toBe(false);
  });
});
