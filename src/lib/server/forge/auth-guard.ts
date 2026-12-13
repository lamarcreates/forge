import { json } from '@sveltejs/kit';
import type { ForgeApiKeyPrincipal, ForgeAuthSession, ForgeAuthUser, ForgeUserRole } from '../../../app';

export const ALL_API_KEY_SCOPES = [
  'telemetry:write',
  'workloads:write',
  'jobs:worker',
  'jobs:submit',
  'storage:write',
  'tokens:sync',
  'admin',
] as const;

export type ApiKeyScope = (typeof ALL_API_KEY_SCOPES)[number];

export const ALL_USER_ROLES = ['admin', 'operator', 'viewer'] as const;

export type UserRole = ForgeUserRole;

const SCOPE_SET = new Set<string>(ALL_API_KEY_SCOPES);
const ROLE_SET = new Set<string>(ALL_USER_ROLES);

export const isApiKeyScope = (value: string): value is ApiKeyScope => SCOPE_SET.has(value);
export const isUserRole = (value: string): value is UserRole => ROLE_SET.has(value);

export const noStoreHeaders = { 'cache-control': 'private, no-store' } as const;

export const DEFAULT_SESSION_TTL_DAYS = 30;
const MIN_SESSION_TTL_DAYS = 1;
const MAX_SESSION_TTL_DAYS = 365;

export const parseSessionTtlDays = (env: NodeJS.ProcessEnv = process.env): number => {
  const raw = env.FORGE_SESSION_TTL_DAYS?.trim();
  if (!raw) return DEFAULT_SESSION_TTL_DAYS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_SESSION_TTL_DAYS) return DEFAULT_SESSION_TTL_DAYS;
  return Math.min(parsed, MAX_SESSION_TTL_DAYS);
};

export const sessionMaxAgeSeconds = (env: NodeJS.ProcessEnv = process.env): number =>
  parseSessionTtlDays(env) * 24 * 60 * 60;

export const authErrorResponse = (
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response =>
  json(
    {
      error: {
        code,
        message,
        ...extra,
      },
    },
    {
      status,
      headers: {
        ...noStoreHeaders,
        ...extraHeaders,
      },
    },
  );

export type RequireUserResult =
  | { readonly ok: true; readonly user: ForgeAuthUser; readonly session: ForgeAuthSession }
  | { readonly ok: false; readonly response: Response };

export const requireUser = (locals: App.Locals): RequireUserResult => {
  if (!locals.user || !locals.session) {
    return {
      ok: false,
      response: authErrorResponse(401, 'UNAUTHORIZED', 'Authentication required.'),
    };
  }
  return { ok: true, user: locals.user, session: locals.session };
};

export const requireRole = (locals: App.Locals, roles: readonly UserRole[]): RequireUserResult => {
  const result = requireUser(locals);
  if (!result.ok) return result;
  if (!roles.includes(result.user.role)) {
    return {
      ok: false,
      response: authErrorResponse(403, 'FORBIDDEN', 'Insufficient permissions.'),
    };
  }
  return result;
};

export interface SessionOrApiKeyOptions {
  readonly scopes?: readonly ApiKeyScope[] | undefined;
  readonly anyScope?: readonly ApiKeyScope[] | undefined;
  readonly roles?: readonly UserRole[] | undefined;
}

export type RequireSessionOrApiKeyResult =
  | {
      readonly ok: true;
      readonly authMethod: 'session';
      readonly user: ForgeAuthUser;
      readonly session: ForgeAuthSession;
      readonly apiKey: null;
    }
  | {
      readonly ok: true;
      readonly authMethod: 'api_key';
      readonly user: null;
      readonly session: null;
      readonly apiKey: ForgeApiKeyPrincipal;
    }
  | { readonly ok: false; readonly response: Response };

export const apiKeyHasScope = (apiKey: Pick<ForgeApiKeyPrincipal, 'scopes'>, scope: ApiKeyScope): boolean =>
  apiKey.scopes.includes('admin') || apiKey.scopes.includes(scope);

export const requireSessionOrApiKey = (
  locals: App.Locals,
  options: SessionOrApiKeyOptions = {},
): RequireSessionOrApiKeyResult => {
  if (locals.apiKey) {
    const { apiKey } = locals;
    if (!apiKey.scopes.includes('admin')) {
      if (options.scopes) {
        const missing = options.scopes.find((scope) => !apiKey.scopes.includes(scope));
        if (missing) {
          return {
            ok: false,
            response: authErrorResponse(403, 'INSUFFICIENT_SCOPE', `API key is missing required scope "${missing}".`, {
              required: missing,
            }),
          };
        }
      }
      if (options.anyScope && options.anyScope.length > 0) {
        const matched = options.anyScope.some((scope) => apiKey.scopes.includes(scope));
        if (!matched) {
          const required = options.anyScope[0];
          return {
            ok: false,
            response: authErrorResponse(403, 'INSUFFICIENT_SCOPE', `API key is missing required scope "${required}".`, {
              required,
            }),
          };
        }
      }
    }
    return {
      ok: true,
      authMethod: 'api_key',
      user: null,
      session: null,
      apiKey,
    };
  }

  if (locals.user && locals.session) {
    const allowedRoles = options.roles ?? (['admin', 'operator'] as const);
    if (!allowedRoles.includes(locals.user.role)) {
      return {
        ok: false,
        response: authErrorResponse(403, 'FORBIDDEN', 'Insufficient permissions.'),
      };
    }
    return {
      ok: true,
      authMethod: 'session',
      user: locals.user,
      session: locals.session,
      apiKey: null,
    };
  }

  return {
    ok: false,
    response: authErrorResponse(401, 'UNAUTHORIZED', 'Authentication required.'),
  };
};
