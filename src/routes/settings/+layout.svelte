<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { TabAtomRegistryLayer, clearSharedAdminSecret } from '#lib/ui/atoms';
  import { mountEffectUi, type MountedEffectUi } from '#lib/ui/mount';
  import { SettingsNav, settingsSections } from '#lib/ui/settings/SettingsChrome';

  let { children } = $props();
  let navEl: HTMLDivElement;
  let navMount: MountedEffectUi<{ readonly currentPath: string }> | undefined;

  const normalize = (pathname: string) => pathname.replace(/\/$/, '') || '/';
  const titleFor = (pathname: string) =>
    `${settingsSections.find((s) => s.href === pathname)?.label ?? 'Settings'} · Settings · Forge`;

  onMount(() => {
    const initialPath = normalize(page.url.pathname);
    document.title = titleFor(initialPath);
    const nav = mountEffectUi(navEl, SettingsNav, { currentPath: initialPath }, TabAtomRegistryLayer, {
      key: 'settings-nav',
    });
    navMount = nav;
    return () => {
      navMount = undefined;
      queueMicrotask(clearSharedAdminSecret);
      nav.dispose();
    };
  });

  afterNavigate(({ to }) => {
    if (!to) return;
    const nextPath = normalize(to.url.pathname);
    document.title = titleFor(nextPath);
    navMount?.setProps({ currentPath: nextPath });
  });
</script>

<svelte:head><title>Settings · Forge</title></svelte:head>

<div class="workspace">
  <main class="settings">
    <div bind:this={navEl} style="display: contents">
      <nav class="settings-nav" aria-label="Settings">
        {#each settingsSections as section (section.href)}
          <a href={section.href} aria-current={normalize(page.url.pathname) === section.href ? 'page' : undefined}
            >{section.label}</a
          >
        {/each}
      </nav>
    </div>
    <div class="settings-content">
      {@render children()}
    </div>
  </main>
</div>
