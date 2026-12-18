import * as Alchemy from 'alchemy';
import * as Command from 'alchemy/Command';
import { Config, Effect, Layer } from 'effect';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { scheduledEnvironment } from './src/cli/scheduler.ts';
import { configDirectory } from './src/cli/state.ts';
import { DashboardService, dashboardServiceProvider } from './src/deploy/dashboard-service.ts';

// The self-hosted hub on this machine: build the dashboard, install it outside
// the checkout, and keep it running as a user service. Usage data, the pairing
// secret, and pricing stay in the usual private data directory.
export default Alchemy.Stack(
  'ForgeLocal',
  {
    providers: Layer.mergeAll(Command.providers(), dashboardServiceProvider()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const host = yield* Config.String('HOST').pipe(Config.withDefault('127.0.0.1'));
    const port = yield* Config.Port('PORT').pipe(Config.withDefault(8787));
    const origin = yield* Config.String('ORIGIN').pipe(Config.withDefault(''));
    const name = stage === 'local' ? 'forge-dashboard' : `forge-dashboard-${stage}`;
    const build = yield* Command.Build('DashboardBuild', {
      command: 'bun run build',
      outdir: 'build',
      memo: { include: ['src/**', 'static/**', 'package.json', 'bun.lock', 'patches/**', 'vite.config.ts'] },
    });
    const passthrough = [
      'BODY_SIZE_LIMIT',
      'XDG_CACHE_HOME',
      'FORGE_DATA_DIR',
      'FORGE_CONFIG_DIR',
      'FORGE_DOWNLOAD_DIR',
      'FORGE_PAIRING_SECRET',
      'FORGE_ADMIN_USERNAME',
      'FORGE_ADMIN_EMAIL',
      'FORGE_ADMIN_PASSWORD',
      'FORGE_ALLOW_REGISTRATION',
      'FORGE_SESSION_TTL_DAYS',
      'FORGE_HEARTBEAT_STALE_SECONDS',
      'FORGE_HEARTBEAT_OFFLINE_SECONDS',
      'FORGE_STORAGE_WARN_PERCENT',
      'FORGE_STORAGE_CRIT_PERCENT',
      'FORGE_JOB_LEASE_SECONDS',
      'FORGE_DASHBOARD_PASSCODE',
      'FORGE_T3_DATA_DIR',
      'FORGE_T3_URL',
      'FORGE_TRACES_URL',
      'FORGE_TRACES_USER',
      'FORGE_TRACES_PASSWORD_FILE',
      'FORGE_TRACES_SINCE',
      'FORGE_TRACES_INTERVAL_MINUTES',
      'FORGE_TRACES_PROJECTS',
      'TOKEN_TRACKER_DOWNLOAD_DIR',
      'TOKEN_TRACKER_PAIRING_SECRET',
      'TOKEN_TRACKER_DASHBOARD_PASSCODE',
      'TOKEN_TRACKER_T3_DATA_DIR',
      'TOKEN_TRACKER_T3_URL',
      // Self-hosted trace source (src/lib/server/traces): the hub reads usage
      // from ClickHouse instead of this machine's logs.
      'TOKEN_TRACKER_TRACES_URL',
      'TOKEN_TRACKER_TRACES_USER',
      'TOKEN_TRACKER_TRACES_PASSWORD_FILE',
      'TOKEN_TRACKER_TRACES_SINCE',
      'TOKEN_TRACKER_TRACES_INTERVAL_MINUTES',
      'TOKEN_TRACKER_TRACES_PROJECTS',
    ].flatMap((key) => {
      const value = process.env[key];
      return value ? [[key, value] as const] : [];
    });
    const service = yield* DashboardService('Dashboard', {
      name,
      build: build.outdir,
      revision: build.hash.output,
      appDirectory: join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), name),
      bun: process.execPath,
      host,
      port,
      environment: Object.fromEntries([
        ...scheduledEnvironment(configDirectory()).map(({ name, value }) => [name, value] as const),
        ...passthrough,
        ...(origin ? [['ORIGIN', origin] as const] : []),
      ]),
    });
    return { url: service.url, unit: service.unit };
  }),
);
