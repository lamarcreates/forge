import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError } from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'jobs:submit', 'jobs:worker'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Job id is required.');

  try {
    const detail = getForgeStore().getJobDetail(id);
    return json(detail, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
