<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import { createRequestGuard, forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import {
    formatLiveDuration,
    formatPercent,
    formatRelativeTime,
    parseActivityFilters,
    serializeActivityFilters,
    thresholdTone,
  } from '#lib/client/forge-format';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import WorkloadDrawer from '#lib/components/forge/WorkloadDrawer.svelte';
  import {
    WORKLOAD_SORTS,
    WORKLOAD_STATUSES,
    type Workload,
    type WorkloadSort,
    type WorkloadStatus,
  } from '#lib/shared/forge';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let workloadsData = $derived(data.workloadsData);
  let loadError = $derived(data.loadError);

  let machineFilter = $derived(data.initialFilters.machine);
  let statusFilter = $derived<WorkloadStatus | 'all'>(data.initialFilters.status);
  let harnessFilter = $derived(data.initialFilters.harness);
  let searchQuery = $derived(data.initialFilters.q);
  let sortOrder = $derived<WorkloadSort>(data.initialFilters.sort);
  let pageNum = $derived(data.initialFilters.page);
  let pageLimit = $derived(data.initialFilters.limit);

  let autoRefresh = $state(true);
  let refreshing = $state(false);
  let sessionExpired = $state(false);
  let nowMs = $state(Date.now());
  let selectedWorkload = $state<Workload | null>(null);

  const SORT_LABELS: Record<WorkloadSort, string> = {
    updated_desc: 'Recently updated',
    started_desc: 'Newest started',
    started_asc: 'Oldest started',
    status_asc: 'Status (A–Z)',
    title_asc: 'Title (A–Z)',
  };

  const totalPages = $derived(Math.max(1, Math.ceil(workloadsData.total / Math.max(1, workloadsData.limit))));
  const globalWorkloadTotal = $derived(workloadsData.facets.statuses.reduce((sum, entry) => sum + entry.count, 0));
  const runningCount = $derived(workloadsData.facets.statuses.find((s) => s.status === 'running')?.count ?? 0);
  const queuedCount = $derived(workloadsData.facets.statuses.find((s) => s.status === 'queued')?.count ?? 0);
  const failedCount = $derived(workloadsData.facets.statuses.find((s) => s.status === 'failed')?.count ?? 0);
  const hasActiveFilters = $derived(
    machineFilter !== '' || statusFilter !== 'all' || harnessFilter !== '' || searchQuery.trim() !== '',
  );

  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const currentFilters = () => ({
    machine: machineFilter,
    status: statusFilter,
    harness: harnessFilter,
    q: searchQuery,
    sort: sortOrder,
    page: pageNum,
    limit: pageLimit,
  });

  const requestGuard = createRequestGuard();

  const clearPendingSearch = () => {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
  };

  const fetchWorkloads = async () => {
    const controller = requestGuard.begin();
    refreshing = true;
    try {
      const next = await forgeApi.listWorkloads(currentFilters(), { signal: controller.signal });
      if (!requestGuard.isCurrent(controller)) return;
      workloadsData = next;
      loadError = '';
      sessionExpired = false;
      if (selectedWorkload) {
        const refreshed = next.workloads.find((w) => w.id === selectedWorkload?.id);
        if (refreshed) selectedWorkload = refreshed;
      }
    } catch (err) {
      if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      if (isForgeApiError(err) && err.status === 401) {
        sessionExpired = true;
        autoRefresh = false;
      } else {
        loadError = isForgeApiError(err) ? err.message : 'Unable to refresh activity stream.';
      }
    } finally {
      if (requestGuard.release(controller)) {
        refreshing = false;
      }
    }
  };

  const applyFilterChange = (resetPage = true) => {
    clearPendingSearch();
    if (resetPage) pageNum = 1;
    const qs = serializeActivityFilters(currentFilters());
    void goto(`/activity${qs}`, { shallow: true, replace: true, reset: false });
    void fetchWorkloads();
  };

  const handleSearchInput = () => {
    clearPendingSearch();
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      applyFilterChange(true);
    }, 220);
  };

  const resetFilters = () => {
    clearPendingSearch();
    machineFilter = '';
    statusFilter = 'all';
    harnessFilter = '';
    searchQuery = '';
    sortOrder = 'updated_desc';
    pageNum = 1;
    applyFilterChange(false);
  };

  afterNavigate(({ to, type }) => {
    if (!to || to.route.id !== '/activity' || type !== 'popstate') return;
    clearPendingSearch();
    const parsed = parseActivityFilters(to.url.searchParams);
    machineFilter = parsed.machine;
    statusFilter = parsed.status;
    harnessFilter = parsed.harness;
    searchQuery = parsed.q;
    sortOrder = parsed.sort;
    pageNum = parsed.page;
    pageLimit = parsed.limit;
    void fetchWorkloads();
  });

  $effect(() => () => {
    requestGuard.abort();
    clearPendingSearch();
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    const tick = setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 1000);
    return () => clearInterval(tick);
  });

  $effect(() => {
    if (!autoRefresh || sessionExpired || typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (!document.hidden) void fetchWorkloads();
      }, 8000);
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
        void fetchWorkloads();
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
  <title>Activity · Forge</title>
</svelte:head>

<main class="forge-shell">
  <section class="forge-shell-head">
    <div>
      <div class="forge-shell-eyebrow">Live execution stream</div>
      <h1 class="forge-shell-title">Activity</h1>
      <p class="forge-shell-subtitle">
        Real-time view of running, queued, and completed agent workloads across every machine with URL-synced filtering
        and log/trace inspection.
      </p>
    </div>

    <div class="forge-head-controls">
      <div class="forge-shell-status" role="status">
        <span
          class="forge-shell-dot"
          style:background={runningCount > 0 ? 'var(--status-busy)' : 'var(--status-neutral)'}
          aria-hidden="true"
        ></span>
        <span>{runningCount} running · {queuedCount} queued</span>
      </div>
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
      <button type="button" class="forge-btn compact" disabled={refreshing} onclick={() => void fetchWorkloads()}>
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

  <section class="forge-kpi-grid" aria-label="Activity summary">
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Running</div>
      <div class="forge-kpi-value forge-tabular">{runningCount}</div>
      <div class="forge-kpi-hint">Active across fleet</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Queued</div>
      <div class="forge-kpi-value forge-tabular">{queuedCount}</div>
      <div class="forge-kpi-hint">Pending execution</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Failed</div>
      <div class="forge-kpi-value forge-tabular">{failedCount}</div>
      <div class="forge-kpi-hint">Needs attention</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Matching Results</div>
      <div class="forge-kpi-value forge-tabular">{workloadsData.total}</div>
      <div class="forge-kpi-hint">of {globalWorkloadTotal} total workloads</div>
    </div>
  </section>

  <section class="forge-panel" aria-label="Workload activity stream">
    <div class="forge-toolbar">
      <label class="forge-sr-only" for="activity-search">Search workloads</label>
      <input
        id="activity-search"
        class="forge-input search"
        type="search"
        placeholder="Search title, description, command, project, or ID…"
        bind:value={searchQuery}
        oninput={handleSearchInput}
      />

      <label class="forge-sr-only" for="activity-machine">Filter by machine</label>
      <select
        id="activity-machine"
        class="forge-select"
        bind:value={machineFilter}
        onchange={() => applyFilterChange(true)}
      >
        <option value="">All machines</option>
        {#each workloadsData.facets.machines as m (m.id)}
          <option value={m.id}>{m.displayName} ({m.count})</option>
        {/each}
        {#if machineFilter && !workloadsData.facets.machines.some((m) => m.id === machineFilter)}
          <option value={machineFilter}>{machineFilter}</option>
        {/if}
      </select>

      <label class="forge-sr-only" for="activity-status">Filter by status</label>
      <select
        id="activity-status"
        class="forge-select"
        bind:value={statusFilter}
        onchange={() => applyFilterChange(true)}
      >
        <option value="all">All statuses</option>
        {#each WORKLOAD_STATUSES as st (st)}
          {@const facetCount = workloadsData.facets.statuses.find((s) => s.status === st)?.count ?? 0}
          <option value={st}>{st} ({facetCount})</option>
        {/each}
      </select>

      <label class="forge-sr-only" for="activity-harness">Filter by harness</label>
      <select
        id="activity-harness"
        class="forge-select"
        bind:value={harnessFilter}
        onchange={() => applyFilterChange(true)}
      >
        <option value="">All harnesses</option>
        {#each workloadsData.facets.harnesses as h (h.name)}
          <option value={h.name}>{h.name} ({h.count})</option>
        {/each}
        {#if harnessFilter && !workloadsData.facets.harnesses.some((h) => h.name === harnessFilter)}
          <option value={harnessFilter}>{harnessFilter}</option>
        {/if}
      </select>

      <label class="forge-sr-only" for="activity-sort">Sort order</label>
      <select id="activity-sort" class="forge-select" bind:value={sortOrder} onchange={() => applyFilterChange(true)}>
        {#each WORKLOAD_SORTS as s (s)}
          <option value={s}>{SORT_LABELS[s]}</option>
        {/each}
      </select>

      {#if hasActiveFilters}
        <button type="button" class="forge-btn compact" onclick={resetFilters}>Reset filters</button>
      {/if}
    </div>

    {#if globalWorkloadTotal === 0 && !hasActiveFilters}
      <div class="forge-empty-panel" style="border-style: dashed;">
        <h2 class="forge-panel-title" style="font-size: 17px; margin-bottom: 6px;">No workloads recorded yet</h2>
        <p class="forge-panel-sub" style="max-width: 62ch; margin-bottom: 14px;">
          Active agent sessions, background processes, and distributed Forge jobs appear here automatically once an
          agent or worker starts reporting.
        </p>
        <div class="forge-shell-actions">
          <a class="forge-action-link primary" href="/queue">Submit a Forge Job →</a>
          <a class="forge-action-link" href="/">Back to Machines</a>
        </div>
      </div>
    {:else if workloadsData.workloads.length === 0}
      <div class="forge-empty-panel">
        <h2 class="forge-panel-title" style="margin-bottom: 6px;">No workloads match these filters</h2>
        <p class="forge-panel-sub" style="margin-bottom: 12px;">
          Adjust or reset your machine, status, harness, or search filters to view all {globalWorkloadTotal} workloads.
        </p>
        <button type="button" class="forge-btn primary" onclick={resetFilters}>Reset filters</button>
      </div>
    {:else}
      <div class="forge-table-wrap">
        <table class="forge-table">
          <thead>
            <tr>
              <th>Workload</th>
              <th>Status</th>
              <th>Machine</th>
              <th>Harness / Kind</th>
              <th>Progress</th>
              <th class="num">Duration</th>
              <th>Updated</th>
              <th>Inspector</th>
            </tr>
          </thead>
          <tbody>
            {#each workloadsData.workloads as wl (wl.id)}
              <tr>
                <td style="min-width: 200px;">
                  <button
                    type="button"
                    class="forge-list-title forge-title-btn"
                    onclick={() => {
                      selectedWorkload = wl;
                    }}
                  >
                    {wl.title}
                  </button>
                  {#if wl.project || wl.progressMessage}
                    <div class="forge-muted">
                      {#if wl.project}<span class="forge-mono">{wl.project}</span
                        >{/if}{#if wl.project && wl.progressMessage}
                        ·
                      {/if}{#if wl.progressMessage}{wl.progressMessage}{/if}
                    </div>
                  {/if}
                </td>
                <td>
                  <StatusBadge status={wl.status} dot />
                </td>
                <td>
                  <a
                    class="forge-machine-name"
                    style="font-size: 13px;"
                    href={`/machines/${encodeURIComponent(wl.machineId)}`}
                  >
                    {wl.machineDisplayName ?? wl.machineId}
                  </a>
                </td>
                <td>
                  <div class="forge-chips">
                    {#if wl.harness}
                      <span class="forge-pill accent">{wl.harness}</span>
                    {/if}
                    <span class="forge-chip">{wl.kind}</span>
                  </div>
                </td>
                <td style="min-width: 130px;">
                  {#if wl.progressPercent !== null}
                    <MeterBar
                      percent={wl.progressPercent}
                      valueText={formatPercent(wl.progressPercent, 0)}
                      tone={wl.status === 'failed'
                        ? 'critical'
                        : wl.status === 'completed'
                          ? 'healthy'
                          : thresholdTone(wl.progressPercent, 95, 101)}
                      size="sm"
                      ariaLabel={`${wl.title} progress`}
                    />
                  {:else}
                    <span class="forge-muted">—</span>
                  {/if}
                </td>
                <td class="num forge-mono">
                  {formatLiveDuration(wl.startedAt, wl.completedAt, nowMs)}
                </td>
                <td class="forge-mono forge-muted">{formatRelativeTime(wl.updatedAt, nowMs)}</td>
                <td>
                  <button
                    type="button"
                    class="forge-btn compact"
                    onclick={() => {
                      selectedWorkload = wl;
                    }}
                  >
                    Details
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="forge-pagination">
        <span>
          Page <strong class="forge-mono">{workloadsData.page}</strong> of
          <strong class="forge-mono">{totalPages}</strong> ({workloadsData.total} matching)
        </span>
        <div class="forge-inline-actions">
          <button
            type="button"
            class="forge-btn compact"
            disabled={pageNum <= 1}
            onclick={() => {
              pageNum = Math.max(1, pageNum - 1);
              applyFilterChange(false);
            }}
          >
            ← Previous
          </button>
          <button
            type="button"
            class="forge-btn compact"
            disabled={pageNum >= totalPages}
            onclick={() => {
              pageNum = Math.min(totalPages, pageNum + 1);
              applyFilterChange(false);
            }}
          >
            Next →
          </button>
        </div>
      </div>
    {/if}
  </section>
</main>

<WorkloadDrawer
  workload={selectedWorkload}
  onClose={() => {
    selectedWorkload = null;
  }}
/>
