<script lang="ts">
  import {
    formatPercent,
    formatQuotaValue,
    formatResetCountdown,
    formatUsd,
    providerSeriesColor,
  } from '#lib/client/forge-format';
  import type { SubscriptionSummary, SubscriptionView, SubscriptionWindowView } from '#lib/shared/forge';
  import MeterBar from './MeterBar.svelte';
  import StatusBadge from './StatusBadge.svelte';

  interface Props {
    readonly subscriptions: readonly SubscriptionView[];
    readonly summary: SubscriptionSummary;
    readonly variant?: 'compact' | 'full' | undefined;
    readonly canManage?: boolean | undefined;
    readonly showTokensLink?: boolean | undefined;
    readonly title?: string | undefined;
  }

  let {
    subscriptions,
    summary,
    variant = 'full',
    canManage = false,
    showTokensLink = false,
    title = 'Subscription Quotas',
  }: Props = $props();

  let nowMs = $state(Date.now());

  $effect(() => {
    if (typeof document === 'undefined' || subscriptions.length === 0) return;
    let timer: ReturnType<typeof setInterval> | undefined;

    const start = () => {
      if (timer !== undefined) return;
      nowMs = Date.now();
      timer = setInterval(() => {
        nowMs = Date.now();
      }, 1000);
    };

    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  const windowSourceLabel = (win: SubscriptionWindowView): string =>
    win.source === 'override' ? 'Live snapshot' : 'Token events';

  const statusSeverity = (status: SubscriptionWindowView['status']): number => {
    switch (status) {
      case 'exhausted':
        return 3;
      case 'critical':
        return 2;
      case 'warning':
        return 1;
      case 'healthy':
        return 0;
    }
  };

  const worstSubscriptionStatus = (sub: SubscriptionView): SubscriptionWindowView['status'] =>
    sub.secondaryWindow && statusSeverity(sub.secondaryWindow.status) > statusSeverity(sub.primaryWindow.status)
      ? sub.secondaryWindow.status
      : sub.primaryWindow.status;
</script>

<div class="forge-panel">
  <div class="forge-panel-head">
    <div>
      <h2 class="forge-panel-title">{title}</h2>
      {#if subscriptions.length > 0}
        <p class="forge-panel-sub forge-tabular">
          {summary.totalActive} active {summary.totalActive === 1 ? 'plan' : 'plans'}
          {#if summary.totalMonthlyCostUsd > 0}
            · {formatUsd(summary.totalMonthlyCostUsd)}/mo
          {/if}
          {#if summary.totalApiEquivalentUsd > 0}
            · API equiv {formatUsd(summary.totalApiEquivalentUsd)}
          {/if}
        </p>
      {:else}
        <p class="forge-panel-sub">
          Track rolling 5h, daily, weekly, and monthly AI plan limits alongside token spend.
        </p>
      {/if}
    </div>

    <div class="forge-inline-actions">
      {#if summary.exhaustedCount > 0}
        <StatusBadge status="exhausted" label={`${summary.exhaustedCount} exhausted`} />
      {/if}
      {#if summary.criticalCount > 0}
        <StatusBadge status="critical" label={`${summary.criticalCount} critical`} />
      {/if}
      {#if summary.warningCount > 0}
        <StatusBadge status="warning" label={`${summary.warningCount} warning`} />
      {/if}
      {#if showTokensLink}
        <a class="forge-btn compact" href="/tokens">Tokens →</a>
      {/if}
      <a class="forge-btn compact" href="/settings/subscriptions">
        {canManage ? 'Manage plans' : 'View plans'}
      </a>
    </div>
  </div>

  {#if subscriptions.length === 0}
    <div class="forge-list-item">
      <div class="forge-list-main">
        <div class="forge-list-title">No active subscription quotas configured</div>
        <div class="forge-muted">
          Add your Claude, Codex, Cursor, Antigravity, Grok, Pi, or Muse plans to monitor rolling window quotas and
          reset countdowns.
        </div>
      </div>
      <div class="forge-inline-actions">
        <a class="forge-btn compact primary" href="/settings/subscriptions">Configure subscriptions →</a>
      </div>
    </div>
  {:else}
    <div class={variant === 'compact' ? 'forge-sub-grid compact' : 'forge-sub-grid'}>
      {#each subscriptions as sub (sub.id)}
        {@const accentColor = providerSeriesColor(sub.provider, sub.harness)}
        <article class="forge-sub-card" style={`--sub-color: ${accentColor}`}>
          <div class="forge-sub-head">
            <div class="forge-sub-title-block">
              <div class="forge-sub-plan">{sub.planName}</div>
              <div class="forge-sub-provider">
                {sub.provider} · {sub.harness}{#if sub.accountLabel}{' · '}{sub.accountLabel}{/if}
              </div>
            </div>
            <StatusBadge status={worstSubscriptionStatus(sub)} dot />
          </div>

          <div class="forge-sub-window">
            <MeterBar
              percent={sub.primaryWindow.percentUsed}
              label={sub.primaryWindow.label}
              valueText={`${formatPercent(sub.primaryWindow.percentUsed, 1)} used`}
              tone={sub.primaryWindow.status}
              size="md"
              ariaLabel={`${sub.planName} ${sub.primaryWindow.label} usage`}
            />
            <div class="forge-sub-window-meta">
              <span class="forge-mono">
                {formatQuotaValue(sub.primaryWindow.used, sub.quotaUnit)} / {formatQuotaValue(
                  sub.primaryWindow.limit,
                  sub.quotaUnit,
                )}
              </span>
              <span>{formatPercent(sub.primaryWindow.percentRemaining, 0)} left</span>
            </div>
            <div class="forge-sub-window-meta">
              <span
                >Resets in <strong class="forge-mono">{formatResetCountdown(sub.primaryWindow.resetAt, nowMs)}</strong
                ></span
              >
              <span class="forge-chip">{windowSourceLabel(sub.primaryWindow)}</span>
            </div>
          </div>

          {#if sub.secondaryWindow}
            <div class="forge-sub-window">
              <MeterBar
                percent={sub.secondaryWindow.percentUsed}
                label={sub.secondaryWindow.label}
                valueText={`${formatPercent(sub.secondaryWindow.percentUsed, 1)} used`}
                tone={sub.secondaryWindow.status}
                size="sm"
                ariaLabel={`${sub.planName} ${sub.secondaryWindow.label} usage`}
              />
              <div class="forge-sub-window-meta">
                <span class="forge-mono">
                  {formatQuotaValue(sub.secondaryWindow.used, sub.quotaUnit)} / {formatQuotaValue(
                    sub.secondaryWindow.limit,
                    sub.quotaUnit,
                  )}
                </span>
                <span>
                  Resets in <strong class="forge-mono"
                    >{formatResetCountdown(sub.secondaryWindow.resetAt, nowMs)}</strong
                  >
                </span>
              </div>
            </div>
          {/if}

          {#if variant === 'full'}
            <div class="forge-sub-foot forge-tabular">
              <span>
                {#if sub.monthlyPriceUsd > 0}
                  {formatUsd(sub.monthlyPriceUsd)}/mo
                {:else}
                  Included / $0/mo
                {/if}
                {#if sub.apiEquivalentUsd > 0}
                  · API eq {formatUsd(sub.apiEquivalentUsd)}
                {/if}
              </span>
              {#if sub.valueRatio !== null}
                <span class="forge-pill accent">{sub.valueRatio.toFixed(1)}x value</span>
              {/if}
            </div>
          {:else if sub.valueRatio !== null}
            <div class="forge-sub-foot forge-tabular">
              <span>{formatUsd(sub.monthlyPriceUsd)}/mo</span>
              <span class="forge-pill accent">{sub.valueRatio.toFixed(1)}x value</span>
            </div>
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</div>
