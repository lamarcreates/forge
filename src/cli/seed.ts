import { Effect } from 'effect';
import { Command, Flag } from 'effect/cli';
import type {
  ClaimedForgeJob,
  ForgeJob,
  ForgeJobListResponse,
  HeartbeatResponse,
  MachineHeartbeatInput,
  StorageVolumeInput,
  SubscriptionCreateInput,
  SubscriptionListResponse,
  SubscriptionSnapshotInput,
  SubscriptionView,
  WorkloadInput,
} from '../lib/shared/forge';
import { releaseVersion } from '../lib/shared/version';
import {
  ForgeCliApiError,
  forgeConnectionFlags,
  forgeFetch,
  resolveForgeApiKey,
  resolveForgeUrl,
  toCliFailure,
  truth,
  writeStdout,
} from './api-client';
import { CliFailure } from './state';

const GiB = 1024 ** 3;
const TiB = 1024 ** 4;
const SEED_JOB_PAGE_LIMIT = 200;
const MAX_SEED_EXISTING_PAGES = 25;
const MAX_SEED_QUEUED_SCAN_PAGES = 10;
const CRITICAL_PRIORITY_THRESHOLD = 80;

const fetchPaginatedJobs = async (params: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly query: string;
  readonly maxPages: number;
  readonly failFastOnExceed?: boolean;
}): Promise<{ readonly jobs: ForgeJob[]; readonly truncated: boolean }> => {
  const jobsById = new Map<string, ForgeJob>();
  for (let page = 1; page <= params.maxPages; page++) {
    const res = await forgeFetch<ForgeJobListResponse>({
      baseUrl: params.baseUrl,
      apiKey: params.apiKey,
      path: `/api/jobs?${params.query}&limit=${SEED_JOB_PAGE_LIMIT}&page=${page}`,
      method: 'GET',
    });
    const prevSize = jobsById.size;
    for (const job of res.jobs) {
      jobsById.set(job.id, job);
    }
    if (jobsById.size >= res.total) {
      return { jobs: [...jobsById.values()], truncated: false };
    }
    if (res.jobs.length === 0 || jobsById.size === prevSize) {
      return { jobs: [...jobsById.values()], truncated: true };
    }
    if (params.failFastOnExceed && res.total > params.maxPages * SEED_JOB_PAGE_LIMIT) {
      return { jobs: [...jobsById.values()], truncated: true };
    }
  }
  return { jobs: [...jobsById.values()], truncated: true };
};

interface SeedMachineBlueprint {
  base: Omit<MachineHeartbeatInput, 'cpuPercent' | 'memoryUsedBytes' | 'loadAvg' | 'storage' | 'workloads'>;
  samples: Array<{
    cpuPercent: number;
    memoryUsedBytes: number;
    loadAvg: [number, number, number];
  }>;
  storage: StorageVolumeInput[];
  workloads: WorkloadInput[];
}

const buildSeedMachines = (nowIso: string): SeedMachineBlueprint[] => [
  {
    base: {
      machineId: 'seed-gpu-box-01',
      hostname: 'atlas-gpu-01.forge.local',
      displayName: 'Atlas GPU Rig',
      os: 'linux',
      arch: 'x64',
      ipAddress: '10.24.1.11',
      tags: ['gpu', 'linux', 'inference'],
      cpuCores: 32,
      cpuModel: 'AMD Ryzen 9 9950X 16-Core Processor',
      memoryTotalBytes: 128 * GiB,
      uptimeSeconds: 412_800,
      maxConcurrency: 6,
      harnesses: ['claude', 'codex', 'pi', 'antigravity'],
      agentVersion: releaseVersion,
      status: 'online',
    },
    samples: [
      { cpuPercent: 54.2, memoryUsedBytes: 68 * GiB, loadAvg: [6.4, 5.9, 5.2] },
      { cpuPercent: 68.7, memoryUsedBytes: 76 * GiB, loadAvg: [8.1, 7.3, 6.1] },
      { cpuPercent: 74.5, memoryUsedBytes: 82 * GiB, loadAvg: [9.2, 8.0, 6.9] },
    ],
    storage: [
      {
        mountPoint: '/',
        deviceName: '/dev/nvme0n1p2',
        filesystem: 'ext4',
        label: 'System NVMe',
        totalBytes: 2 * TiB,
        usedBytes: Math.round(0.92 * TiB),
        availableBytes: 2 * TiB - Math.round(0.92 * TiB),
      },
      {
        mountPoint: '/mnt/scratch',
        deviceName: '/dev/nvme1n1p1',
        filesystem: 'xfs',
        label: 'Scratch NVMe',
        totalBytes: 4 * TiB,
        usedBytes: Math.round(3.36 * TiB), // 84% -> warning
        availableBytes: 4 * TiB - Math.round(3.36 * TiB),
      },
    ],
    workloads: [
      {
        id: 'seed-wl-claude-01',
        title: 'Claude Code: Refactor distributed scheduler',
        description: 'Auditing lease reclamation and queue priority lanes in Forge.',
        kind: 'agent',
        harness: 'claude',
        status: 'running',
        progressPercent: 68,
        progressMessage: 'Running concurrent claim stress tests',
        pid: 41288,
        command: 'claude --model claude-opus-4-6 --project /srv/forge',
        project: 'lamarcreates/forge',
        traceUrl: 'https://traces.forge.local/runs/seed-wl-claude-01',
        t3ThreadId: 't3-thread-forge-sched-01',
        t3ThreadUrl: 'https://t3.chat/thread/t3-thread-forge-sched-01',
        metadata: {
          branch: 'main',
          model: 'claude-opus-4-6',
          environment: 'seed',
        },
        logTail: [
          `[${nowIso}] [claude] Analyzing src/lib/server/forge/store.ts`,
          `[${nowIso}] [claude] Verified BEGIN IMMEDIATE claim isolation across 16 workers`,
          `[${nowIso}] [claude] Running bun test tests/forge/queue.test.ts (pass)`,
        ].join('\n'),
        startedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
      },
      {
        id: 'seed-wl-antigravity-04',
        title: 'Antigravity: Fleet UI telemetry verification',
        description: 'Inspecting real-time sparkline rendering and subscription quota bars.',
        kind: 'agent',
        harness: 'antigravity',
        status: 'running',
        progressPercent: 42,
        progressMessage: 'Validating storage threshold alerts',
        pid: 41904,
        command: 'agy run --workspace /srv/forge --check ui',
        project: 'lamarcreates/forge',
        traceUrl: 'https://traces.forge.local/runs/seed-wl-antigravity-04',
        metadata: {
          mode: 'autonomous',
          environment: 'seed',
        },
        logTail: [
          `[${nowIso}] [antigravity] Loaded /api/machines & /api/subscriptions`,
          `[${nowIso}] [antigravity] Checking quota progress bar accessibility`,
        ].join('\n'),
        startedAt: new Date(Date.now() - 9 * 60_000).toISOString(),
      },
    ],
  },
  {
    base: {
      machineId: 'seed-mac-studio-01',
      hostname: 'studio-ultra.forge.local',
      displayName: 'Studio Ultra M4',
      os: 'darwin',
      arch: 'arm64',
      ipAddress: '10.24.1.18',
      tags: ['macos', 'studio', 'local-dev'],
      cpuCores: 24,
      cpuModel: 'Apple M4 Max',
      memoryTotalBytes: 128 * GiB,
      uptimeSeconds: 864_320,
      maxConcurrency: 4,
      harnesses: ['claude', 'codex', 'cursor', 'antigravity'],
      agentVersion: releaseVersion,
      status: 'online',
    },
    samples: [
      { cpuPercent: 31.4, memoryUsedBytes: 52 * GiB, loadAvg: [3.2, 2.9, 2.7] },
      { cpuPercent: 46.8, memoryUsedBytes: 58 * GiB, loadAvg: [4.5, 3.8, 3.1] },
      { cpuPercent: 52.1, memoryUsedBytes: 61 * GiB, loadAvg: [4.9, 4.2, 3.6] },
    ],
    storage: [
      {
        mountPoint: '/',
        deviceName: '/dev/disk3s1s1',
        filesystem: 'apfs',
        label: 'Macintosh HD',
        totalBytes: 4 * TiB,
        usedBytes: Math.round(2.12 * TiB), // 53% -> healthy
        availableBytes: 4 * TiB - Math.round(2.12 * TiB),
      },
    ],
    workloads: [
      {
        id: 'seed-wl-codex-02',
        title: 'Codex: Build standalone Forge CLI artifacts',
        description: 'Compiling and smoke-testing standalone Bun CLI binaries.',
        kind: 'agent',
        harness: 'codex',
        status: 'running',
        progressPercent: 81,
        progressMessage: 'Verifying CLI subcommand parity',
        pid: 28412,
        command: 'codex exec --cwd ~/dev/forge',
        project: 'lamarcreates/forge',
        traceUrl: 'https://traces.forge.local/runs/seed-wl-codex-02',
        metadata: {
          target: 'darwin-arm64',
          environment: 'seed',
        },
        logTail: [
          `[${nowIso}] [codex] Running bun run build:cli`,
          `[${nowIso}] [codex] Compiled dist/forge cleanly`,
        ].join('\n'),
        startedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      },
      {
        id: 'seed-wl-cursor-03',
        title: 'Cursor: Interactive dashboard CSS polish',
        description: 'Refining dark-mode contrast and keyboard navigation in Activity view.',
        kind: 'agent',
        harness: 'cursor',
        status: 'paused',
        progressPercent: 55,
        progressMessage: 'Waiting for visual review',
        pid: 29103,
        command: 'cursor-agent --workspace ~/dev/forge',
        project: 'lamarcreates/forge',
        metadata: {
          editor: 'cursor',
          environment: 'seed',
        },
        logTail: `[${nowIso}] [cursor] Saved updated Activity drawer tokens`,
        startedAt: new Date(Date.now() - 35 * 60_000).toISOString(),
      },
    ],
  },
  {
    base: {
      machineId: 'seed-build-node-01',
      hostname: 'build-arm-01.forge.local',
      displayName: 'Forge Build Runner 01',
      os: 'linux',
      arch: 'arm64',
      ipAddress: '10.24.1.24',
      tags: ['linux', 'ci', 'build'],
      cpuCores: 16,
      cpuModel: 'Ampere Altra Neoverse-N1',
      memoryTotalBytes: 64 * GiB,
      uptimeSeconds: 1_240_500,
      maxConcurrency: 4,
      harnesses: ['claude', 'grok', 'muse'],
      agentVersion: releaseVersion,
      status: 'online',
    },
    samples: [
      { cpuPercent: 11.2, memoryUsedBytes: 14 * GiB, loadAvg: [0.6, 0.7, 0.8] },
      { cpuPercent: 14.8, memoryUsedBytes: 15 * GiB, loadAvg: [0.8, 0.7, 0.7] },
      { cpuPercent: 12.4, memoryUsedBytes: 15 * GiB, loadAvg: [0.7, 0.7, 0.7] },
    ],
    storage: [
      {
        mountPoint: '/',
        deviceName: '/dev/vda1',
        filesystem: 'ext4',
        label: 'Runner Root',
        totalBytes: 512 * GiB,
        usedBytes: Math.round(184 * GiB), // ~36% -> healthy
        availableBytes: 512 * GiB - Math.round(184 * GiB),
      },
    ],
    workloads: [], // Intentionally idle so fleet KPI shows idle nodes cleanly.
  },
  {
    base: {
      machineId: 'seed-nas-box-01',
      hostname: 'vault-nas.forge.local',
      displayName: 'Vault NAS Archive',
      os: 'linux',
      arch: 'x64',
      ipAddress: '10.24.1.50',
      tags: ['nas', 'backup', 'storage'],
      cpuCores: 8,
      cpuModel: 'Intel Xeon E-2388G',
      memoryTotalBytes: 64 * GiB,
      uptimeSeconds: 2_890_100,
      maxConcurrency: 2,
      harnesses: ['pi'],
      agentVersion: releaseVersion,
      status: 'degraded',
    },
    samples: [
      { cpuPercent: 22.1, memoryUsedBytes: 38 * GiB, loadAvg: [1.8, 1.6, 1.5] },
      { cpuPercent: 26.5, memoryUsedBytes: 40 * GiB, loadAvg: [2.1, 1.9, 1.7] },
      { cpuPercent: 24.3, memoryUsedBytes: 41 * GiB, loadAvg: [1.9, 1.8, 1.7] },
    ],
    storage: [
      {
        mountPoint: '/',
        deviceName: '/dev/sda2',
        filesystem: 'ext4',
        label: 'NAS OS Mirror',
        totalBytes: 256 * GiB,
        usedBytes: Math.round(98 * GiB), // ~38% -> healthy
        availableBytes: 256 * GiB - Math.round(98 * GiB),
      },
      {
        mountPoint: '/mnt/archive',
        deviceName: 'tank/backups',
        filesystem: 'zfs',
        label: 'NAS Archive Pool',
        totalBytes: 16 * TiB,
        usedBytes: Math.round(14.88 * TiB), // 93% -> critical (causes degraded ONLY on this NAS node)
        availableBytes: 16 * TiB - Math.round(14.88 * TiB),
      },
    ],
    workloads: [
      {
        id: 'seed-wl-backup-05',
        title: 'Nightly SQLite & trace snapshot sync',
        description: 'Completed incremental ZFS snapshot replication for Forge backups.',
        kind: 'sync',
        harness: 'pi',
        status: 'completed',
        progressPercent: 100,
        progressMessage: 'Snapshot verified',
        command: 'zfs send -i tank/forge@prev tank/forge@latest',
        project: 'forge-ops',
        metadata: {
          pool: 'tank/backups',
          environment: 'seed',
        },
        logTail: `[${nowIso}] [backup] Verified 14.88 TiB archive checksums (0 errors)`,
        startedAt: new Date(Date.now() - 90 * 60_000).toISOString(),
        completedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      },
    ],
  },
];

interface SeedSubscriptionBlueprint {
  create: SubscriptionCreateInput;
  snapshot: Omit<SubscriptionSnapshotInput, 'id'>;
}

const buildSeedSubscriptions = (nowMs: number): SeedSubscriptionBlueprint[] => {
  const inHours = (h: number) => new Date(nowMs + h * 3_600_000).toISOString();
  const inDays = (d: number) => new Date(nowMs + d * 86_400_000).toISOString();

  return [
    {
      create: {
        provider: 'anthropic',
        planName: 'Claude Max',
        accountLabel: 'Primary',
        harness: 'claude',
        billingCycle: 'rolling_5h',
        quotaUnit: 'usd',
        quotaLimit: 45,
        monthlyPriceUsd: 200,
        overrideUsed: 36.9, // 82% -> warning
        resetAt: inHours(2.75),
        secondaryWindowLabel: 'Weekly',
        secondaryWindowSeconds: 604_800,
        secondaryQuotaLimit: 250,
        secondaryOverrideUsed: 162.5,
        secondaryResetAt: inDays(3.5),
      },
      snapshot: {
        provider: 'anthropic',
        harness: 'claude',
        planName: 'Claude Max',
        accountLabel: 'Primary',
        primaryUsed: 36.9,
        primaryLimit: 45,
        primaryResetAt: inHours(2.75),
        secondaryUsed: 162.5,
        secondaryLimit: 250,
        secondaryResetAt: inDays(3.5),
      },
    },
    {
      create: {
        provider: 'openai',
        planName: 'Codex Pro',
        accountLabel: 'Primary',
        harness: 'codex',
        billingCycle: 'rolling_5h',
        quotaUnit: 'usd',
        quotaLimit: 50,
        monthlyPriceUsd: 200,
        overrideUsed: 18.5, // 37% -> healthy
        resetAt: inHours(3.25),
        secondaryWindowLabel: 'Weekly',
        secondaryWindowSeconds: 604_800,
        secondaryQuotaLimit: 300,
        secondaryOverrideUsed: 112,
        secondaryResetAt: inDays(4.2),
      },
      snapshot: {
        provider: 'openai',
        harness: 'codex',
        planName: 'Codex Pro',
        accountLabel: 'Primary',
        primaryUsed: 18.5,
        primaryLimit: 50,
        primaryResetAt: inHours(3.25),
        secondaryUsed: 112,
        secondaryLimit: 300,
        secondaryResetAt: inDays(4.2),
      },
    },
    {
      create: {
        provider: 'cursor',
        planName: 'Cursor Ultra',
        accountLabel: 'Primary',
        harness: 'cursor',
        billingCycle: 'monthly',
        quotaUnit: 'usd',
        quotaLimit: 400,
        monthlyPriceUsd: 200,
        overrideUsed: 368, // 92% -> critical, 1.84x value
        resetAt: inDays(6),
      },
      snapshot: {
        provider: 'cursor',
        harness: 'cursor',
        planName: 'Cursor Ultra',
        accountLabel: 'Primary',
        primaryUsed: 368,
        primaryLimit: 400,
        primaryResetAt: inDays(6),
      },
    },
    {
      create: {
        provider: 'google',
        planName: 'Antigravity Pro',
        accountLabel: 'Primary',
        harness: 'antigravity',
        billingCycle: 'rolling_5h',
        quotaUnit: 'requests',
        quotaLimit: 250,
        monthlyPriceUsd: 20,
        overrideUsed: 115, // 46% -> healthy
        resetAt: inHours(4.1),
        secondaryWindowLabel: 'Weekly',
        secondaryWindowSeconds: 604_800,
        secondaryQuotaLimit: 2000,
        secondaryOverrideUsed: 840,
        secondaryResetAt: inDays(5),
      },
      snapshot: {
        provider: 'google',
        harness: 'antigravity',
        planName: 'Antigravity Pro',
        accountLabel: 'Primary',
        primaryUsed: 115,
        primaryLimit: 250,
        primaryResetAt: inHours(4.1),
        secondaryUsed: 840,
        secondaryLimit: 2000,
        secondaryResetAt: inDays(5),
      },
    },
  ];
};

interface SeedSummary {
  machines: number;
  heartbeatsSent: number;
  workloadsUpserted: number;
  jobsCreated: number;
  jobsSkipped: number;
  subscriptionsCreated: number;
  subscriptionsUpdated: number;
}

export const seed = Command.make(
  'seed',
  {
    ...forgeConnectionFlags(),
    json: truth('json', false).pipe(Flag.withDescription('Output structured JSON seed summary.')),
  },
  Effect.fn('cli.seed')(function* (options) {
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const summary = yield* Effect.tryPromise({
      try: async (): Promise<SeedSummary> => {
        // 0. Read-only admin scope preflight so under-scoped keys fail cleanly with zero partial DB debris.
        try {
          await forgeFetch<unknown>({
            baseUrl,
            apiKey,
            path: '/api/keys',
            method: 'GET',
          });
        } catch (error) {
          if (error instanceof ForgeCliApiError) {
            if (error.status === 403 && error.code === 'INSUFFICIENT_SCOPE') {
              throw new CliFailure({
                message:
                  'forge seed requires an API key with the "admin" scope (HTTP 403 INSUFFICIENT_SCOPE). Create an admin-scoped key in Settings -> API Keys and retry.',
              });
            }
            if (error.status !== 404) {
              throw error;
            }
          } else {
            throw error;
          }
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const machines = buildSeedMachines(nowIso);

        let heartbeatsSent = 0;
        let workloadsUpserted = 0;

        // 1. Register machines via 3 heartbeats each (for sparklines/charts) + bundled storage on final tick.
        for (const blueprint of machines) {
          for (let idx = 0; idx < blueprint.samples.length; idx++) {
            const sample = blueprint.samples[idx];
            const isFinal = idx === blueprint.samples.length - 1;
            const body: MachineHeartbeatInput = {
              ...blueprint.base,
              cpuPercent: sample.cpuPercent,
              memoryUsedBytes: sample.memoryUsedBytes,
              loadAvg: sample.loadAvg,
              ...(isFinal ? { storage: blueprint.storage } : {}),
            };
            await forgeFetch<HeartbeatResponse>({
              baseUrl,
              apiKey,
              path: '/api/agent/heartbeat',
              method: 'POST',
              body,
            });
            heartbeatsSent += 1;
          }

          if (blueprint.workloads.length > 0) {
            const wlRes = await forgeFetch<{ updatedCount: number }>({
              baseUrl,
              apiKey,
              path: '/api/agent/workloads',
              method: 'POST',
              body: {
                machineId: blueprint.base.machineId,
                workloads: blueprint.workloads,
                replaceActive: false,
              },
            });
            workloadsUpserted += wlRes.updatedCount;
          }
        }

        // 2. Seed distributed queue jobs idempotently through real HTTP endpoints.
        const [existingJobsRes, queuedJobsRes] = await Promise.all([
          fetchPaginatedJobs({
            baseUrl,
            apiKey,
            query: 'q=%5Bseed%5D',
            maxPages: MAX_SEED_EXISTING_PAGES,
          }),
          fetchPaginatedJobs({
            baseUrl,
            apiKey,
            query: 'status=queued&priority=critical',
            maxPages: MAX_SEED_QUEUED_SCAN_PAGES,
            failFastOnExceed: true,
          }),
        ]);
        const existingTitles = new Set(existingJobsRes.jobs.map((job) => job.title));

        const machineMetaById = new Map(
          machines.map((m) => [
            m.base.machineId,
            {
              tags: new Set((m.base.tags ?? []).map((t) => t.toLowerCase())),
              harnesses: new Set((m.base.harnesses ?? []).map((h) => h.toLowerCase())),
            },
          ]),
        );

        const isJobEligibleForMachine = (job: ForgeJob, machineId: string): boolean => {
          if (job.status !== 'queued') return false;
          if (job.scheduledFor !== null) {
            const scheduledMs = Date.parse(job.scheduledFor);
            if (Number.isFinite(scheduledMs) && scheduledMs > Date.now()) return false;
          }
          if (job.targetMachineId !== null && job.targetMachineId !== machineId) return false;
          const meta = machineMetaById.get(machineId);
          if (!meta) return true;
          if (job.requiredTags.some((t) => !meta.tags.has(t.toLowerCase()))) return false;
          if (job.requiredHarness !== null && !meta.harnesses.has(job.requiredHarness.toLowerCase())) return false;
          return true;
        };

        const hasCompetingQueuedJob = (machineId: string, priority: number): boolean =>
          queuedJobsRes.truncated ||
          priority < CRITICAL_PRIORITY_THRESHOLD ||
          queuedJobsRes.jobs.some(
            (job) =>
              !job.title.startsWith('[seed]') && job.priority >= priority && isJobEligibleForMachine(job, machineId),
          );

        let jobsCreated = 0;
        let jobsSkipped = 0;

        const createAndTransitionJob = async (spec: {
          title: string;
          type: 'noop' | 'echo' | 'token-sync';
          priority: number;
          machineId: string;
          tags?: string[];
          harness?: string;
          payload: Record<string, unknown>;
          transition: 'running' | 'completed' | 'failed';
        }) => {
          if (existingTitles.has(spec.title)) {
            jobsSkipped += 1;
            return;
          }
          const created = await forgeFetch<{ job: ForgeJob }>({
            baseUrl,
            apiKey,
            path: '/api/jobs',
            method: 'POST',
            body: {
              title: spec.title,
              type: spec.type,
              priority: spec.priority,
              targetMachineId: spec.machineId,
              ...(spec.tags ? { requiredTags: spec.tags } : {}),
              ...(spec.harness ? { requiredHarness: spec.harness } : {}),
              payload: spec.payload,
              maxRetries: 3,
            },
          });
          jobsCreated += 1;
          existingTitles.add(spec.title);

          // Never hijack a pre-existing high-priority non-seed job eligible for this machine.
          if (hasCompetingQueuedJob(spec.machineId, spec.priority)) {
            return;
          }

          // Use a minimal 10s initial lease as defense-in-depth against concurrent enqueue races,
          // extending to 600s on heartbeat only after verifying the claimed job is our seed job.
          const claimed = await forgeFetch<{ job: ClaimedForgeJob | null }>({
            baseUrl,
            apiKey,
            path: '/api/jobs/claim',
            method: 'POST',
            body: {
              machineId: spec.machineId,
              workerId: `seed-worker-${spec.machineId}`,
              leaseSeconds: 10,
            },
          });
          if (!claimed.job || claimed.job.id !== created.job.id) return;

          const encodedId = encodeURIComponent(claimed.job.id);
          await forgeFetch<{ job: ForgeJob }>({
            baseUrl,
            apiKey,
            path: `/api/jobs/${encodedId}/heartbeat`,
            method: 'POST',
            body: {
              leaseToken: claimed.job.leaseToken,
              leaseSeconds: 600,
              progressPercent: spec.transition === 'running' ? 65 : 50,
              progressMessage:
                spec.transition === 'running' ? 'Executing distributed fleet payload' : 'Processing seeded job',
            },
          });

          if (spec.transition === 'completed') {
            await forgeFetch<{ job: ForgeJob }>({
              baseUrl,
              apiKey,
              path: `/api/jobs/${encodedId}/complete`,
              method: 'POST',
              body: {
                leaseToken: claimed.job.leaseToken,
                result: {
                  ok: true,
                  type: spec.type,
                  seeded: true,
                  payload: spec.payload,
                  completedAt: new Date().toISOString(),
                },
              },
            });
          } else if (spec.transition === 'failed') {
            await forgeFetch<{ job: ForgeJob }>({
              baseUrl,
              apiKey,
              path: `/api/jobs/${encodedId}/fail`,
              method: 'POST',
              body: {
                leaseToken: claimed.job.leaseToken,
                errorMessage: 'Simulated terminal failure for retry testing.',
                retryable: false,
              },
            });
          }
        };

        // Process transitioned jobs BEFORE enqueuing waiting jobs so targeted claims match cleanly.
        await createAndTransitionJob({
          title: '[seed] Completed: Fleet health noop',
          type: 'noop',
          priority: 98,
          machineId: 'seed-mac-studio-01',
          payload: { check: 'studio-health' },
          transition: 'completed',
        });
        await createAndTransitionJob({
          title: '[seed] Completed: Echo deployment manifest',
          type: 'echo',
          priority: 97,
          machineId: 'seed-gpu-box-01',
          payload: { release: releaseVersion, target: 'gpu-fleet' },
          transition: 'completed',
        });
        await createAndTransitionJob({
          title: '[seed] Failed: Unreachable archive checksum check',
          type: 'echo',
          priority: 96,
          machineId: 'seed-nas-box-01',
          payload: { volume: '/mnt/archive' },
          transition: 'failed',
        });
        await createAndTransitionJob({
          title: '[seed] Running: Live fleet echo verification',
          type: 'echo',
          priority: 95,
          machineId: 'seed-gpu-box-01',
          payload: { phase: 'streaming-check', batchSize: 128 },
          transition: 'running',
        });

        // Waiting queued jobs spanning all 4 priority lanes (critical, high, normal, low).
        const queuedSpecs: Array<{
          title: string;
          type: 'noop' | 'echo' | 'token-sync';
          priority: number;
          requiredTags: string[];
          requiredHarness?: string;
          payload: Record<string, unknown>;
        }> = [
          {
            title: '[seed] Critical: Sync fleet token telemetry',
            type: 'token-sync',
            priority: 90,
            requiredTags: ['linux'],
            payload: { source: 'seed', lane: 'critical' },
          },
          {
            title: '[seed] High: Echo GPU inference config',
            type: 'echo',
            priority: 70,
            requiredTags: ['gpu'],
            requiredHarness: 'claude',
            payload: { lane: 'high', batch: 32 },
          },
          {
            title: '[seed] Normal: Verify macOS studio heartbeat',
            type: 'noop',
            priority: 50,
            requiredTags: ['macos'],
            payload: { lane: 'normal' },
          },
          {
            title: '[seed] Low: Warm idle build runner cache',
            type: 'echo',
            priority: 15,
            requiredTags: ['ci'],
            payload: { lane: 'low', warmCache: true },
          },
        ];

        for (const qSpec of queuedSpecs) {
          if (existingTitles.has(qSpec.title)) {
            jobsSkipped += 1;
            continue;
          }
          await forgeFetch<{ job: ForgeJob }>({
            baseUrl,
            apiKey,
            path: '/api/jobs',
            method: 'POST',
            body: {
              title: qSpec.title,
              type: qSpec.type,
              priority: qSpec.priority,
              requiredTags: qSpec.requiredTags,
              ...(qSpec.requiredHarness ? { requiredHarness: qSpec.requiredHarness } : {}),
              payload: qSpec.payload,
              maxRetries: 3,
            },
          });
          jobsCreated += 1;
          existingTitles.add(qSpec.title);
        }

        // 3. Seed T3-style subscriptions idempotently via REST endpoints.
        const existingSubsRes = await forgeFetch<SubscriptionListResponse>({
          baseUrl,
          apiKey,
          path: '/api/subscriptions?includeDisabled=true',
          method: 'GET',
        });
        const subKey = (s: { provider: string; harness: string; planName: string; accountLabel: string }) =>
          `${s.provider.toLowerCase()}::${s.harness.toLowerCase()}::${s.planName.toLowerCase()}::${s.accountLabel.toLowerCase()}`;
        const existingSubsByKey = new Map<string, SubscriptionView>(
          existingSubsRes.subscriptions.map((sub) => [subKey(sub), sub]),
        );

        let subscriptionsCreated = 0;
        let subscriptionsUpdated = 0;
        const snapshotsToRefresh: SubscriptionSnapshotInput[] = [];

        for (const blueprint of buildSeedSubscriptions(nowMs)) {
          const key = subKey({
            provider: blueprint.create.provider,
            harness: blueprint.create.harness,
            planName: blueprint.create.planName,
            accountLabel: blueprint.create.accountLabel ?? '',
          });
          const existing = existingSubsByKey.get(key);
          if (existing) {
            snapshotsToRefresh.push({
              ...blueprint.snapshot,
              id: existing.id,
            });
            subscriptionsUpdated += 1;
          } else {
            await forgeFetch<{ subscription: SubscriptionView }>({
              baseUrl,
              apiKey,
              path: '/api/subscriptions',
              method: 'POST',
              body: blueprint.create,
            });
            subscriptionsCreated += 1;
          }
        }

        if (snapshotsToRefresh.length > 0) {
          await forgeFetch<{ updatedCount: number }>({
            baseUrl,
            apiKey,
            path: '/api/agent/subscriptions',
            method: 'POST',
            body: { snapshots: snapshotsToRefresh },
          });
        }

        return {
          machines: machines.length,
          heartbeatsSent,
          workloadsUpserted,
          jobsCreated,
          jobsSkipped,
          subscriptionsCreated,
          subscriptionsUpdated,
        };
      },
      catch: (error) => toCliFailure(error),
    });

    const text = options.json
      ? `${JSON.stringify(summary, null, 2)}\n`
      : [
          `Seeded Forge fleet via HTTP API at ${baseUrl}:`,
          `  Machines: ${summary.machines} (${summary.heartbeatsSent} heartbeats sent)`,
          `  Workloads: ${summary.workloadsUpserted} upserted`,
          `  Jobs: ${summary.jobsCreated} created, ${summary.jobsSkipped} already present`,
          `  Subscriptions: ${summary.subscriptionsCreated} created, ${summary.subscriptionsUpdated} refreshed`,
        ].join('\n') + '\n';
    yield* writeStdout(text);
  }),
).pipe(
  Command.withDescription(
    'Opt-in demo seeder that populates realistic machines, storage, workloads, jobs, and subscriptions strictly via Forge HTTP APIs.',
  ),
);
