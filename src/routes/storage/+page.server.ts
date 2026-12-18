import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import { parseStorageFilters } from '#lib/client/forge-format';
import type { MachineView, StorageListResponse } from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

const EMPTY_STORAGE: StorageListResponse = {
  summary: {
    totalBytes: 0,
    usedBytes: 0,
    availableBytes: 0,
    utilizationPercent: 0,
    volumeCount: 0,
    warningCount: 0,
    criticalCount: 0,
  },
  machines: [],
  alerts: [],
};

export const load: PageServerLoad = async ({ fetch, url }) => {
  const api = createForgeApi(fetch);
  const initialFilters = parseStorageFilters(url.searchParams);

  let storageData: StorageListResponse = EMPTY_STORAGE;
  let allMachines: readonly MachineView[] = [];
  let loadError = '';

  try {
    const [storageRes, machinesRes] = await Promise.all([
      api.listStorage(initialFilters),
      api.listMachines().catch(() => null),
    ]);
    storageData = storageRes;
    if (machinesRes) allMachines = machinesRes.machines;
  } catch (err) {
    loadError = isForgeApiError(err) ? err.message : 'Unable to load storage monitor.';
  }

  return {
    storageData,
    allMachines,
    initialFilters,
    loadError,
  };
};
