import type { IncomingHttpHeaders } from 'node:http';

export interface OriginRequest {
  readonly headers: IncomingHttpHeaders;
  readonly socket?: { readonly encrypted?: boolean } | null | undefined;
}

export interface OriginOptions {
  readonly configuredOrigin?: string | undefined;
  readonly protocolHeader?: string | undefined;
  readonly hostHeader?: string | undefined;
  readonly portHeader?: string | undefined;
}

function normaliseHeader(name: string, value: string | string[] | undefined): string | undefined {
  if (!name) return undefined;
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    if (value.length === 1) return value[0];
    throw new Error(`Multiple values provided for ${name} header where only one expected: ${value.join(', ')}`);
  }
  return value;
}

/**
 * Validates and normalizes an explicit runtime `ORIGIN` value (for example
 * `http://127.0.0.1:8787` or `https://forge.example.com/`).
 */
export function resolveConfiguredOrigin(rawOrigin: string | undefined, envName = 'ORIGIN'): string | undefined {
  if (rawOrigin === undefined) return undefined;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${envName}: ${JSON.stringify(rawOrigin)}. Expected an http:// or https:// origin.`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
    throw new Error(`Invalid ${envName}: ${JSON.stringify(rawOrigin)}. Expected an http:// or https:// origin.`);
  }
  return parsed.origin;
}

/**
 * Resolves the canonical request origin for self-hosted Node/Bun servers:
 * 1. Explicit runtime `ORIGIN` (or build-time `paths.origin`) when configured.
 * 2. Configured proxy header (`PROTOCOL_HEADER`) when present on the request.
 * 3. Incoming transport security (`req.socket.encrypted ? 'https' : 'http'`),
 *    avoiding `@sveltejs/adapter-node@6`'s hardcoded `'https'` default over plain HTTP.
 */
export function resolveRequestOrigin(req: OriginRequest, options: OriginOptions = {}): string {
  if (options.configuredOrigin) return options.configuredOrigin;

  const protocolHeader = options.protocolHeader?.toLowerCase() ?? '';
  const hostHeader = options.hostHeader?.toLowerCase() ?? '';
  const portHeader = options.portHeader?.toLowerCase() ?? '';

  const defaultProtocol = req.socket?.encrypted ? 'https' : 'http';
  const rawProtocol = normaliseHeader(protocolHeader, req.headers[protocolHeader]);
  const protocol = decodeURIComponent(rawProtocol || defaultProtocol).toLowerCase();

  if (protocol.includes(':')) {
    throw new Error(
      `The ${protocolHeader} header specified ${protocol} which is invalid because it includes \`:\`. It should only contain the protocol scheme (e.g. \`https\`).`,
    );
  }
  if (protocol !== 'http' && protocol !== 'https') {
    throw new Error(
      `The ${protocolHeader} header specified unsupported protocol ${JSON.stringify(protocol)}. Expected \`http\` or \`https\`.`,
    );
  }

  const host = normaliseHeader(hostHeader, req.headers[hostHeader]) || normaliseHeader('host', req.headers.host);
  if (!host) {
    const headerNames = hostHeader ? `${hostHeader} or host headers` : 'host header';
    throw new Error(`Could not determine host. The request must have a value provided by the ${headerNames}.`);
  }

  const port = normaliseHeader(portHeader, req.headers[portHeader]);
  if (port && Number.isNaN(+port)) {
    throw new Error(
      `The ${portHeader} header specified ${port} which is an invalid port because it is not a number. The value should only contain the port number (e.g. 443).`,
    );
  }

  return port ? `${protocol}://${host}:${port}` : `${protocol}://${host}`;
}
