import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import type { JsonObject } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import { handleForgeStoreError, validateJobCancelBody } from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['admin'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const id = params.id;
  if (!id) return authErrorResponse(400, 'INVALID_INPUT', 'Job id is required.');

  let body: JsonObject = {};
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return authErrorResponse(400, 'INVALID_INPUT', 'Request body must be valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return authErrorResponse(400, 'INVALID_INPUT', 'Request body must be a JSON object.');
    }
    body = parsed as JsonObject;
  }

  try {
    const { reason } = validateJobCancelBody(body);
    const actor = auth.authMethod === 'session' ? `user:${auth.user.username}` : `key:${auth.apiKey.keyPrefix}`;
    const job = getForgeStore().cancelJob(id, reason ?? null, actor);
    return json({ job }, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
