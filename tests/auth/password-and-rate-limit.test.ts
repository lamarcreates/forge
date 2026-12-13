import { expect, test } from 'bun:test';
import {
  API_KEY_PREFIX,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  generateApiKey,
  generateSessionToken,
  hashPassword,
  hashPasswordScrypt,
  sha256Hex,
  validatePassword,
  verifyDummyPassword,
  verifyPassword,
  verifyPasswordScrypt,
} from '../../src/lib/server/forge/password';
import { RateLimiter, extractClientIp } from '../../src/lib/server/forge/rate-limit';

test('password validation, Argon2id hashing/verification, scrypt fallback, and dummy verify work cleanly', async () => {
  expect(MIN_PASSWORD_LENGTH).toBe(8);
  expect(MAX_PASSWORD_LENGTH).toBe(1024);

  expect(validatePassword('short')).not.toBeNull();
  expect(validatePassword('a'.repeat(1025))).not.toBeNull();
  expect(validatePassword('strong-pass-123')).toBeNull();

  const argonHash = await hashPassword('correct-horse-battery-staple');
  expect(argonHash.startsWith('$argon2id$')).toBe(true);
  expect(await verifyPassword('correct-horse-battery-staple', argonHash)).toBe(true);
  expect(await verifyPassword('wrong-horse-battery-staple', argonHash)).toBe(false);
  expect(await verifyPassword('', argonHash)).toBe(false);
  expect(await verifyPassword('x'.repeat(1025), argonHash)).toBe(false);
  expect(await verifyPassword('anything', 'not-a-valid-hash')).toBe(false);

  const scryptHash = await hashPasswordScrypt('scrypt-fallback-secret');
  expect(scryptHash.startsWith('$scrypt$16384$8$1$')).toBe(true);
  expect(await verifyPasswordScrypt('scrypt-fallback-secret', scryptHash)).toBe(true);
  expect(await verifyPassword('scrypt-fallback-secret', scryptHash)).toBe(true);
  expect(await verifyPassword('wrong-secret', scryptHash)).toBe(false);
  expect(await verifyPasswordScrypt('anything', '$scrypt$999$8$1$aa$bb')).toBe(false);

  // Dummy verification completes without throwing for empty, valid, and oversized passwords.
  await verifyDummyPassword('');
  await verifyDummyPassword('nonexistent-user-password');
  await verifyDummyPassword('z'.repeat(2048));

  const tokenA = generateSessionToken();
  const tokenB = generateSessionToken();
  expect(tokenA).toMatch(/^[a-f0-9]{64}$/);
  expect(tokenA).not.toBe(tokenB);

  const key = generateApiKey();
  expect(key.secretKey.startsWith(API_KEY_PREFIX)).toBe(true);
  expect(key.keyPrefix).toBe(key.secretKey.slice(0, 16));
  expect(key.keyHash).toBe(sha256Hex(key.secretKey));
  expect(key.keyHash).toMatch(/^[a-f0-9]{64}$/);
});

test('sliding-window RateLimiter enforces 10 failed attempts / 60s, Retry-After >= 1, reset on success, expiry, and memory cap', () => {
  let nowMs = Date.parse('2026-12-13T00:00:00.000Z');
  const limiter = new RateLimiter({
    maxAttempts: 10,
    windowMs: 60_000,
    maxKeys: 20,
    now: () => nowMs,
  });

  // 10 failures allowed in window; 11th check is blocked.
  for (let attempt = 1; attempt <= 10; attempt++) {
    const before = limiter.checkLogin('10.0.0.5', 'Alice@Example.com');
    expect(before.allowed).toBe(true);
    expect(before.remaining).toBe(11 - attempt);
    limiter.recordLoginFailure('10.0.0.5', 'Alice@Example.com');
    nowMs += 1_000;
  }

  const blocked = limiter.checkLogin('10.0.0.5', 'alice@example.com');
  expect(blocked.allowed).toBe(false);
  expect(blocked.remaining).toBe(0);
  expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);

  // Another identifier from the same IP is also blocked by the IP bucket.
  const sameIpOtherUser = limiter.checkLogin('10.0.0.5', 'bob');
  expect(sameIpOtherUser.allowed).toBe(false);

  // Another IP is unaffected.
  expect(limiter.checkLogin('10.0.0.6', 'alice@example.com').allowed).toBe(true);

  // Sliding window expiration after 60s unlocks cleanly.
  nowMs += 60_000;
  const afterWindow = limiter.checkLogin('10.0.0.5', 'alice@example.com');
  expect(afterWindow.allowed).toBe(true);
  expect(afterWindow.remaining).toBe(10);

  // Reset on login success clears the (ip, identifier) account bucket.
  limiter.recordLoginFailure('10.0.0.9', 'carol');
  limiter.recordLoginFailure('10.0.0.9', 'carol');
  expect(limiter.check('acct:10.0.0.9:carol').attempts).toBe(2);
  limiter.recordLoginSuccess('10.0.0.9', 'Carol');
  expect(limiter.check('acct:10.0.0.9:carol').attempts).toBe(0);

  // Memory bound evicts oldest keys when maxKeys is exceeded.
  for (let i = 0; i < 40; i++) {
    limiter.recordFailure(`ip:192.168.1.${i}`);
  }
  expect(limiter.size()).toBeLessThanOrEqual(20);

  // extractClientIp handles missing/throwing getClientAddress cleanly.
  expect(extractClientIp({})).toBe('unknown');
  expect(
    extractClientIp({
      getClientAddress: () => {
        throw new Error('no socket');
      },
    }),
  ).toBe('unknown');
  expect(extractClientIp({ getClientAddress: () => ' 127.0.0.1 ' })).toBe('127.0.0.1');
});
