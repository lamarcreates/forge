<script lang="ts">
  export interface ShellMetric {
    readonly label: string;
    readonly value: string;
    readonly hint: string;
  }

  export interface ShellLink {
    readonly href: string;
    readonly label: string;
    readonly primary?: boolean;
  }

  interface Props {
    readonly pageTitle: string;
    readonly eyebrow: string;
    readonly heading: string;
    readonly subtitle: string;
    readonly statusText: string;
    readonly metrics: readonly ShellMetric[];
    readonly emptyHeading: string;
    readonly emptyBody: string;
    readonly commandHint?: string;
    readonly links: readonly ShellLink[];
  }

  let {
    pageTitle,
    eyebrow,
    heading,
    subtitle,
    statusText,
    metrics,
    emptyHeading,
    emptyBody,
    commandHint,
    links,
  }: Props = $props();
</script>

<svelte:head>
  <title>{pageTitle}</title>
</svelte:head>

<main class="forge-shell">
  <header class="forge-shell-head">
    <div>
      <div class="forge-shell-eyebrow">{eyebrow}</div>
      <h1 class="forge-shell-title">{heading}</h1>
      <p class="forge-shell-subtitle">{subtitle}</p>
    </div>
    <div class="forge-shell-status" role="status">
      <span class="forge-shell-dot" aria-hidden="true"></span>
      <span>{statusText}</span>
    </div>
  </header>

  <section class="forge-kpi-grid" aria-label="{heading} summary">
    {#each metrics as metric (metric.label)}
      <article class="forge-kpi-card">
        <span class="forge-kpi-label">{metric.label}</span>
        <strong class="forge-kpi-value">{metric.value}</strong>
        <span class="forge-kpi-hint">{metric.hint}</span>
      </article>
    {/each}
  </section>

  <section class="forge-empty-panel" aria-label="{heading} status">
    <h2>{emptyHeading}</h2>
    <p>{emptyBody}</p>
    {#if commandHint}
      <p>Next step once fleet telemetry is enabled: <code>{commandHint}</code></p>
    {/if}
    <div class="forge-shell-actions">
      {#each links as link (link.href)}
        <a class="forge-action-link" class:primary={link.primary === true} href={link.href}>{link.label}</a>
      {/each}
    </div>
  </section>
</main>
