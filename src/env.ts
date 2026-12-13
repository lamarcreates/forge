import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
  FORGE_ADMIN_USERNAME: {
    description: 'Optional initial admin username for idempotent first-run bootstrap.',
    schema: (value) => value,
  },
  FORGE_ADMIN_EMAIL: {
    description: 'Optional initial admin email for idempotent first-run bootstrap.',
    schema: (value) => value,
  },
  FORGE_ADMIN_PASSWORD: {
    description: 'Optional initial admin password for idempotent first-run bootstrap.',
    schema: (value) => value,
  },
  FORGE_ALLOW_REGISTRATION: {
    description: 'Optional boolean flag for self-registration (default false).',
    schema: (value) => value,
  },
  FORGE_SESSION_TTL_DAYS: {
    description: 'Session lifetime in days (default 30).',
    schema: (value) => value,
  },
  FORGE_DASHBOARD_PASSCODE: {
    description: 'Optional passcode for Cloudflare hosted dashboards.',
    schema: (value) => value,
  },
  TOKEN_TRACKER_DASHBOARD_PASSCODE: {
    description: 'Legacy fallback for FORGE_DASHBOARD_PASSCODE.',
    schema: (value) => value,
  },
});
