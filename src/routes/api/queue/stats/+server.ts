import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getForgeStore } from '#lib/server/forge/runtime';
import { getBoundApiKeyMachineId, handleForgeStoreError, validateQueueStatsWindow } from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'jobs:submit', 'jobs:worker'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  try {
    const window = validateQueueStatsWindow(url.searchParams.get('window'));
    const stats = getForgeStore().getQueueStats(window);
    const boundMachineId = getBoundApiKeyMachineId(auth);
    const scopedStats =
      boundMachineId !== null
        ? { ...stats, machines: stats.machines.filter((m) => m.machineId === boundMachineId) }
        : stats;
    return json(scopedStats, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
