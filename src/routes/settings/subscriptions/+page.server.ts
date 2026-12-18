import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import type { SubscriptionListResponse } from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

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

export const load: PageServerLoad = async ({ fetch }) => {
  const api = createForgeApi(fetch);
  let subscriptionsData: SubscriptionListResponse = EMPTY_SUBSCRIPTIONS;
  let loadError = '';

  try {
    subscriptionsData = await api.listSubscriptions({ includeDisabled: true });
  } catch (err) {
    loadError = isForgeApiError(err) ? err.message : 'Unable to load subscriptions.';
  }

  return {
    subscriptionsData,
    loadError,
  };
};
