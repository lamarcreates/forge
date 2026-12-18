import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite-plus';
import { forgeNodeAdapter } from './src/lib/server/node-adapter.ts';

export default defineConfig({
  lint: {
    options: { typeAware: true, typeCheck: true },
    ignorePatterns: ['.svelte-kit/**', 'build/**', 'dist/**', 'artifacts/**', 'bin/**'],
    categories: { correctness: 'error' },
  },
  fmt: {
    svelte: true,
    singleQuote: true,
    printWidth: 120,
    ignorePatterns: [
      '.svelte-kit/**',
      'build/**',
      'dist/**',
      'artifacts/**',
      'bin/**',
      'src/lib/server/usage/pricing.json',
      'static/*-license.txt',
    ],
  },
  plugins: [
    // Kit also starts config-less Vite servers while syncing env types. Their
    // default optimizer cache must never evict a running dashboard's modules.
    { name: 'dashboard-dev-cache', apply: 'serve', config: () => ({ cacheDir: 'node_modules/.vite-dashboard-dev' }) },
    sveltekit({
      adapter: forgeNodeAdapter(),
      compilerOptions: { experimental: { async: true } },
      // CSRF enforcement is centralized in src/hooks.server.ts (createDashboardHandle) so all
      // rejections carry private, no-store headers and /api/* returns JSON envelopes without
      // falsely blocking bodyless DELETE /api/* or POST /api/auth/logout requests.
      csrf: { trustedOrigins: ['*'] },
    }),
  ],
  ssr: { external: ['bun:sqlite'], noExternal: ['@effect/ui'] },
  server: { port: 5173, allowedHosts: ['.ts.net'] },
});
