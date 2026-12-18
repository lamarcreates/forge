import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getForgeStore } from '#lib/server/forge/runtime';
import { getBoundApiKeyMachineId, handleForgeStoreError } from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'telemetry:write', 'workloads:write', 'storage:write', 'jobs:worker', 'jobs:submit'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  try {
    const boundMachineId = getBoundApiKeyMachineId(auth);
    const status = url.searchParams.get('status') ?? undefined;
    const tag = url.searchParams.get('tag') ?? undefined;
    const os = url.searchParams.get('os') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;

    const result = getForgeStore().listMachines({
      ...(boundMachineId !== null ? { machineId: boundMachineId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(tag !== undefined ? { tag } : {}),
      ...(os !== undefined ? { os } : {}),
      ...(q !== undefined ? { q } : {}),
    });
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
