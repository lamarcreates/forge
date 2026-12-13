// Cloudflare bindings for the hosted dashboard (see alchemy.run.ts).
// Self-hosted Bun builds run without a platform.
export type ForgeUserRole = 'admin' | 'operator' | 'viewer';

export interface ForgeAuthUser {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: ForgeUserRole;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly disabledAt: string | null;
}

export interface ForgeAuthSession {
  readonly id: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastSeenAt: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly revokedAt: string | null;
}

export interface ForgeApiKeyPrincipal {
  readonly id: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly machineId: string | null;
  readonly createdByUserId: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

declare global {
  namespace App {
    interface Locals {
      passcodeEnabled: boolean;
      dashboardAuthenticated: boolean;
      user?: ForgeAuthUser | null;
      session?: ForgeAuthSession | null;
      apiKey?: ForgeApiKeyPrincipal | null;
      authMethod?: 'session' | 'api_key' | 'passcode' | null;
      setupRequired?: boolean;
    }
    interface Platform {
      env: {
        readonly HUB: { fetch(request: Request): Promise<Response> };
        readonly FORGE_DASHBOARD_PASSCODE?: string;
        readonly TOKEN_TRACKER_DASHBOARD_PASSCODE?: string;
        readonly LOGIN_RATE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
      };
    }
  }
}

export {};
