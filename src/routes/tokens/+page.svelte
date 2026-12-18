<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import { Effect, Layer } from 'effect';
  import { onMount } from 'svelte';
  import { createRequestGuard, forgeApi, isAbortError } from '#lib/client/forge-api';
  import SubscriptionQuotaPanel from '#lib/components/forge/SubscriptionQuotaPanel.svelte';
  import { TabAtomRegistryLayer } from '#lib/ui/atoms';
  import { mountEffectUi, type MountedEffectUi } from '#lib/ui/mount';
  import { DashboardRpc } from '#lib/ui/services/dashboard-rpc';
  import { parseWorkbenchUrl, UrlNavigator } from '#lib/ui/workbench/url';
  import { WorkbenchMessage, WorkbenchPage } from '#lib/ui/workbench/WorkbenchPage';
  import type { PageProps } from './$types';
  import './workbench.css';

  let { data }: PageProps = $props();

  let subscriptionsData = $derived(data.subscriptionsData);
  const canManage = $derived(data.user?.role === 'admin' || data.user?.role === 'operator');

  let container: HTMLDivElement;
  let mounted: MountedEffectUi<{}, typeof WorkbenchMessage.Type> | undefined;

  const svelteKitNavigator = Layer.succeed(UrlNavigator, {
    navigate: (search, push) =>
      Effect.tryPromise({
        try: async () => {
          const target = `${window.location.pathname}${search}${window.location.hash}`;
          const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
          if (target === current) return;
          await goto(target, { shallow: true, replace: !push, reset: false });
        },
        catch: () => undefined,
      }).pipe(Effect.ignore),
  });

  onMount(() => {
    const handle = mountEffectUi(
      container,
      WorkbenchPage,
      {},
      Layer.mergeAll(DashboardRpc.layer(), TabAtomRegistryLayer, svelteKitNavigator),
    );
    mounted = handle;
    return () => {
      mounted = undefined;
      handle.dispose();
    };
  });

  afterNavigate(({ to, type }) => {
    if (!to || to.route.id !== '/tokens' || type === 'goto') return;
    mounted?.send(WorkbenchMessage.ChangedPopState({ url: parseWorkbenchUrl(to.url.search) }));
  });

  $effect(() => {
    if (typeof document === 'undefined' || data.subscriptionsData === null) return;
    const requestGuard = createRequestGuard();
    let timer: ReturnType<typeof setInterval> | undefined;

    const poll = async () => {
      const controller = requestGuard.begin();
      try {
        const next = await forgeApi.listSubscriptions(undefined, { signal: controller.signal });
        if (!requestGuard.isCurrent(controller)) return;
        subscriptionsData = next;
      } catch (err) {
        if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      } finally {
        requestGuard.release(controller);
      }
    };

    const start = () => {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (!document.hidden) void poll();
      }, 30_000);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else {
        void poll();
        start();
      }
    };

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      requestGuard.abort();
    };
  });
</script>

<svelte:head><title>Tokens · Forge</title></svelte:head>

{#if subscriptionsData !== null}
  <section class="tokens-subs-band" aria-label="Subscription Quotas">
    <div class="tokens-subs-inner">
      <SubscriptionQuotaPanel
        subscriptions={subscriptionsData.subscriptions}
        summary={subscriptionsData.summary}
        variant="full"
        {canManage}
        title="Subscription Quotas"
      />
    </div>
  </section>
{/if}

<div bind:this={container}>
  <div class="usage-app">
    <main class="wb-wrap wb-main">
      <div class="wb-loading" role="status">Reading token usage…</div>
    </main>
  </div>
</div>
