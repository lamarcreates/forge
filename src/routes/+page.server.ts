import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import { parseMachineFilters } from '#lib/client/forge-format';
import type {
  MachineFleetSummary,
  MachineListResponse,
  StorageAlert,
  SubscriptionListResponse,
} from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

const EMPTY_SUMMARY: MachineFleetSummary = {
  total: 0,
  online: 0,
  busy: 0,
  idle: 0,
  degraded: 0,
  offline: 0,
  totalCores: 0,
  avgCpuPercent: 0,
  totalMemoryBytes: 0,
  usedMemoryBytes: 0,
  activeWorkloads: 0,
  runningJobs: 0,
  queuedJobs: 0,
  storageWarnings: 0,
  storageCriticals: 0,
};

const EMPTY_MACHINES: MachineListResponse = {
  machines: [],
  summary: EMPTY_SUMMARY,
};

const EMPTY_SUBSCRIPTIONS: SubscriptionListResponse = {
  subscriptions: [],
  summary: {
    totalActive: 0,
    totalMonthlyCostUsd: 0,
    totalApiEquivalentUsd: 0,
    warningCount: 0,
    criticalCount: 0,
    exhaustedCount: 0,
  },
};

export const load: PageServerLoad = async ({ fetch, url }) => {
  const api = createForgeApi(fetch);
  const initialFilters = parseMachineFilters(url.searchParams);
  const hasInitialFilters =
    initialFilters.status !== 'all' || initialFilters.tag !== '' || initialFilters.os !== '' || initialFilters.q !== '';

  let machinesData: MachineListResponse = EMPTY_MACHINES;
  let storageAlerts: readonly StorageAlert[] = [];
  let subscriptionsData: SubscriptionListResponse = EMPTY_SUBSCRIPTIONS;
  let fleetTags: readonly string[] = [];
  let fleetOses: readonly string[] = [];
  let loadError = '';

  try {
    const [machinesRes, unfilteredRes, storageRes, subsRes] = await Promise.all([
      api.listMachines(initialFilters),
      hasInitialFilters ? api.listMachines().catch(() => null) : Promise.resolve(null),
      api.listStorage({ health: 'all' }).catch(() => null),
      api.listSubscriptions().catch(() => null),
    ]);
    machinesData = machinesRes;
    const facetMachines = unfilteredRes ? unfilteredRes.machines : machinesRes.machines;
    const tagSet = new Set<string>();
    const osSet = new Set<string>();
    for (const m of facetMachines) {
      for (const tag of m.tags) tagSet.add(tag);
      if (m.os) osSet.add(m.os);
    }
    fleetTags = [...tagSet].sort((a, b) => a.localeCompare(b));
    fleetOses = [...osSet].sort((a, b) => a.localeCompare(b));
    if (storageRes) storageAlerts = storageRes.alerts;
    if (subsRes) subscriptionsData = subsRes;
  } catch (err) {
    loadError = isForgeApiError(err) ? err.message : 'Unable to load fleet overview.';
  }

  return {
    machinesData,
    storageAlerts,
    subscriptionsData,
    fleetTags,
    fleetOses,
    initialFilters,
    loadError,
  };
};
