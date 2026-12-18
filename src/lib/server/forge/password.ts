import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const ARGON2_OPTIONS = {
  algorithm: 'argon2id' as const,
  memoryCost: 19456,
  timeCost: 2,
};

const scryptDerive = (password: string, salt: Buffer, n: number, r: number, p: number, keylen: number) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keylen, { N: n, r, p }, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });

export const validatePassword = (password: string): string | null => {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH)
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  return null;
};

export const hashPasswordScrypt = async (password: string): Promise<string> => {
  if (!password || password.length > MAX_PASSWORD_LENGTH) throw new Error('Invalid password length.');
  const salt = randomBytes(16);
  const derived = await scryptDerive(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN);
  return `$scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
};

export const verifyPasswordScrypt = async (password: string, storedHash: string): Promise<boolean> => {
  if (!password || password.length > MAX_PASSWORD_LENGTH) return false;
  const parts = /^\$scrypt\$(\d+)\$(\d+)\$(\d+)\$([a-f0-9]+)\$([a-f0-9]+)$/.exec(storedHash);
  if (!parts) return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const keyHex = parts[5];
  if (
    !Number.isSafeInteger(n) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    n < 1024 ||
    n > 1 << 20 ||
    r < 1 ||
    r > 64 ||
    p < 1 ||
    p > 16 ||
    saltHex.length % 2 !== 0 ||
    keyHex.length % 2 !== 0
  )
    return false;
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(keyHex, 'hex');
    if (salt.length === 0 || expected.length === 0) return false;
    const derived = await scryptDerive(password, salt, n, r, p, expected.length);
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
};

const hasBunPassword = (): boolean =>
  typeof Bun !== 'undefined' && typeof Bun.password?.hash === 'function' && typeof Bun.password?.verify === 'function';

export const hashPassword = async (password: string): Promise<string> => {
  if (!password || password.length > MAX_PASSWORD_LENGTH) throw new Error('Invalid password length.');
  if (hasBunPassword()) return Bun.password.hash(password, ARGON2_OPTIONS);
  return hashPasswordScrypt(password);
};

export const verifyPassword = async (password: string, storedHash: string): Promise<boolean> => {
  if (!password || password.length > MAX_PASSWORD_LENGTH || !storedHash) return false;
  if (storedHash.startsWith('$scrypt$')) return verifyPasswordScrypt(password, storedHash);
  if (!hasBunPassword()) return false;
  try {
    return await Bun.password.verify(password, storedHash);
  } catch {
    return false;
  }
};

let dummyHashPromise: Promise<string> | null = null;

const getDummyHash = (): Promise<string> => {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword('forge-dummy-timing-guard-password-v1').catch((error: unknown) => {
      dummyHashPromise = null;
      throw error;
    });
  }
  return dummyHashPromise;
};

export const verifyDummyPassword = async (password: string): Promise<void> => {
  const hash = await getDummyHash();
  const candidate = password && password.length <= MAX_PASSWORD_LENGTH ? password : 'forge-dummy-candidate';
  await verifyPassword(candidate, hash);
};

export const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export const generateSessionToken = (): string => randomBytes(32).toString('hex');

export const API_KEY_PREFIX = 'frg_live_';

export const generateApiKey = (): { secretKey: string; keyPrefix: string; keyHash: string } => {
  const secretKey = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    secretKey,
    keyPrefix: secretKey.slice(0, 16),
    keyHash: sha256Hex(secretKey),
  };
};
