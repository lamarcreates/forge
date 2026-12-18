<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import { createRequestGuard, forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import {
    formatBytes,
    formatPercent,
    formatRelativeTime,
    parseStorageFilters,
    serializeStorageFilters,
    STORAGE_HEALTH_FILTERS,
    thresholdTone,
    type StorageHealthFilter,
  } from '#lib/client/forge-format';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let storageData = $derived(data.storageData);
  let allMachines = $derived(data.allMachines);
  let loadError = $derived(data.loadError);

  let machineFilter = $derived(data.initialFilters.machine);
  let healthFilter = $derived<StorageHealthFilter>(data.initialFilters.health);
  let searchQuery = $derived(data.initialFilters.q);

  let autoRefresh = $state(true);
  let refreshing = $state(false);
  let sessionExpired = $state(false);
  let nowMs = $state(Date.now());

  const summary = $derived(storageData.summary);
  const hasActiveFilters = $derived(machineFilter !== '' || healthFilter !== 'all' || searchQuery.trim() !== '');

  const requestGuard = createRequestGuard();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const clearPendingSearch = () => {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
  };

  const fetchStorage = async () => {
    const controller = requestGuard.begin();
    refreshing = true;
    try {
      const next = await forgeApi.listStorage(
        { machine: machineFilter, health: healthFilter, q: searchQuery },
        { signal: controller.signal },
      );
      if (!requestGuard.isCurrent(controller)) return;
      storageData = next;
      loadError = '';
      sessionExpired = false;
    } catch (err) {
      if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      if (isForgeApiError(err) && err.status === 401) {
        sessionExpired = true;
        autoRefresh = false;
      } else {
        loadError = isForgeApiError(err) ? err.message : 'Unable to refresh storage metrics.';
      }
    } finally {
      if (requestGuard.release(controller)) {
        refreshing = false;
      }
    }
  };

  const applyFilters = () => {
    clearPendingSearch();
    const qs = serializeStorageFilters({
      machine: machineFilter,
      health: healthFilter,
      q: searchQuery,
    });
    void goto(`/storage${qs}`, { shallow: true, replace: true, reset: false });
    void fetchStorage();
  };

  const handleSearchInput = () => {
    clearPendingSearch();
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      applyFilters();
    }, 220);
  };

  const resetFilters = () => {
    clearPendingSearch();
    machineFilter = '';
    healthFilter = 'all';
    searchQuery = '';
    applyFilters();
  };

  afterNavigate(({ to, type }) => {
    if (!to || to.route.id !== '/storage' || type !== 'popstate') return;
    clearPendingSearch();
    const parsed = parseStorageFilters(to.url.searchParams);
    machineFilter = parsed.machine;
    healthFilter = parsed.health;
    searchQuery = parsed.q;
    void fetchStorage();
  });

  $effect(() => () => {
    requestGuard.abort();
    clearPendingSearch();
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    const clock = setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 10_000);
    return () => clearInterval(clock);
  });

  $effect(() => {
    if (!autoRefresh || sessionExpired || typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (!document.hidden) void fetchStorage();
      }, 15_000);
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
        void fetchStorage();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });
</script>

<svelte:head>
  <title>Storage · Forge</title>
</svelte:head>

<main class="forge-shell">
  <section class="forge-shell-head">
    <div>
      <div class="forge-shell-eyebrow">Fleet storage monitor</div>
      <h1 class="forge-shell-title">Storage</h1>
      <p class="forge-shell-subtitle">
        Mounted volumes, fleet capacity totals, and warning/critical threshold alerts across every machine.
      </p>
    </div>

    <div class="forge-head-controls">
      <button
        type="button"
        class="forge-btn compact"
        aria-pressed={autoRefresh}
        onclick={() => {
          autoRefresh = !autoRefresh;
        }}
      >
        {autoRefresh ? 'Auto: On' : 'Auto: Off'}
      </button>
      <button type="button" class="forge-btn compact" disabled={refreshing} onclick={() => void fetchStorage()}>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  </section>

  {#if sessionExpired}
    <div class="forge-alert error" role="alert">
      Session expired. <a href="/login" style="color: inherit; text-decoration: underline;">Sign in again</a> to resume live
      updates.
    </div>
  {:else if loadError}
    <p class="forge-alert error" role="alert">{loadError}</p>
  {/if}

  <section class="forge-kpi-grid" aria-label="Fleet storage capacity">
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Total Capacity</div>
      <div class="forge-kpi-value forge-tabular">{formatBytes(summary.totalBytes)}</div>
      <div class="forge-kpi-hint">{summary.volumeCount} mounted {summary.volumeCount === 1 ? 'volume' : 'volumes'}</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Used Space</div>
      <div class="forge-kpi-value forge-tabular">{formatBytes(summary.usedBytes)}</div>
      <div class="forge-kpi-hint">{formatPercent(summary.utilizationPercent, 1)} fleet utilization</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Available Space</div>
      <div class="forge-kpi-value forge-tabular">{formatBytes(summary.availableBytes)}</div>
      <div class="forge-kpi-hint">Free across reporting hosts</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Health Alerts</div>
      <div class="forge-kpi-value forge-tabular">{summary.criticalCount + summary.warningCount}</div>
      <div class="forge-kpi-hint">{summary.criticalCount} critical · {summary.warningCount} warning</div>
    </div>
  </section>

  {#if storageData.alerts.length > 0}
    <section
      class={summary.criticalCount > 0 ? 'forge-alert error' : 'forge-alert warning'}
      role="status"
      aria-label="Active storage alerts"
    >
      <div style="display: flex; flex-direction: column; gap: 8px;">
        <strong>
          Active Disk Threshold Alerts ({storageData.alerts.length})
        </strong>
        <div class="forge-list">
          {#each storageData.alerts as alert (`${alert.machineId}:${alert.mountPoint}`)}
            <div class="forge-list-item">
              <div class="forge-list-main">
                <div class="forge-list-title-row">
                  <a
                    class="forge-machine-name forge-break-all"
                    style="font-size: 13.5px;"
                    href={`/machines/${encodeURIComponent(alert.machineId)}`}
                  >
                    {alert.machineDisplayName}
                  </a>
                  <span class="forge-mono forge-break-all">{alert.mountPoint}</span>
                  <StatusBadge status={alert.health} dot />
                </div>
                <div class="forge-muted forge-mono">
                  {formatPercent(alert.utilizationPercent, 1)} used · {formatBytes(alert.usedBytes)} / {formatBytes(
                    alert.totalBytes,
                  )} ({formatBytes(alert.availableBytes)} free)
                </div>
              </div>
            </div>
          {/each}
        </div>
      </div>
    </section>
  {/if}

  <section class="forge-panel" aria-label="Storage volumes by machine">
    <div class="forge-toolbar">
      <label class="forge-sr-only" for="storage-search">Search volumes</label>
      <input
        id="storage-search"
        class="forge-input search"
        type="search"
        placeholder="Search mount point, device, filesystem, or machine…"
        bind:value={searchQuery}
        oninput={handleSearchInput}
      />

      <label class="forge-sr-only" for="storage-machine">Filter by machine</label>
      <select id="storage-machine" class="forge-select" bind:value={machineFilter} onchange={applyFilters}>
        <option value="">All machines</option>
        {#each allMachines as m (m.id)}
          <option value={m.id}>{m.displayName}</option>
        {/each}
        {#if machineFilter && !allMachines.some((m) => m.id === machineFilter)}
          <option value={machineFilter}>{machineFilter}</option>
        {/if}
      </select>

      <label class="forge-sr-only" for="storage-health">Filter by health</label>
      <select id="storage-health" class="forge-select" bind:value={healthFilter} onchange={applyFilters}>
        {#each STORAGE_HEALTH_FILTERS as h (h)}
          <option value={h}>{h === 'all' ? 'All health states' : `${h} only`}</option>
        {/each}
      </select>

      {#if hasActiveFilters}
        <button type="button" class="forge-btn compact" onclick={resetFilters}>Reset filters</button>
      {/if}
    </div>

    {#if summary.volumeCount === 0 && !hasActiveFilters}
      <div class="forge-empty-panel" style="border-style: dashed;">
        <h2 class="forge-panel-title" style="font-size: 17px; margin-bottom: 6px;">No storage volumes reported yet</h2>
        <p class="forge-panel-sub" style="max-width: 62ch; margin-bottom: 14px;">
          Mounted disks and NAS volumes are reported automatically by <span class="forge-mono">forge agent start</span>
          or via <span class="forge-mono">POST /api/agent/storage</span>.
        </p>
        <a class="forge-action-link primary" href="/">Back to Machines</a>
      </div>
    {:else if storageData.machines.length === 0}
      <div class="forge-empty-panel">
        <h2 class="forge-panel-title" style="margin-bottom: 6px;">No storage volumes match your filters</h2>
        <p class="forge-panel-sub" style="margin-bottom: 12px;">
          Reset your machine, health, or search filters to view all mounted fleet storage.
        </p>
        <button type="button" class="forge-btn primary" onclick={resetFilters}>Reset filters</button>
      </div>
    {:else}
      <div class="forge-storage-grid">
        {#each storageData.machines as m (m.machineId)}
          <article class="forge-panel" style="background: var(--surface);">
            <div class="forge-panel-head">
              <div style="min-width: 0;">
                <a class="forge-machine-name" href={`/machines/${encodeURIComponent(m.machineId)}`}>{m.displayName}</a>
                <div class="forge-muted forge-mono">
                  {formatBytes(m.usedBytes)} / {formatBytes(m.totalBytes)} ({m.volumes.length}
                  {m.volumes.length === 1 ? 'volume' : 'volumes'})
                </div>
              </div>
              <StatusBadge status={m.effectiveStatus} dot />
            </div>

            <MeterBar
              percent={m.utilizationPercent}
              label="Host total"
              valueText={`${formatPercent(m.utilizationPercent, 1)} (${formatBytes(m.availableBytes)} free)`}
              tone={thresholdTone(m.utilizationPercent, 80, 90)}
              size="md"
              ariaLabel={`${m.displayName} aggregate storage utilization`}
            />

            <div class="forge-volume-list">
              {#each m.volumes as vol (vol.id)}
                <div class="forge-volume-item" style="background: var(--raised);">
                  <div class="forge-panel-head forge-volume-head">
                    <div style="min-width: 0; max-width: 100%;">
                      <div class="forge-mono forge-break-all" style="font-weight: 600;">
                        {vol.mountPoint}{#if vol.label}{' '}<span class="forge-muted">({vol.label})</span>{/if}
                      </div>
                      <div class="forge-muted forge-mono forge-break-all">
                        {vol.deviceName} · {vol.filesystem} · {formatRelativeTime(vol.updatedAt, nowMs)}
                      </div>
                    </div>
                    <StatusBadge status={vol.health} dot />
                  </div>
                  <MeterBar
                    percent={vol.utilizationPercent}
                    label={`${formatBytes(vol.usedBytes)} / ${formatBytes(vol.totalBytes)}`}
                    valueText={`${formatPercent(vol.utilizationPercent, 1)} · ${formatBytes(vol.availableBytes)} free`}
                    tone={vol.health}
                    size="sm"
                    ariaLabel={`${m.displayName} ${vol.mountPoint} utilization`}
                  />
                </div>
              {/each}
            </div>
          </article>
        {/each}
      </div>
    {/if}
  </section>
</main>
