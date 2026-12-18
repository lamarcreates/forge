<script lang="ts">
  import { page } from '$app/state';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';

  const statusCode = $derived(page.status);
  const message = $derived(page.error?.message ?? 'The requested resource could not be found.');
</script>

<svelte:head>
  <title>{statusCode} · Forge</title>
</svelte:head>

<main class="forge-shell">
  <div class="forge-empty-panel">
    <div class="forge-inline-actions" style="margin-bottom: 10px;">
      <StatusBadge status={statusCode >= 500 ? 'critical' : 'warning'} label={`HTTP ${statusCode}`} />
    </div>
    <h1 class="forge-shell-title" style="margin-bottom: 8px;">
      {statusCode === 404 ? 'Resource not found' : 'Something went wrong'}
    </h1>
    <p class="forge-shell-subtitle forge-break-all" style="margin-bottom: 18px;">{message}</p>
    <div class="forge-shell-actions">
      <a class="forge-action-link primary" href="/">← Back to Machines</a>
      <a class="forge-action-link" href="/activity">Activity Stream</a>
      <a class="forge-action-link" href="/queue">Forge Queue</a>
    </div>
  </div>
</main>
