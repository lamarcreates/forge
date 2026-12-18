import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import { parseActivityFilters } from '#lib/client/forge-format';
import type { WorkloadListResponse } from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

const EMPTY_WORKLOADS: WorkloadListResponse = {
  workloads: [],
  total: 0,
  page: 1,
  limit: 25,
  facets: {
    machines: [],
    harnesses: [],
    statuses: [],
  },
};

export const load: PageServerLoad = async ({ fetch, url }) => {
  const api = createForgeApi(fetch);
  const initialFilters = parseActivityFilters(url.searchParams);

  let workloadsData: WorkloadListResponse = EMPTY_WORKLOADS;
  let loadError = '';

  try {
    workloadsData = await api.listWorkloads(initialFilters);
  } catch (err) {
    loadError = isForgeApiError(err) ? err.message : 'Unable to load activity stream.';
  }

  return {
    workloadsData,
    initialFilters,
    loadError,
  };
};
