import nodeAdapter from '@sveltejs/adapter-node';
import type { Adapter } from '@sveltejs/kit';
import { fileURLToPath } from 'node:url';

const originModulePath = fileURLToPath(new URL('./origin.ts', import.meta.url)).replaceAll('\\', '/');

const ENV_EXPECTED_TARGET = "\t'PORT',\n";
const ENV_EXPECTED_REPLACEMENT = "\t'PORT',\n\t'ORIGIN',\n";

const HANDLER_HEADER_TARGET = "const port_header = env('PORT_HEADER', '').toLowerCase();";
const HANDLER_HEADER_REPLACEMENT = [
  "const port_header = env('PORT_HEADER', '').toLowerCase();",
  "const configured_origin = __forgeResolveConfiguredOrigin(env('ORIGIN', ''), `${env_prefix}ORIGIN`) ?? origin;",
].join('\n');

const HANDLER_ORIGIN_TARGET = `\tlet request_origin = origin;

\tif (!request_origin) {
\t\ttry {
\t\t\trequest_origin = get_origin(req.headers);
\t\t} catch (error) {
\t\t\tconsole.error(
\t\t\t\t\`Could not determine request origin: \${error instanceof Error ? error.message : String(error)}\`
\t\t\t);
\t\t\tres.statusCode = 400;
\t\t\tres.end('Bad Request');
\t\t\treturn;
\t\t}
\t}`;

const HANDLER_ORIGIN_REPLACEMENT = `\tlet request_origin;
\ttry {
\t\trequest_origin = __forgeResolveRequestOrigin(req, {
\t\t\tconfiguredOrigin: configured_origin,
\t\t\tprotocolHeader: protocol_header,
\t\t\thostHeader: host_header,
\t\t\tportHeader: port_header
\t\t});
\t} catch (error) {
\t\tconsole.error(
\t\t\t\`Could not determine request origin: \${error instanceof Error ? error.message : String(error)}\`
\t\t);
\t\tres.statusCode = 400;
\t\tres.end('Bad Request');
\t\treturn;
\t}`;

function replaceExactlyOnce(source: string, target: string, replacement: string, label: string): string {
  const index = source.indexOf(target);
  if (index === -1) {
    throw new Error(`forgeNodeAdapter: expected ${label} snippet in @sveltejs/adapter-node was not found.`);
  }
  return source.slice(0, index) + replacement + source.slice(index + target.length);
}

/**
 * Wraps `@sveltejs/adapter-node` so self-hosted Node/Bun builds:
 * - honor the runtime `ORIGIN` environment variable (removed in adapter-node v6), and
 * - infer `'http'` vs `'https'` from the incoming socket when neither `ORIGIN` nor
 *   `PROTOCOL_HEADER` supplies a scheme (instead of hardcoding `'https'`).
 */
export function forgeNodeAdapter(options?: Parameters<typeof nodeAdapter>[0]): Adapter {
  const base = nodeAdapter(options);
  const originPlugin = {
    name: 'forge-adapter-node-origin',
    apply: 'build' as const,
    transform(code: string, id: string) {
      const normalized = id.replaceAll('\\', '/');
      if (normalized.endsWith('/@sveltejs/adapter-node/src/env.js')) {
        return {
          code: replaceExactlyOnce(code, ENV_EXPECTED_TARGET, ENV_EXPECTED_REPLACEMENT, 'env expected list'),
          map: null,
        };
      }
      if (normalized.endsWith('/@sveltejs/adapter-node/src/handler.js')) {
        const importStatement = `import { resolveConfiguredOrigin as __forgeResolveConfiguredOrigin, resolveRequestOrigin as __forgeResolveRequestOrigin } from ${JSON.stringify(originModulePath)};\n`;
        let transformed = importStatement + code;
        transformed = replaceExactlyOnce(
          transformed,
          HANDLER_HEADER_TARGET,
          HANDLER_HEADER_REPLACEMENT,
          'handler port_header declaration',
        );
        transformed = replaceExactlyOnce(
          transformed,
          HANDLER_ORIGIN_TARGET,
          HANDLER_ORIGIN_REPLACEMENT,
          'handler request_origin block',
        );
        return { code: transformed, map: null };
      }
      return null;
    },
  };

  return {
    ...base,
    vite(ctx) {
      const baseVite = typeof base.vite === 'function' ? base.vite(ctx) : (base.vite ?? {});
      const basePlugins = baseVite.plugins;
      if (Array.isArray(basePlugins)) {
        return { ...baseVite, plugins: [...basePlugins, originPlugin] };
      }
      return {
        ...baseVite,
        plugins: {
          ...basePlugins,
          post: [...(basePlugins?.post ?? []), originPlugin],
        },
      };
    },
  };
}
