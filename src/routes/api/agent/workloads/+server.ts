import { json, type RequestHandler } from '@sveltejs/kit';
import { authErrorResponse, noStoreHeaders, requireSessionOrApiKey } from '#lib/server/forge/auth-guard';
import { readJsonBody } from '#lib/server/forge/http';
import { getForgeStore } from '#lib/server/forge/runtime';
import {
  enforceMachineBoundApiKey,
  handleForgeStoreError,
  validateRequiredString,
  validateWorkloadInput,
} from '#lib/server/forge/validation';

export const POST: RequestHandler = async ({ locals, request }) => {
  const auth = requireSessionOrApiKey(locals, {
    scopes: ['workloads:write'],
    roles: ['admin', 'operator'],
  });
  if (!auth.ok) return auth.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;

  try {
    const machineId = validateRequiredString(parsed.body.machineId, 'machineId', 128);
    const boundError = enforceMachineBoundApiKey(auth, machineId);
    if (boundError) return boundError;

    if (!Array.isArray(parsed.body.workloads)) {
      return authErrorResponse(400, 'INVALID_INPUT', 'workloads must be an array.');
    }
    if (parsed.body.workloads.length > 500) {
      return authErrorResponse(400, 'INVALID_INPUT', 'workloads must contain at most 500 entries.');
    }
    const workloads = parsed.body.workloads.map((item, idx) => validateWorkloadInput(item, `workloads[${idx}]`));

    let replaceActive = false;
    if (parsed.body.replaceActive !== undefined) {
      if (typeof parsed.body.replaceActive !== 'boolean') {
        return authErrorResponse(400, 'INVALID_INPUT', 'replaceActive must be a boolean.');
      }
      replaceActive = parsed.body.replaceActive;
    }

    const result = getForgeStore().ingestAgentWorkloads(machineId, workloads, replaceActive);
    return json(result, { status: 200, headers: noStoreHeaders });
  } catch (error) {
    return handleForgeStoreError(error);
  }
};
