import type { RequestEvent } from '@sveltejs/kit';
import { FORGE_DASHBOARD_PASSCODE, TOKEN_TRACKER_DASHBOARD_PASSCODE } from '$app/env/private';
import { allowDashboardBrowserAdmin } from '../auth';
import type { ForgeAuthProvider } from '../dashboard-handle';
import { getAuthStore } from '../forge/auth-store';
import { handleForgeHealthRequest } from '../forge/runtime';

export const dashboardPasscode = (_event: RequestEvent) =>
  FORGE_DASHBOARD_PASSCODE ?? TOKEN_TRACKER_DASHBOARD_PASSCODE ?? null;

export const dashboardAuth: ForgeAuthProvider = {
  ensureReady: async () => {
    await getAuthStore().ensureEnvAdmin();
  },
  hasUsers: () => getAuthStore().hasUsers(),
  validateSession: (rawToken) => getAuthStore().validateSession(rawToken),
  authenticateApiKey: (rawKey) => getAuthStore().authenticateApiKey(rawKey),
};

// Hooks import this module on every route. Opening settings or signing in must
// not start the accounting hub (SQLite migrations, collectors, or view warmer).
export const handleHubRequest = async ({ request, locals }: RequestEvent) => {
  const { handleRpcRequest } = await import('../rpc/server');
  return handleRpcRequest(request, !locals.dashboardAuthenticated, allowDashboardBrowserAdmin(locals));
};

export const handleHealthRequest = (event: RequestEvent) => handleForgeHealthRequest(event);

// Seed an optional FORGE_ADMIN_* user idempotently on startup and ensure the
// collector pairing secret exists on disk without starting the heavy
// accounting hub unless a trace source is configured.
export const startHub = async () => {
  await getAuthStore().ensureEnvAdmin();
  const { ensurePairingSecret, startRpcServer } = await import('../rpc/server');
  await ensurePairingSecret();
  if (!(process.env.FORGE_TRACES_URL ?? process.env.TOKEN_TRACKER_TRACES_URL)?.trim()) return;
  await startRpcServer();
};

// The Bun hub's GetPricingCatalog reads this same validated, revision-aware
// file. Rendering the editor does not need a device identity or a usage DB.
export const readPricingCatalog = async ({ request, locals }: RequestEvent) => {
  if (!locals.dashboardAuthenticated) throw new Error('Sign in to access the dashboard.');
  request.signal.throwIfAborted();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const read = async () => {
    const [Effect, { loadPricing }] = await Promise.all([import('effect/Effect'), import('../usage/pricing-runtime')]);
    signal.throwIfAborted();
    const { info } = await Effect.runPromise(loadPricing(), { signal });
    return { info, secretRequired: !allowDashboardBrowserAdmin(locals) };
  };
  // Bound the cold import as well as storage, without cancelling a catalog
  // read that may also serve other requests.
  const interrupted = Promise.withResolvers<never>();
  const abort = () =>
    interrupted.reject(
      request.signal.aborted ? request.signal.reason : new Error('The dashboard took too long to respond. Try again.'),
    );
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([read(), interrupted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
};

// Only offer credential management on the configured HTTPS origin. The tailnet
// (and the dashboard session when enabled) is the self-hosted admin boundary.
export const supportsCursorKey = (url: URL) =>
  url.protocol === 'https:' && url.origin === process.env.ORIGIN?.replace(/\/$/, '');
export const cursorKeyConfigured = async () => (await import('../usage/cursor-settings')).cursorKeyConfigured();
export const saveCursorKey = async (key: string) => (await import('../usage/cursor-settings')).saveCursorKey(key);
