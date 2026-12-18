import { Effect, Option, Stdio, Stream } from 'effect';
import { Flag } from 'effect/cli';
import { getLocalDeviceId } from '../lib/server/rpc/identity';
import { CliFailure, readConnection } from './state';

export const truth = (name: string, fallback = false) => Flag.Boolean(name).pipe(Flag.withDefault(fallback));

export const optionalString = (name: string) => Flag.String(name).pipe(Flag.optional);

export const forgeConnectionFlags = () => ({
  url: optionalString('url').pipe(Flag.withDescription('Forge server URL (or FORGE_URL).')),
  apiKey: optionalString('api-key').pipe(Flag.withDescription('Forge API key frg_live_... (or FORGE_API_KEY).')),
});

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

export const normalizeForgeUrl = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new CliFailure({ message: 'Use an HTTP or HTTPS Forge server URL without embedded credentials.' });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliFailure({ message: 'Use an HTTP or HTTPS Forge server URL without embedded credentials.' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) {
    throw new CliFailure({ message: 'Use an HTTP or HTTPS Forge server URL without embedded credentials.' });
  }
  if (parsed.search || parsed.hash) {
    throw new CliFailure({ message: 'Forge server URL must not include a query string or fragment.' });
  }
  return parsed.href.replace(/\/+$/, '');
};

export const resolveForgeUrl = Effect.fn('cli.resolveForgeUrl')(function* (
  urlFlag: Option.Option<string>,
  env: NodeJS.ProcessEnv = process.env,
) {
  let raw: string | undefined;
  if (Option.isSome(urlFlag)) {
    raw = urlFlag.value;
  } else if (env.FORGE_URL?.trim()) {
    raw = env.FORGE_URL;
  } else {
    const connection = yield* readConnection().pipe(Effect.catch(() => Effect.succeed(null)));
    if (connection?.url) raw = connection.url;
  }
  if (!raw?.trim()) {
    return yield* Effect.fail(
      new CliFailure({ message: 'Missing Forge URL. Pass --url <http://...> or set FORGE_URL.' }),
    );
  }
  return yield* Effect.try({
    try: () => normalizeForgeUrl(raw),
    catch: (error) =>
      error instanceof CliFailure
        ? error
        : new CliFailure({ message: 'Use an HTTP or HTTPS Forge server URL without embedded credentials.' }),
  });
});

export const resolveForgeApiKey = Effect.fn('cli.resolveForgeApiKey')(function* (
  apiKeyFlag: Option.Option<string>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const raw = Option.isSome(apiKeyFlag) ? apiKeyFlag.value : env.FORGE_API_KEY;
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return yield* Effect.fail(
      new CliFailure({ message: 'Missing Forge API key. Pass --api-key <frg_live_...> or set FORGE_API_KEY.' }),
    );
  }
  if (trimmed.length > 256 || /\s/.test(trimmed) || hasControlChars(trimmed)) {
    return yield* Effect.fail(new CliFailure({ message: 'Invalid Forge API key format.' }));
  }
  return trimmed;
});

export const resolveMachineId = Effect.fn('cli.resolveMachineId')(function* (
  machineIdFlag: Option.Option<string>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const explicit = Option.isSome(machineIdFlag) ? machineIdFlag.value : env.FORGE_MACHINE_ID;
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed || trimmed.length > 128 || hasControlChars(trimmed)) {
      return yield* Effect.fail(
        new CliFailure({ message: '--machine-id must be a non-empty string up to 128 characters.' }),
      );
    }
    return trimmed;
  }
  return yield* getLocalDeviceId().pipe(
    Effect.mapError((error) => new CliFailure({ message: error.message || 'Could not resolve local machine ID.' })),
  );
});

export const parseCommaOrRepeatedValues = (
  input: ReadonlyArray<string> | Option.Option<string> | string | undefined,
): string[] => {
  if (input === undefined) return [];
  let parts: readonly string[];
  if (typeof input === 'string') {
    parts = [input];
  } else if (Option.isOption(input)) {
    parts = Option.isSome(input) ? [input.value] : [];
  } else {
    parts = input;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    for (const token of part.split(',')) {
      const trimmed = token.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
};

export const parseJsonArg = (raw: string, flagName: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'invalid JSON';
    throw new CliFailure({ message: `${flagName} must be valid JSON: ${detail}` });
  }
};

export const resolvePositionalOrFlagId = (
  positional: Option.Option<string>,
  flagValue: Option.Option<string>,
  resourceName: string,
): string => {
  const pos = Option.isSome(positional) ? positional.value.trim() : '';
  const flg = Option.isSome(flagValue) ? flagValue.value.trim() : '';
  if (pos && flg && pos !== flg) {
    throw new CliFailure({
      message: `Conflicting ${resourceName} IDs provided via positional argument and --id.`,
    });
  }
  const resolved = pos || flg;
  if (!resolved) {
    throw new CliFailure({
      message: `Missing ${resourceName} ID. Pass <id> or --id <id>.`,
    });
  }
  if (resolved.length > 128 || hasControlChars(resolved)) {
    throw new CliFailure({ message: `Invalid ${resourceName} ID.` });
  }
  return resolved;
};

export class ForgeCliApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly required?: string;
  readonly details?: unknown;

  constructor(options: { status: number; code: string; message: string; required?: string; details?: unknown }) {
    super(options.message);
    this.name = 'ForgeCliApiError';
    this.status = options.status;
    this.code = options.code;
    if (options.required !== undefined) this.required = options.required;
    if (options.details !== undefined) this.details = options.details;
  }

  formatForCli(): string {
    if (this.code === 'INSUFFICIENT_SCOPE' && this.required) {
      return `HTTP ${this.status} (${this.code}): ${this.message} (required scope: ${this.required})`;
    }
    return `HTTP ${this.status} (${this.code}): ${this.message}`;
  }
}

export const toCliFailure = (error: unknown, fallback = 'Forge API request failed.'): CliFailure => {
  if (error instanceof CliFailure) return error;
  if (error instanceof ForgeCliApiError) return new CliFailure({ message: error.formatForCli() });
  if (error instanceof Error) {
    const msg = error.message.trim();
    return new CliFailure({ message: msg ? `${fallback} ${msg}` : fallback });
  }
  return new CliFailure({ message: fallback });
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ForgeFetchOptions {
  baseUrl: string;
  apiKey: string;
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const forgeFetch = async <T>(options: ForgeFetchOptions): Promise<T> => {
  const { baseUrl, apiKey, path, method = 'GET', body, timeoutMs = 30_000, signal } = options;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${baseUrl}${normalizedPath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };
  let encodedBody: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    encodedBody = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onExternalAbort = () => controller.abort(signal?.reason ?? new Error('Request aborted'));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
      signal: controller.signal,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Network error';
    throw new Error(`Could not reach Forge server at ${baseUrl}: ${reason}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    let message = response.statusText || `Request failed with status ${response.status}`;
    let required: string | undefined;
    let details: unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.code === 'string' && errObj.code.trim()) code = errObj.code;
      if (typeof errObj.message === 'string' && errObj.message.trim()) message = errObj.message;
      if (typeof errObj.required === 'string' && errObj.required.trim()) required = errObj.required;
      if ('details' in errObj) details = errObj.details;
    } else if (text.trim() && text.trim().length <= 300) {
      message = text.trim();
    }
    throw new ForgeCliApiError({
      status: response.status,
      code,
      message,
      ...(required !== undefined ? { required } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }

  return parsed as T;
};

export const forgeRequest = <T>(options: ForgeFetchOptions) =>
  Effect.tryPromise({
    try: (signal) => forgeFetch<T>({ ...options, signal: options.signal ?? signal }),
    catch: (error) => toCliFailure(error),
  });

export const writeStdout = Effect.fn('cli.writeStdout')(function* (content: string) {
  const stdio = yield* Stdio.Stdio;
  yield* Stream.run(Stream.make(content), stdio.stdout());
});

export interface DaemonSignalDrain {
  isDraining: () => boolean;
  sleepInterruptible: (ms: number) => Promise<void>;
  dispose: () => void;
}

export const installDaemonSignalDrain = (onDrain?: (signal: NodeJS.Signals) => void): DaemonSignalDrain => {
  let draining = false;
  let sleepController: AbortController | null = null;

  const savedSigint = process.listeners('SIGINT') as NodeJS.SignalsListener[];
  const savedSigterm = process.listeners('SIGTERM') as NodeJS.SignalsListener[];

  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');

  const handleSignal = (signal: NodeJS.Signals) => {
    if (draining) {
      console.error(`Received second ${signal}; forcing immediate exit.`);
      process.exit(130);
    }
    draining = true;
    onDrain?.(signal);
    if (sleepController) {
      sleepController.abort();
      sleepController = null;
    }
  };

  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  const sleepInterruptible = (ms: number): Promise<void> => {
    if (draining || ms <= 0) return Promise.resolve();
    const controller = new AbortController();
    sleepController = controller;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (sleepController === controller) sleepController = null;
        resolve();
      }, ms);
      controller.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  };

  const dispose = () => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    for (const listener of savedSigint) process.on('SIGINT', listener);
    for (const listener of savedSigterm) process.on('SIGTERM', listener);
  };

  return {
    isDraining: () => draining,
    sleepInterruptible,
    dispose,
  };
};
