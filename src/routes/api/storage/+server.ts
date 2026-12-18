import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError } from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'storage:write', 'telemetry:write'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const healthRaw = url.searchParams.get('health') ?? 'all';
  if (healthRaw !== 'all' && healthRaw !== 'warning' && healthRaw !== 'critical') {
    return authErrorResponse(400, 'INVALID_INPUT', 'health must be one of: all, warning, critical.');
  }

  try {
    const machine = url.searchParams.get('machine') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;
    const result = getForgeStore().listStorage({
      ...(machine !== undefined ? { machine } : {}),
      health: healthRaw,
      ...(q !== undefined ? { q } : {}),
    });
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
