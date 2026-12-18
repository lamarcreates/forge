import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import { parseQueueFilters } from '#lib/client/forge-format';
import type { ForgeJobListResponse, MachineView, QueueStatsResponse } from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

const EMPTY_STATS: QueueStatsResponse = {
  counts: {
    queued: 0,
    leased: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    deadLetter: 0,
  },
  priorityLanes: {
    critical: 0,
    high: 0,
    normal: 0,
    low: 0,
  },
  machines: [],
  throughput: [],
  avgWaitMs: 0,
  avgRunMs: 0,
};

const EMPTY_JOBS: ForgeJobListResponse = {
  jobs: [],
  total: 0,
  page: 1,
  limit: 25,
};

export const load: PageServerLoad = async ({ fetch, url }) => {
  const api = createForgeApi(fetch);
  const initialFilters = parseQueueFilters(url.searchParams);

  let stats: QueueStatsResponse = EMPTY_STATS;
  let jobsData: ForgeJobListResponse = EMPTY_JOBS;
  let machines: readonly MachineView[] = [];
  let loadError = '';

  try {
    const [statsRes, jobsRes, machinesRes] = await Promise.all([
      api.getQueueStats({ window: initialFilters.window }),
      api.listJobs({
        status: initialFilters.status,
        priority: initialFilters.priority,
        machine: initialFilters.machine,
        q: initialFilters.q,
        page: initialFilters.page,
        limit: 25,
      }),
      api.listMachines().catch(() => null),
    ]);
    stats = statsRes;
    jobsData = jobsRes;
    if (machinesRes) machines = machinesRes.machines;
  } catch (err) {
    loadError = isForgeApiError(err) ? err.message : 'Unable to load Forge queue.';
  }

  return {
    stats,
    jobsData,
    machines,
    initialFilters,
    loadError,
  };
};
