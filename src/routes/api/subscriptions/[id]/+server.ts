import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError, validateSubscriptionPatchBody } from '#lib/server/forge/validation';

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Subscription id is required.');

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const patch = validateSubscriptionPatchBody(parsed.body);
    const subscription = getForgeStore().updateSubscription(id, patch);
    return json({ subscription }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const DELETE: RequestHandler = ({ locals, params }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Subscription id is required.');

  try {
    const result = getForgeStore().deleteSubscription(id);
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
