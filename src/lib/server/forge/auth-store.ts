import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ForgeApiKeyPrincipal, ForgeAuthSession, ForgeAuthUser, ForgeUserRole } from '../../../app';
import {
  ALL_API_KEY_SCOPES,
  isApiKeyScope,
  isUserRole,
  parseSessionTtlDays,
  type ApiKeyScope,
  type UserRole,
} from './auth-guard';
import {
  API_KEY_PREFIX,
  generateApiKey,
  generateSessionToken,
  hashPassword,
  sha256Hex,
  validatePassword,
  verifyDummyPassword,
  verifyPassword,
} from './password';

export type AuthStoreErrorCode =
  | 'SETUP_ALREADY_COMPLETED'
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'INVALID_CREDENTIALS'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'LAST_ADMIN';

export class AuthStoreError extends Error {
  readonly code: AuthStoreErrorCode;
  readonly status: number;

  constructor(code: AuthStoreErrorCode, status: number, message: string) {
    super(message);
    this.name = 'AuthStoreError';
    this.code = code;
    this.status = status;
  }
}

export interface AuthStoreOptions {
  readonly dataDirectory?: string | undefined;
  readonly databasePath?: string | undefined;
  readonly sessionTtlDays?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface SessionMeta {
  readonly ipAddress?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  readonly now?: number | undefined;
}

export interface BootstrapAdminInput {
  readonly username: string;
  readonly email: string;
  readonly password: string;
  readonly displayName?: string | undefined;
}

export interface CreateUserInput {
  readonly username: string;
  readonly email: string;
  readonly password: string;
  readonly displayName?: string | undefined;
  readonly role?: UserRole | undefined;
}

export interface UpdateUserPatch {
  readonly displayName?: string | undefined;
  readonly role?: UserRole | undefined;
  readonly disabled?: boolean | undefined;
}

export interface CreateApiKeyInput {
  readonly name: string;
  readonly scopes: readonly string[];
  readonly machineId?: string | null | undefined;
  readonly createdByUserId?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly now?: number | undefined;
}

export interface AuthResult {
  readonly user: ForgeAuthUser;
  readonly session: ForgeAuthSession;
  readonly token: string;
}

interface UserRow {
  id: string;
  username: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: ForgeUserRole;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  ip_address: string | null;
  user_agent: string | null;
  revoked_at: string | null;
}

interface SessionWithUserRow {
  session_id: string;
  session_user_id: string;
  session_created_at: string;
  session_expires_at: string;
  session_last_seen_at: string;
  session_ip_address: string | null;
  session_user_agent: string | null;
  session_revoked_at: string | null;
  user_id: string;
  user_username: string;
  user_email: string;
  user_display_name: string;
  user_role: ForgeUserRole;
  user_created_at: string;
  user_updated_at: string;
  user_disabled_at: string | null;
}

interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string;
  machine_id: string | null;
  created_by_user_id: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

interface ApiKeyWithCreatorRow extends ApiKeyRow {
  creator_role: ForgeUserRole | null;
}

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOUCH_DEBOUNCE_MS = 60_000;
const WAL_BUSY_RETRY_MS = 5_000;

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export const resolveAuthDataDirectory = (
  options: { readonly dataDirectory?: string | undefined } = {},
  env: NodeJS.ProcessEnv = process.env,
): string =>
  nonEmpty(options.dataDirectory) ??
  nonEmpty(env.FORGE_DATA_DIR) ??
  nonEmpty(env.TOKEN_TRACKER_DATA_DIR) ??
  join(nonEmpty(env.XDG_DATA_HOME) ?? join(homedir(), '.local', 'share'), 'forge');

export const resolveAuthDatabasePath = (
  options: AuthStoreOptions = {},
  env: NodeJS.ProcessEnv = options.env ?? process.env,
): string => {
  const explicit = nonEmpty(options.databasePath);
  if (explicit) return explicit === ':memory:' ? ':memory:' : resolve(explicit);
  return resolve(resolveAuthDataDirectory(options, env), 'usage.sqlite');
};

const isSqliteBusy = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    error.message.includes('SQLITE_BUSY') ||
    error.message.includes('database is locked')
  );
};

const isUniqueConstraint = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    error.message.includes('UNIQUE constraint failed') ||
    error.message.includes('SQLITE_CONSTRAINT_UNIQUE')
  );
};

const ensureWalMode = (db: Database): void => {
  const current = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
  if (current?.journal_mode?.toLowerCase() === 'wal') return;
  const deadline = Date.now() + WAL_BUSY_RETRY_MS;
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(sleepBuffer, 0, 0, 15);
    }
  }
};

const REQUIRED_TABLES = ['users', 'auth_sessions', 'api_keys'] as const;
const REQUIRED_INDEXES = [
  'idx_auth_sessions_user_id',
  'idx_auth_sessions_expires_at',
  'idx_api_keys_created_by_user_id',
] as const;

const ensureSchema = (db: Database): void => {
  const existing = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')")
      .all()
      .map((row) => row.name),
  );
  const allPresent =
    REQUIRED_TABLES.every((name) => existing.has(name)) && REQUIRED_INDEXES.every((name) => existing.has(name));
  if (allPresent) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','operator','viewer')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      disabled_at TEXT
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires_at ON auth_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL,
      machine_id TEXT,
      created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      expires_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_created_by_user_id ON api_keys(created_by_user_id);
  `);
};

const runImmediate = <T>(db: Database, fn: () => T): T => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction already aborted.
      }
    }
    throw error;
  }
};

const toUser = (row: UserRow): ForgeAuthUser => ({
  id: row.id,
  username: row.username,
  email: row.email,
  displayName: row.display_name,
  role: row.role,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  disabledAt: row.disabled_at,
});

const toSession = (row: SessionRow): ForgeAuthSession => ({
  id: row.id,
  userId: row.user_id,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  lastSeenAt: row.last_seen_at,
  ipAddress: row.ip_address,
  userAgent: row.user_agent,
  revokedAt: row.revoked_at,
});

const parseScopesColumn = (raw: string): readonly ApiKeyScope[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is ApiKeyScope => typeof value === 'string' && isApiKeyScope(value));
  } catch {
    return [];
  }
};

const toApiKey = (row: ApiKeyRow): ForgeApiKeyPrincipal => ({
  id: row.id,
  name: row.name,
  keyPrefix: row.key_prefix,
  scopes: parseScopesColumn(row.scopes),
  machineId: row.machine_id,
  createdByUserId: row.created_by_user_id,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
});

const normalizeUsername = (raw: string): string => {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 64 || !USERNAME_PATTERN.test(trimmed)) {
    throw new AuthStoreError(
      'INVALID_INPUT',
      400,
      'Username must be 3–64 characters and contain only letters, numbers, dots, underscores, or hyphens.',
    );
  }
  return trimmed;
};

const normalizeEmail = (raw: string): string => {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || !EMAIL_PATTERN.test(trimmed)) {
    throw new AuthStoreError('INVALID_INPUT', 400, 'Enter a valid email address.');
  }
  return trimmed;
};

const normalizeDisplayName = (raw: string | undefined, fallback: string): string => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return fallback;
  if (trimmed.length > 100) {
    throw new AuthStoreError('INVALID_INPUT', 400, 'Display name must be at most 100 characters.');
  }
  return trimmed;
};

const sanitizeMetaString = (value: string | null | undefined, maxLength: number): string | null => {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
};

const normalizeScopes = (scopes: readonly string[]): readonly ApiKeyScope[] => {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new AuthStoreError('INVALID_INPUT', 400, 'At least one valid scope is required.');
  }
  const normalized: ApiKeyScope[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    if (typeof raw !== 'string' || !isApiKeyScope(raw)) {
      throw new AuthStoreError(
        'INVALID_INPUT',
        400,
        `Invalid API key scope "${String(raw)}". Valid scopes: ${ALL_API_KEY_SCOPES.join(', ')}.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      normalized.push(raw);
    }
  }
  return normalized;
};

export interface AuthStore {
  readonly databasePath: string;
  readonly sessionTtlDays: number;
  countUsers(): number;
  hasUsers(): boolean;
  ensureEnvAdmin(env?: NodeJS.ProcessEnv): Promise<ForgeAuthUser | null>;
  bootstrapAdmin(input: BootstrapAdminInput, meta?: SessionMeta): Promise<AuthResult>;
  authenticatePassword(identifier: string, password: string, meta?: SessionMeta): Promise<AuthResult | null>;
  createSessionForUser(
    userId: string,
    meta?: SessionMeta,
  ): { readonly session: ForgeAuthSession; readonly token: string };
  validateSession(
    rawToken: string | undefined,
    now?: number,
  ): { readonly user: ForgeAuthUser; readonly session: ForgeAuthSession } | null;
  revokeSessionByToken(rawToken: string | undefined, now?: number): boolean;
  revokeSessionById(sessionId: string, userId: string, now?: number): boolean;
  revokeOtherSessions(userId: string, keepSessionId: string, now?: number): number;
  revokeAllUserSessions(userId: string, now?: number): number;
  listUserSessions(userId: string, now?: number): readonly ForgeAuthSession[];
  listUsers(): readonly ForgeAuthUser[];
  getUserById(id: string): ForgeAuthUser | null;
  createUser(input: CreateUserInput, now?: number): Promise<ForgeAuthUser>;
  updateUser(id: string, patch: UpdateUserPatch, now?: number): ForgeAuthUser;
  deleteUser(id: string, now?: number): boolean;
  changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepSessionId?: string,
    now?: number,
  ): Promise<{ readonly revokedSessions: number }>;
  createApiKey(input: CreateApiKeyInput): { readonly apiKey: ForgeApiKeyPrincipal; readonly secretKey: string };
  listApiKeys(filter?: { readonly createdByUserId?: string | undefined }): readonly ForgeApiKeyPrincipal[];
  revokeApiKey(
    id: string,
    actor: { readonly userId: string | null; readonly isAdmin: boolean },
    now?: number,
  ): ForgeApiKeyPrincipal;
  authenticateApiKey(rawKey: string | undefined, now?: number): ForgeApiKeyPrincipal | null;
  close(): void;
}

export const openAuthStore = (options: AuthStoreOptions = {}): AuthStore => {
  const env = options.env ?? process.env;
  const databasePath = resolveAuthDatabasePath(options, env);
  const sessionTtlDays = options.sessionTtlDays ?? parseSessionTtlDays(env);

  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(databasePath, { create: true, readwrite: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (databasePath !== ':memory:') {
      ensureWalMode(db);
    }
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    ensureSchema(db);
    if (databasePath !== ':memory:' && process.platform !== 'win32') {
      try {
        chmodSync(databasePath, 0o600);
      } catch {
        // Ignore chmod errors on non-standard filesystems.
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }

  let closed = false;
  let envAdminAttemptedKey: string | null = null;
  let envAdminInFlight: Promise<ForgeAuthUser | null> | null = null;

  const insertSessionRow = (
    userId: string,
    meta: SessionMeta = {},
  ): { readonly session: ForgeAuthSession; readonly token: string } => {
    const nowMs = meta.now ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + sessionTtlDays * 24 * 60 * 60 * 1000).toISOString();
    const id = randomUUID();
    const token = generateSessionToken();
    const tokenHash = sha256Hex(token);
    const ipAddress = sanitizeMetaString(meta.ipAddress, 128);
    const userAgent = sanitizeMetaString(meta.userAgent, 512);

    db.query(
      `INSERT INTO auth_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, ip_address, user_agent, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(id, userId, tokenHash, createdAt, expiresAt, createdAt, ipAddress, userAgent);

    return {
      token,
      session: {
        id,
        userId,
        createdAt,
        expiresAt,
        lastSeenAt: createdAt,
        ipAddress,
        userAgent,
        revokedAt: null,
      },
    };
  };

  const countUsers = (): number => {
    const row = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
    return row?.count ?? 0;
  };

  const hasUsers = (): boolean => countUsers() > 0;

  const ensureEnvAdmin = async (overrideEnv: NodeJS.ProcessEnv = env): Promise<ForgeAuthUser | null> => {
    const rawUsername = nonEmpty(overrideEnv.FORGE_ADMIN_USERNAME);
    const rawEmail = nonEmpty(overrideEnv.FORGE_ADMIN_EMAIL);
    const rawPassword = overrideEnv.FORGE_ADMIN_PASSWORD;
    if (!rawUsername || !rawEmail || !rawPassword) return null;
    if (countUsers() > 0) return null;

    const attemptKey = `${rawUsername}\0${rawEmail}\0${rawPassword.length}`;
    if (envAdminAttemptedKey === attemptKey) return null;
    if (envAdminInFlight) return envAdminInFlight;

    envAdminInFlight = (async () => {
      try {
        const username = normalizeUsername(rawUsername);
        const email = normalizeEmail(rawEmail);
        const passwordError = validatePassword(rawPassword);
        if (passwordError) {
          console.error(`Ignoring invalid FORGE_ADMIN_PASSWORD: ${passwordError}`);
          envAdminAttemptedKey = attemptKey;
          return null;
        }
        const passwordHash = await hashPassword(rawPassword);
        const nowIso = new Date().toISOString();
        const user = runImmediate(db, () => {
          const existingCount =
            db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get()?.count ?? 0;
          if (existingCount > 0) return null;
          const id = randomUUID();
          db.query(
            `INSERT INTO users (id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at)
             VALUES (?, ?, ?, ?, ?, 'admin', ?, ?, NULL)`,
          ).run(id, username, email, username, passwordHash, nowIso, nowIso);
          return {
            id,
            username,
            email,
            displayName: username,
            role: 'admin' as const,
            createdAt: nowIso,
            updatedAt: nowIso,
            disabledAt: null,
          };
        });
        envAdminAttemptedKey = attemptKey;
        return user;
      } catch (error) {
        if (error instanceof AuthStoreError) {
          console.error(`Ignoring invalid FORGE_ADMIN_* configuration: ${error.message}`);
          envAdminAttemptedKey = attemptKey;
          return null;
        }
        throw error;
      } finally {
        envAdminInFlight = null;
      }
    })();

    return envAdminInFlight;
  };

  const bootstrapAdmin = async (input: BootstrapAdminInput, meta: SessionMeta = {}): Promise<AuthResult> => {
    const username = normalizeUsername(input.username);
    const email = normalizeEmail(input.email);
    const displayName = normalizeDisplayName(input.displayName, username);
    const passwordError = validatePassword(input.password);
    if (passwordError) throw new AuthStoreError('INVALID_INPUT', 400, passwordError);

    // Quick pre-check to avoid wasted Argon2id hashing when setup is already complete.
    if (countUsers() > 0) {
      throw new AuthStoreError('SETUP_ALREADY_COMPLETED', 403, 'Initial setup has already been completed.');
    }

    const passwordHash = await hashPassword(input.password);
    const nowMs = meta.now ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return runImmediate(db, () => {
      const existingCount = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get()?.count ?? 0;
      if (existingCount > 0) {
        throw new AuthStoreError('SETUP_ALREADY_COMPLETED', 403, 'Initial setup has already been completed.');
      }
      const id = randomUUID();
      db.query(
        `INSERT INTO users (id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at)
         VALUES (?, ?, ?, ?, ?, 'admin', ?, ?, NULL)`,
      ).run(id, username, email, displayName, passwordHash, nowIso, nowIso);

      const { session, token } = insertSessionRow(id, { ...meta, now: nowMs });
      return {
        user: {
          id,
          username,
          email,
          displayName,
          role: 'admin',
          createdAt: nowIso,
          updatedAt: nowIso,
          disabledAt: null,
        },
        session,
        token,
      };
    });
  };

  const authenticatePassword = async (
    identifier: string,
    password: string,
    meta: SessionMeta = {},
  ): Promise<AuthResult | null> => {
    const normalized = identifier.trim().toLowerCase();
    if (!normalized || !password || password.length > 1024) {
      await verifyDummyPassword(password);
      return null;
    }

    const row = db
      .query<UserRow, [string, string]>(
        `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
         FROM users
         WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE
         LIMIT 1`,
      )
      .get(normalized, normalized);

    if (!row || row.disabled_at !== null) {
      await verifyDummyPassword(password);
      return null;
    }

    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) return null;

    // Re-check disabled status atomically when creating the session.
    return runImmediate(db, () => {
      const fresh = db
        .query<UserRow, [string]>(
          `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
           FROM users
           WHERE id = ? AND disabled_at IS NULL
           LIMIT 1`,
        )
        .get(row.id);
      if (!fresh) return null;
      const { session, token } = insertSessionRow(fresh.id, meta);
      return { user: toUser(fresh), session, token };
    });
  };

  const createSessionForUser = (userId: string, meta: SessionMeta = {}) =>
    runImmediate(db, () => insertSessionRow(userId, meta));

  const validateSession = (
    rawToken: string | undefined,
    now = Date.now(),
  ): { readonly user: ForgeAuthUser; readonly session: ForgeAuthSession } | null => {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 256) return null;
    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date(now).toISOString();
    const row = db
      .query<SessionWithUserRow, [string, string]>(
        `SELECT
           s.id AS session_id,
           s.user_id AS session_user_id,
           s.created_at AS session_created_at,
           s.expires_at AS session_expires_at,
           s.last_seen_at AS session_last_seen_at,
           s.ip_address AS session_ip_address,
           s.user_agent AS session_user_agent,
           s.revoked_at AS session_revoked_at,
           u.id AS user_id,
           u.username AS user_username,
           u.email AS user_email,
           u.display_name AS user_display_name,
           u.role AS user_role,
           u.created_at AS user_created_at,
           u.updated_at AS user_updated_at,
           u.disabled_at AS user_disabled_at
         FROM auth_sessions s
         INNER JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?
           AND s.revoked_at IS NULL
           AND s.expires_at > ?
           AND u.disabled_at IS NULL
         LIMIT 1`,
      )
      .get(tokenHash, nowIso);

    if (!row) return null;

    let lastSeenAt = row.session_last_seen_at;
    const lastSeenMs = Date.parse(row.session_last_seen_at);
    if (!Number.isFinite(lastSeenMs) || now - lastSeenMs >= TOUCH_DEBOUNCE_MS) {
      try {
        db.query('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso, row.session_id);
        lastSeenAt = nowIso;
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
      }
    }

    return {
      user: {
        id: row.user_id,
        username: row.user_username,
        email: row.user_email,
        displayName: row.user_display_name,
        role: row.user_role,
        createdAt: row.user_created_at,
        updatedAt: row.user_updated_at,
        disabledAt: row.user_disabled_at,
      },
      session: {
        id: row.session_id,
        userId: row.session_user_id,
        createdAt: row.session_created_at,
        expiresAt: row.session_expires_at,
        lastSeenAt,
        ipAddress: row.session_ip_address,
        userAgent: row.session_user_agent,
        revokedAt: row.session_revoked_at,
      },
    };
  };

  const revokeSessionByToken = (rawToken: string | undefined, now = Date.now()): boolean => {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 256) return false;
    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const result = db
        .query('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
        .run(nowIso, tokenHash);
      return result.changes > 0;
    });
  };

  const revokeSessionById = (sessionId: string, userId: string, now = Date.now()): boolean => {
    if (!sessionId.trim()) return false;
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const result = db
        .query('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
        .run(nowIso, sessionId, userId);
      return result.changes > 0;
    });
  };

  const revokeOtherSessions = (userId: string, keepSessionId: string, now = Date.now()): number => {
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const result = db
        .query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
        .run(nowIso, userId, keepSessionId);
      return result.changes;
    });
  };

  const revokeAllUserSessions = (userId: string, now = Date.now()): number => {
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const result = db
        .query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(nowIso, userId);
      return result.changes;
    });
  };

  const listUserSessions = (userId: string, now = Date.now()): readonly ForgeAuthSession[] => {
    const nowIso = new Date(now).toISOString();
    return db
      .query<SessionRow, [string, string]>(
        `SELECT id, user_id, created_at, expires_at, last_seen_at, ip_address, user_agent, revoked_at
         FROM auth_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_seen_at DESC, created_at DESC`,
      )
      .all(userId, nowIso)
      .map(toSession);
  };

  const listUsers = (): readonly ForgeAuthUser[] =>
    db
      .query<UserRow, []>(
        `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
         FROM users
         ORDER BY created_at ASC, username ASC`,
      )
      .all()
      .map(toUser);

  const getUserById = (id: string): ForgeAuthUser | null => {
    const row = db
      .query<UserRow, [string]>(
        `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
         FROM users
         WHERE id = ?
         LIMIT 1`,
      )
      .get(id);
    return row ? toUser(row) : null;
  };

  const createUser = async (input: CreateUserInput, now = Date.now()): Promise<ForgeAuthUser> => {
    const username = normalizeUsername(input.username);
    const email = normalizeEmail(input.email);
    const displayName = normalizeDisplayName(input.displayName, username);
    const role: UserRole = input.role ?? 'viewer';
    if (!isUserRole(role)) {
      throw new AuthStoreError('INVALID_INPUT', 400, 'Role must be admin, operator, or viewer.');
    }
    const passwordError = validatePassword(input.password);
    if (passwordError) throw new AuthStoreError('INVALID_INPUT', 400, passwordError);

    const passwordHash = await hashPassword(input.password);
    const nowIso = new Date(now).toISOString();

    return runImmediate(db, () => {
      const id = randomUUID();
      try {
        db.query(
          `INSERT INTO users (id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(id, username, email, displayName, passwordHash, role, nowIso, nowIso);
      } catch (error) {
        if (isUniqueConstraint(error)) {
          throw new AuthStoreError('CONFLICT', 409, 'A user with that username or email already exists.');
        }
        throw error;
      }
      return {
        id,
        username,
        email,
        displayName,
        role,
        createdAt: nowIso,
        updatedAt: nowIso,
        disabledAt: null,
      };
    });
  };

  const updateUser = (id: string, patch: UpdateUserPatch, now = Date.now()): ForgeAuthUser => {
    if (patch.role !== undefined && !isUserRole(patch.role)) {
      throw new AuthStoreError('INVALID_INPUT', 400, 'Role must be admin, operator, or viewer.');
    }
    const nowIso = new Date(now).toISOString();

    return runImmediate(db, () => {
      const existing = db
        .query<UserRow, [string]>(
          `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
           FROM users
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id);
      if (!existing) throw new AuthStoreError('NOT_FOUND', 404, 'User not found.');

      const nextDisplayName =
        patch.displayName !== undefined
          ? normalizeDisplayName(patch.displayName, existing.username)
          : existing.display_name;
      const nextRole = patch.role ?? existing.role;
      const nextDisabledAt =
        patch.disabled === undefined ? existing.disabled_at : patch.disabled ? (existing.disabled_at ?? nowIso) : null;

      const wasActiveAdmin = existing.role === 'admin' && existing.disabled_at === null;
      const willBeActiveAdmin = nextRole === 'admin' && nextDisabledAt === null;

      if (wasActiveAdmin && !willBeActiveAdmin) {
        const activeAdmins =
          db
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled_at IS NULL",
            )
            .get()?.count ?? 0;
        if (activeAdmins <= 1) {
          throw new AuthStoreError('LAST_ADMIN', 400, 'Cannot demote or disable the last active admin.');
        }
      }

      db.query('UPDATE users SET display_name = ?, role = ?, disabled_at = ?, updated_at = ? WHERE id = ?').run(
        nextDisplayName,
        nextRole,
        nextDisabledAt,
        nowIso,
        id,
      );

      if (nextDisabledAt !== null && existing.disabled_at === null) {
        db.query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso, id);
      }

      if (nextRole === 'viewer') {
        db.query('UPDATE api_keys SET revoked_at = ? WHERE created_by_user_id = ? AND revoked_at IS NULL').run(
          nowIso,
          id,
        );
      } else if (existing.role === 'admin' && nextRole === 'operator') {
        const activeKeys = db
          .query<{ id: string; scopes: string }, [string]>(
            'SELECT id, scopes FROM api_keys WHERE created_by_user_id = ? AND revoked_at IS NULL',
          )
          .all(id);
        const revokeKeyStmt = db.query('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL');
        for (const key of activeKeys) {
          if (parseScopesColumn(key.scopes).includes('admin')) {
            revokeKeyStmt.run(nowIso, key.id);
          }
        }
      }

      return {
        id: existing.id,
        username: existing.username,
        email: existing.email,
        displayName: nextDisplayName,
        role: nextRole,
        createdAt: existing.created_at,
        updatedAt: nowIso,
        disabledAt: nextDisabledAt,
      };
    });
  };

  const deleteUser = (id: string, now = Date.now()): boolean => {
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const existing = db
        .query<UserRow, [string]>(
          `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
           FROM users
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id);
      if (!existing) throw new AuthStoreError('NOT_FOUND', 404, 'User not found.');

      if (existing.role === 'admin' && existing.disabled_at === null) {
        const activeAdmins =
          db
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled_at IS NULL",
            )
            .get()?.count ?? 0;
        if (activeAdmins <= 1) {
          throw new AuthStoreError('LAST_ADMIN', 400, 'Cannot delete the last active admin.');
        }
      }

      db.query('UPDATE api_keys SET revoked_at = ? WHERE created_by_user_id = ? AND revoked_at IS NULL').run(
        nowIso,
        id,
      );
      const result = db.query('DELETE FROM users WHERE id = ?').run(id);
      return result.changes > 0;
    });
  };

  const changePassword = async (
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepSessionId?: string,
    now = Date.now(),
  ): Promise<{ readonly revokedSessions: number }> => {
    const passwordError = validatePassword(newPassword);
    if (passwordError) throw new AuthStoreError('INVALID_INPUT', 400, passwordError);

    const existing = db
      .query<UserRow, [string]>(
        `SELECT id, username, email, display_name, password_hash, role, created_at, updated_at, disabled_at
         FROM users
         WHERE id = ?
         LIMIT 1`,
      )
      .get(userId);
    if (!existing) throw new AuthStoreError('NOT_FOUND', 404, 'User not found.');

    const matches = await verifyPassword(currentPassword, existing.password_hash);
    if (!matches) {
      throw new AuthStoreError('INVALID_CREDENTIALS', 401, 'Current password is incorrect.');
    }

    const nextHash = await hashPassword(newPassword);
    const nowIso = new Date(now).toISOString();

    return runImmediate(db, () => {
      db.query('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(nextHash, nowIso, userId);
      const revoked = keepSessionId
        ? db
            .query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL')
            .run(nowIso, userId, keepSessionId).changes
        : db
            .query('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
            .run(nowIso, userId).changes;
      return { revokedSessions: revoked };
    });
  };

  const createApiKey = (
    input: CreateApiKeyInput,
  ): { readonly apiKey: ForgeApiKeyPrincipal; readonly secretKey: string } => {
    const name = input.name.trim();
    if (!name || name.length > 100) {
      throw new AuthStoreError('INVALID_INPUT', 400, 'API key name must be 1–100 characters.');
    }
    const scopes = normalizeScopes(input.scopes);
    const machineId = sanitizeMetaString(input.machineId, 128);
    const nowMs = input.now ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();

    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
      const parsed = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsed) || parsed <= nowMs) {
        throw new AuthStoreError('INVALID_INPUT', 400, 'Expiration must be a valid future timestamp.');
      }
      expiresAt = new Date(parsed).toISOString();
    }

    const { secretKey, keyPrefix, keyHash } = generateApiKey();
    const id = randomUUID();
    const createdByUserId = input.createdByUserId ?? null;

    runImmediate(db, () => {
      db.query(
        `INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes, machine_id, created_by_user_id, created_at, last_used_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ).run(id, name, keyPrefix, keyHash, JSON.stringify(scopes), machineId, createdByUserId, createdAt, expiresAt);
    });

    return {
      secretKey,
      apiKey: {
        id,
        name,
        keyPrefix,
        scopes,
        machineId,
        createdByUserId,
        createdAt,
        lastUsedAt: null,
        expiresAt,
        revokedAt: null,
      },
    };
  };

  const listApiKeys = (filter?: { readonly createdByUserId?: string | undefined }): readonly ForgeApiKeyPrincipal[] => {
    if (filter?.createdByUserId) {
      return db
        .query<ApiKeyRow, [string]>(
          `SELECT id, name, key_prefix, scopes, machine_id, created_by_user_id, created_at, last_used_at, expires_at, revoked_at
           FROM api_keys
           WHERE created_by_user_id = ?
           ORDER BY created_at DESC`,
        )
        .all(filter.createdByUserId)
        .map(toApiKey);
    }
    return db
      .query<ApiKeyRow, []>(
        `SELECT id, name, key_prefix, scopes, machine_id, created_by_user_id, created_at, last_used_at, expires_at, revoked_at
         FROM api_keys
         ORDER BY created_at DESC`,
      )
      .all()
      .map(toApiKey);
  };

  const revokeApiKey = (
    id: string,
    actor: { readonly userId: string | null; readonly isAdmin: boolean },
    now = Date.now(),
  ): ForgeApiKeyPrincipal => {
    const nowIso = new Date(now).toISOString();
    return runImmediate(db, () => {
      const existing = db
        .query<ApiKeyRow, [string]>(
          `SELECT id, name, key_prefix, scopes, machine_id, created_by_user_id, created_at, last_used_at, expires_at, revoked_at
           FROM api_keys
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id);
      if (!existing) throw new AuthStoreError('NOT_FOUND', 404, 'API key not found.');
      if (!actor.isAdmin && existing.created_by_user_id !== actor.userId) {
        throw new AuthStoreError('FORBIDDEN', 403, 'You do not have permission to revoke this API key.');
      }
      const revokedAt = existing.revoked_at ?? nowIso;
      if (existing.revoked_at === null) {
        db.query('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(revokedAt, id);
      }
      return toApiKey({ ...existing, revoked_at: revokedAt });
    });
  };

  const authenticateApiKey = (rawKey: string | undefined, now = Date.now()): ForgeApiKeyPrincipal | null => {
    if (!rawKey || !rawKey.startsWith(API_KEY_PREFIX) || rawKey.length < 24 || rawKey.length > 256) return null;
    const keyHash = sha256Hex(rawKey);
    const nowIso = new Date(now).toISOString();
    const row = db
      .query<ApiKeyWithCreatorRow, [string, string]>(
        `SELECT
           k.id,
           k.name,
           k.key_prefix,
           k.scopes,
           k.machine_id,
           k.created_by_user_id,
           k.created_at,
           k.last_used_at,
           k.expires_at,
           k.revoked_at,
           u.role AS creator_role
         FROM api_keys k
         LEFT JOIN users u ON u.id = k.created_by_user_id
         WHERE k.key_hash = ?
           AND k.revoked_at IS NULL
           AND (k.expires_at IS NULL OR k.expires_at > ?)
           AND (u.id IS NULL OR u.disabled_at IS NULL)
         LIMIT 1`,
      )
      .get(keyHash, nowIso);

    if (!row) return null;
    if (row.creator_role === 'viewer') return null;

    const scopes = parseScopesColumn(row.scopes);
    if (scopes.includes('admin') && row.creator_role !== null && row.creator_role !== 'admin') {
      return null;
    }

    let lastUsedAt = row.last_used_at;
    const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
    if (!Number.isFinite(lastUsedMs) || now - lastUsedMs >= TOUCH_DEBOUNCE_MS) {
      try {
        db.query('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(nowIso, row.id);
        lastUsedAt = nowIso;
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
      }
    }

    return toApiKey({ ...row, last_used_at: lastUsedAt });
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };

  return {
    databasePath,
    sessionTtlDays,
    countUsers,
    hasUsers,
    ensureEnvAdmin,
    bootstrapAdmin,
    authenticatePassword,
    createSessionForUser,
    validateSession,
    revokeSessionByToken,
    revokeSessionById,
    revokeOtherSessions,
    revokeAllUserSessions,
    listUserSessions,
    listUsers,
    getUserById,
    createUser,
    updateUser,
    deleteUser,
    changePassword,
    createApiKey,
    listApiKeys,
    revokeApiKey,
    authenticateApiKey,
    close,
  };
};

let singleton: { readonly databasePath: string; readonly store: AuthStore } | null = null;
let shutdownHookInstalled = false;

export const closeAuthStore = (): void => {
  if (!singleton) return;
  const current = singleton;
  singleton = null;
  current.store.close();
};

export const getAuthStore = (env: NodeJS.ProcessEnv = process.env): AuthStore => {
  const databasePath = resolveAuthDatabasePath({}, env);
  if (singleton && singleton.databasePath === databasePath) return singleton.store;
  if (singleton) closeAuthStore();
  const store = openAuthStore({ databasePath, env });
  singleton = { databasePath, store };
  if (!shutdownHookInstalled) {
    shutdownHookInstalled = true;
    process.once('sveltekit:shutdown', () => closeAuthStore());
  }
  return store;
};

if (import.meta.hot) {
  import.meta.hot.dispose(() => closeAuthStore());
}
