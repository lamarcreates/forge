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
  FORGE_HEARTBEAT_STALE_SECONDS: {
    description: 'Seconds after last heartbeat before a machine becomes degraded/stale (default 60).',
    schema: (value) => value,
  },
  FORGE_HEARTBEAT_OFFLINE_SECONDS: {
    description: 'Seconds after last heartbeat before a machine becomes offline (default 120).',
    schema: (value) => value,
  },
  FORGE_STORAGE_WARN_PERCENT: {
    description: 'Disk utilization percentage threshold for warning health (default 80).',
    schema: (value) => value,
  },
  FORGE_STORAGE_CRIT_PERCENT: {
    description: 'Disk utilization percentage threshold for critical health (default 90).',
    schema: (value) => value,
  },
  FORGE_JOB_LEASE_SECONDS: {
    description: 'Default Forge job lease duration in seconds (default 60).',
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
