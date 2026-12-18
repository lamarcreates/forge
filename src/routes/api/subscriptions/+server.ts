import { json, type RequestHandler } from '@sveltejs/kit';
import { noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError, validateSubscriptionCreateBody } from '#lib/server/forge/validation';

export const GET: RequestHandler = ({ locals, url }) => {
  const auth = requireSessionOrApiKey(locals, {
    anyScope: ['admin', 'tokens:sync', 'telemetry:write'],
    roles: ['admin', 'operator', 'viewer'],
  });
  if (!auth.ok) return auth.response;

  try {
    const provider = url.searchParams.get('provider') ?? undefined;
    const harness = url.searchParams.get('harness') ?? undefined;
    const includeDisabled = url.searchParams.get('includeDisabled') === 'true';

    const result = getForgeStore().listSubscriptions({
      ...(provider !== undefined ? { provider } : {}),
      ...(harness !== undefined ? { harness } : {}),
      includeDisabled,
    });
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const input = validateSubscriptionCreateBody(parsed.body);
    const subscription = getForgeStore().createSubscription(input);
    return json({ subscription }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
