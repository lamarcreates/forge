import { authErrorResponse } from './auth-guard';
import { AuthStoreError } from './auth-store';

export type JsonObject = Record<string, unknown>;

export const readJsonBody = async (
  request: Request,
): Promise<{ readonly ok: true; readonly body: JsonObject } | { readonly ok: false; readonly response: Response }> => {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return {
      ok: false,
      response: authErrorResponse(400, 'INVALID_INPUT', 'Request body must be valid JSON.'),
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      response: authErrorResponse(400, 'INVALID_INPUT', 'Request body must be a JSON object.'),
    };
  }
  return { ok: true, body: parsed as JsonObject };
};

export const handleAuthStoreError = (error: unknown): Response => {
  if (error instanceof AuthStoreError) {
    return authErrorResponse(error.status, error.code, error.message);
  }
  throw error;
};
