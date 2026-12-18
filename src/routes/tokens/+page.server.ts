import { createForgeApi } from '#lib/client/forge-api';
import type { SubscriptionListResponse } from '#lib/shared/forge';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => {
  const api = createForgeApi(fetch);
  let subscriptionsData: SubscriptionListResponse | null = null;
  try {
    subscriptionsData = await api.listSubscriptions();
  } catch {
    subscriptionsData = null;
  }

  return {
    subscriptionsData,
  };
};
