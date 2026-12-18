<script lang="ts">
  import '@fontsource-variable/geist';
  import geistFont from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url';
  import { page } from '$app/state';
  import { TabAtomRegistryLayer } from '#lib/ui/atoms';
  import { ThemeToggle } from '#lib/ui/components/Theme';
  import { mountEffectUi } from '#lib/ui/mount';
  import '../app.css';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
  let themeEl: HTMLDivElement | undefined = $state();

  const normalizePath = (pathname: string) => pathname.replace(/\/$/, '') || '/';
  const pathname = $derived(normalizePath(page.url.pathname));
  const showShell = $derived(pathname !== '/login' && pathname !== '/setup');

  const navItems = [
    { href: '/', label: 'Machines', match: (p: string) => p === '/' || p.startsWith('/machines/') },
    { href: '/activity', label: 'Activity', match: (p: string) => p === '/activity' || p.startsWith('/activity/') },
    { href: '/queue', label: 'Queue', match: (p: string) => p === '/queue' || p.startsWith('/queue/') },
    { href: '/storage', label: 'Storage', match: (p: string) => p === '/storage' || p.startsWith('/storage/') },
    { href: '/tokens', label: 'Tokens', match: (p: string) => p === '/tokens' || p.startsWith('/tokens/') },
    { href: '/settings', label: 'Settings', match: (p: string) => p === '/settings' || p.startsWith('/settings/') },
  ] as const;

  $effect(() => {
    if (!showShell || !themeEl) return;
    const mounted = mountEffectUi(themeEl, ThemeToggle, {}, TabAtomRegistryLayer, {
      key: 'forge-topbar-theme',
    });
    return () => mounted.dispose();
  });
</script>

<svelte:head>
  <link rel="preload" href={geistFont} as="font" type="font/woff2" crossorigin="anonymous" />
</svelte:head>

{#if showShell}
  <header class="forge-topbar">
    <div class="forge-topbar-inner">
      <div class="forge-topbar-row">
        <a class="forge-brand" href="/" aria-label="Forge overview">
          <svg class="forge-brand-mark" viewBox="0 0 40 40" aria-hidden="true">
            <rect width="40" height="40" rx="10" fill="#101215" />
            <path
              d="M8 14h24v4c0 3.2-2.6 5.5-6 5.5h-2.5v3.5h5.5V31H11v-4h5.5v-3.5H14c-3.4 0-6-2.3-6-5.5v-4zm9.5-5h5l-1.5 3.5h-2L17.5 9z"
              fill="currentColor"
            />
          </svg>
          <span class="forge-brand-name">Forge<span class="forge-brand-dot">.</span></span>
        </a>

        <nav class="forge-nav forge-nav-desktop" aria-label="Primary">
          {#each navItems as item (item.href)}
            <a class="forge-nav-link" href={item.href} aria-current={item.match(pathname) ? 'page' : undefined}>
              {item.label}
            </a>
          {/each}
        </nav>

        <div class="forge-topbar-tools">
          {#if data.user}
            <a
              class="forge-user-badge"
              href="/settings/account"
              aria-current={pathname === '/settings/account' ? 'page' : undefined}
              aria-label="{data.user.displayName || data.user.username} ({data.user.role}) — Account settings"
              title="{data.user.displayName || data.user.username} ({data.user.role})"
            >
              <span class="forge-user-avatar" aria-hidden="true">
                {(data.user.displayName || data.user.username).slice(0, 1).toUpperCase()}
              </span>
              <span class="forge-user-name">{data.user.displayName || data.user.username}</span>
              <span class="forge-user-role">{data.user.role}</span>
            </a>
          {/if}

          <div bind:this={themeEl} class="forge-theme-host">
            <div class="theme-toggle segmented" aria-label="Color theme">
              <button type="button" aria-label="System theme" aria-pressed="false" title="System theme" disabled>
                S
              </button>
              <button type="button" aria-label="Light theme" aria-pressed="false" title="Light theme" disabled>
                L
              </button>
              <button
                type="button"
                class="active"
                aria-label="Dark theme"
                aria-pressed="true"
                title="Dark theme"
                disabled
              >
                D
              </button>
            </div>
          </div>

          {#if data.dashboardAuthenticated}
            <form method="POST" action="/logout" class="forge-signout-form">
              <button class="forge-signout" type="submit">Sign out</button>
            </form>
          {/if}
        </div>
      </div>

      <nav class="forge-nav forge-nav-mobile" aria-label="Primary">
        {#each navItems as item (item.href)}
          <a class="forge-nav-link" href={item.href} aria-current={item.match(pathname) ? 'page' : undefined}>
            {item.label}
          </a>
        {/each}
      </nav>
    </div>
  </header>
{/if}

{@render children()}
