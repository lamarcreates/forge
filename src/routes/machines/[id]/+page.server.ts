import { error } from '@sveltejs/kit';
import { createForgeApi, isForgeApiError } from '#lib/client/forge-api';
import { parseMachineHistoryWindow } from '#lib/client/forge-format';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, params, url }) => {
  const api = createForgeApi(fetch);
  const window = parseMachineHistoryWindow(url.searchParams);

  try {
    const detail = await api.getMachine(params.id, { window });
    return {
      detail,
      initialWindow: window,
    };
  } catch (err) {
    if (isForgeApiError(err) && err.status === 404) {
      error(404, { message: `Machine "${params.id}" was not found.` });
    }
    if (isForgeApiError(err)) {
      error(err.status >= 400 && err.status < 600 ? err.status : 500, { message: err.message });
    }
    error(500, { message: 'Unable to load machine details.' });
  }
};
