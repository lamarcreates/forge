import { json, type RequestEvent } from '@sveltejs/kit';
import {
  DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
  DEFAULT_HEARTBEAT_STALE_SECONDS,
  DEFAULT_JOB_LEASE_SECONDS,
  DEFAULT_STORAGE_CRIT_PERCENT,
  DEFAULT_STORAGE_WARN_PERCENT,
  type ForgeStatusConfig,
} from '#lib/shared/forge';
import { releaseVersion } from '#lib/shared/version';
import { noStoreHeaders } from './auth-guard';
import { resolveAuthDatabasePath } from './auth-store';
import { openForgeStore, type ForgeStore } from './store';

export { openForgeStore, type ForgeStore, type ForgeStoreOptions } from './store';

const parseBoundedIntEnv = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
};

export const getForgeConfig = (env: NodeJS.ProcessEnv = process.env): ForgeStatusConfig => {
  const heartbeatStaleSeconds = parseBoundedIntEnv(
    env.FORGE_HEARTBEAT_STALE_SECONDS,
    DEFAULT_HEARTBEAT_STALE_SECONDS,
    1,
    86_400,
  );
  const rawOffline = parseBoundedIntEnv(
    env.FORGE_HEARTBEAT_OFFLINE_SECONDS,
    DEFAULT_HEARTBEAT_OFFLINE_SECONDS,
    2,
    86_400,
  );
  const heartbeatOfflineSeconds = Math.max(heartbeatStaleSeconds + 1, rawOffline);

  const storageWarnPercent = parseBoundedIntEnv(env.FORGE_STORAGE_WARN_PERCENT, DEFAULT_STORAGE_WARN_PERCENT, 1, 99);
  const rawCrit = parseBoundedIntEnv(env.FORGE_STORAGE_CRIT_PERCENT, DEFAULT_STORAGE_CRIT_PERCENT, 1, 100);
  const storageCritPercent = Math.max(storageWarnPercent, rawCrit);

  const jobLeaseSeconds = parseBoundedIntEnv(env.FORGE_JOB_LEASE_SECONDS, DEFAULT_JOB_LEASE_SECONDS, 10, 600);

  return {
    heartbeatStaleSeconds,
    heartbeatOfflineSeconds,
    storageWarnPercent,
    storageCritPercent,
    jobLeaseSeconds,
  };
};

let singleton: { readonly cacheKey: string; readonly store: ForgeStore } | null = null;
let shutdownHookInstalled = false;

export const closeForgeStore = (): void => {
  if (!singleton) return;
  const current = singleton;
  singleton = null;
  current.store.close();
};

export const getForgeStore = (env: NodeJS.ProcessEnv = process.env): ForgeStore => {
  const databasePath = resolveAuthDatabasePath({}, env);
  const config = getForgeConfig(env);
  const cacheKey = `${databasePath}|${config.heartbeatStaleSeconds}|${config.heartbeatOfflineSeconds}|${config.storageWarnPercent}|${config.storageCritPercent}|${config.jobLeaseSeconds}`;
  if (singleton && singleton.cacheKey === cacheKey) return singleton.store;
  if (singleton) closeForgeStore();
  const store = openForgeStore({ databasePath, env, config });
  singleton = { cacheKey, store };
  if (!shutdownHookInstalled) {
    shutdownHookInstalled = true;
    process.once('sveltekit:shutdown', () => closeForgeStore());
  }
  return store;
};

export const handleForgeHealthRequest = async ({ locals }: Pick<RequestEvent, 'locals'>): Promise<Response> => {
  try {
    const summary = getForgeStore().getHealthSummary();
    if (!locals.dashboardAuthenticated && !locals.apiKey) {
      return json({ status: 'ok' }, { status: 200, headers: noStoreHeaders });
    }
    return json(
      {
        status: 'ok',
        product: 'forge',
        version: releaseVersion,
        devices: summary.devices,
        machines: summary.machines,
        onlineMachines: summary.onlineMachines,
        activeWorkloads: summary.activeWorkloads,
        queuedJobs: summary.queuedJobs,
        activeSubscriptions: summary.activeSubscriptions,
      },
      { status: 200, headers: noStoreHeaders },
    );
  } catch {
    return json({ status: 'unavailable' }, { status: 503, headers: noStoreHeaders });
  }
};

if (import.meta.hot) {
  import.meta.hot.dispose(() => closeForgeStore());
}
