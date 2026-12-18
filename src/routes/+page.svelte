<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import { createRequestGuard, forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import {
    formatBytes,
    formatPercent,
    formatRelativeTime,
    MACHINE_FILTER_STATUSES,
    parseMachineFilters,
    serializeMachineFilters,
    thresholdTone,
    type MachineFilterStatus,
  } from '#lib/client/forge-format';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import Sparkline from '#lib/components/forge/Sparkline.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import SubscriptionQuotaPanel from '#lib/components/forge/SubscriptionQuotaPanel.svelte';
  import WorkloadDrawer from '#lib/components/forge/WorkloadDrawer.svelte';
  import type { Workload } from '#lib/shared/forge';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let machinesData = $derived(data.machinesData);
  let storageAlerts = $derived(data.storageAlerts);
  let subscriptionsData = $derived(data.subscriptionsData);
  let knownTags = $derived<readonly string[]>(data.fleetTags);
  let knownOses = $derived<readonly string[]>(data.fleetOses);
  let loadError = $derived(data.loadError);

  let statusFilter = $derived<MachineFilterStatus>(data.initialFilters.status);
  let tagFilter = $derived(data.initialFilters.tag);
  let osFilter = $derived(data.initialFilters.os);
  let searchQuery = $derived(data.initialFilters.q);

  let viewMode = $state<'grid' | 'table'>('grid');
  let autoRefresh = $state(true);
  let refreshing = $state(false);
  let sessionExpired = $state(false);
  let lastUpdatedMs = $state(Date.now());
  let nowMs = $state(Date.now());
  let selectedWorkload = $state<Workload | null>(null);

  const canOperate = $derived(data.user?.role === 'admin' || data.user?.role === 'operator');
  const summary = $derived(machinesData.summary);
  const machines = $derived(machinesData.machines);

  const availableTags = $derived.by(() => {
    const set = new Set<string>(knownTags);
    for (const m of machines) {
      for (const tag of m.tags) set.add(tag);
    }
    if (tagFilter) set.add(tagFilter);
    return [...set].sort((a, b) => a.localeCompare(b));
  });

  const availableOses = $derived.by(() => {
    const set = new Set<string>(knownOses);
    for (const m of machines) {
      if (m.os) set.add(m.os);
    }
    if (osFilter) set.add(osFilter);
    return [...set].sort((a, b) => a.localeCompare(b));
  });

  const hasActiveFilters = $derived(
    statusFilter !== 'all' || tagFilter !== '' || osFilter !== '' || searchQuery.trim() !== '',
  );

  const requestGuard = createRequestGuard();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const clearPendingSearch = () => {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
  };

  const fetchFleet = async (opts?: { readonly includeMeta?: boolean }) => {
    const controller = requestGuard.begin();
    refreshing = true;
    try {
      const filters = { status: statusFilter, tag: tagFilter, os: osFilter, q: searchQuery };
      const isFiltered = filters.status !== 'all' || filters.tag !== '' || filters.os !== '' || filters.q.trim() !== '';
      const includeMeta = opts?.includeMeta ?? true;
      const [machinesRes, storageRes, subsRes] = await Promise.all([
        forgeApi.listMachines(filters, { signal: controller.signal }),
        includeMeta ? forgeApi.listStorage({ health: 'all' }, { signal: controller.signal }).catch(() => null) : null,
        includeMeta ? forgeApi.listSubscriptions(undefined, { signal: controller.signal }).catch(() => null) : null,
      ]);
      if (!requestGuard.isCurrent(controller)) return;
      machinesData = machinesRes;
      if (!isFiltered) {
        const nextTags = new Set<string>();
        const nextOses = new Set<string>();
        for (const m of machinesRes.machines) {
          for (const tag of m.tags) nextTags.add(tag);
          if (m.os) nextOses.add(m.os);
        }
        knownTags = [...nextTags].sort((a, b) => a.localeCompare(b));
        knownOses = [...nextOses].sort((a, b) => a.localeCompare(b));
      } else if (machinesRes.machines.length > 0) {
        const nextTags = new Set<string>(knownTags);
        const nextOses = new Set<string>(knownOses);
        for (const m of machinesRes.machines) {
          for (const tag of m.tags) nextTags.add(tag);
          if (m.os) nextOses.add(m.os);
        }
        knownTags = [...nextTags].sort((a, b) => a.localeCompare(b));
        knownOses = [...nextOses].sort((a, b) => a.localeCompare(b));
      }
      if (storageRes) storageAlerts = storageRes.alerts;
      if (subsRes) subscriptionsData = subsRes;
      loadError = '';
      sessionExpired = false;
      lastUpdatedMs = Date.now();
    } catch (err) {
      if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      if (isForgeApiError(err) && err.status === 401) {
        sessionExpired = true;
        autoRefresh = false;
      } else {
        loadError = isForgeApiError(err) ? err.message : 'Unable to refresh fleet telemetry.';
      }
    } finally {
      if (requestGuard.release(controller)) {
        refreshing = false;
      }
    }
  };

  const syncUrlAndFetch = (immediate = true) => {
    clearPendingSearch();
    const qs = serializeMachineFilters({
      status: statusFilter,
      tag: tagFilter,
      os: osFilter,
      q: searchQuery,
    });
    const target = `/${qs}`;
    void goto(target, { shallow: true, replace: true, reset: false });
    if (immediate) {
      void fetchFleet({ includeMeta: false });
    }
  };

  const handleSearchInput = () => {
    clearPendingSearch();
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      syncUrlAndFetch(true);
    }, 220);
  };

  const resetFilters = () => {
    clearPendingSearch();
    statusFilter = 'all';
    tagFilter = '';
    osFilter = '';
    searchQuery = '';
    syncUrlAndFetch(true);
  };

  afterNavigate(({ to, type }) => {
    if (!to || to.route.id !== '/' || type !== 'popstate') return;
    clearPendingSearch();
    const parsed = parseMachineFilters(to.url.searchParams);
    statusFilter = parsed.status;
    tagFilter = parsed.tag;
    osFilter = parsed.os;
    searchQuery = parsed.q;
    void fetchFleet({ includeMeta: false });
  });

  $effect(() => () => {
    requestGuard.abort();
    clearPendingSearch();
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    const clock = setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 5000);
    return () => clearInterval(clock);
  });

  $effect(() => {
    if (!autoRefresh || sessionExpired || typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | undefined;

    const start = () => {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (!document.hidden) void fetchFleet({ includeMeta: true });
      }, 10_000);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void fetchFleet({ includeMeta: true });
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

  const storageAlertTotal = $derived(summary.storageWarnings + summary.storageCriticals);
</script>

<svelte:head>
  <title>Machines · Forge</title>
</svelte:head>

<main class="forge-shell">
  <section class="forge-shell-head">
    <div>
      <div class="forge-shell-eyebrow">Fleet overview</div>
      <h1 class="forge-shell-title">Machines</h1>
      <p class="forge-shell-subtitle">
        Live status, CPU/RAM telemetry, active agent workloads, and subscription quota headroom across your Forge fleet.
      </p>
    </div>

    <div class="forge-head-controls">
      <div class="forge-shell-status" role="status">
        <span
          class="forge-shell-dot"
          style:background={summary.online > 0 ? 'var(--status-online)' : 'var(--status-neutral)'}
          aria-hidden="true"
        ></span>
        <span>{summary.online} of {summary.total} online</span>
        <span class="forge-muted">· {formatRelativeTime(new Date(lastUpdatedMs).toISOString(), nowMs)}</span>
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

      <button
        type="button"
        class="forge-btn compact"
        disabled={refreshing}
        onclick={() => void fetchFleet({ includeMeta: true })}
      >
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

  <section class="forge-kpi-grid" aria-label="Fleet summary">
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Online Machines</div>
      <div class="forge-kpi-value forge-tabular">{summary.online} / {summary.total}</div>
      <div class="forge-kpi-hint">
        {summary.busy} busy · {summary.idle} idle · {summary.degraded} degraded · {summary.offline} offline
      </div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Fleet CPU Avg</div>
      <div class="forge-kpi-value forge-tabular">
        {summary.total > 0 ? formatPercent(summary.avgCpuPercent, 1) : '—'}
      </div>
      <div class="forge-kpi-hint">{summary.totalCores} total cores</div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Fleet Memory</div>
      <div class="forge-kpi-value forge-tabular">
        {summary.totalMemoryBytes > 0 ? formatBytes(summary.usedMemoryBytes) : '—'}
      </div>
      <div class="forge-kpi-hint">
        {summary.totalMemoryBytes > 0 ? `of ${formatBytes(summary.totalMemoryBytes)}` : 'Across active hosts'}
      </div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Active Workloads</div>
      <div class="forge-kpi-value forge-tabular">{summary.activeWorkloads}</div>
      <div class="forge-kpi-hint">{summary.runningJobs} running · {summary.queuedJobs} queued jobs</div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Storage Alerts</div>
      <div class="forge-kpi-value forge-tabular">{storageAlertTotal}</div>
      <div class="forge-kpi-hint">
        {summary.storageCriticals} critical · {summary.storageWarnings} warning
      </div>
    </div>
  </section>

  {#if storageAlertTotal > 0 || storageAlerts.length > 0}
    <section
      class={summary.storageCriticals > 0 ? 'forge-alert error' : 'forge-alert warning'}
      role="status"
      aria-label="Storage alerts"
    >
      <div class="forge-panel-head">
        <div>
          <strong>
            Storage Alert: {summary.storageCriticals} critical, {summary.storageWarnings} warning
          </strong>
          {#if storageAlerts.length > 0}
            <div class="forge-muted forge-break-all" style="color: inherit; opacity: 0.9; margin-top: 3px;">
              {#each storageAlerts.slice(0, 3) as alert, idx (`${alert.machineId}:${alert.mountPoint}`)}
                {#if idx > 0}{' · '}{/if}
                <span class="forge-mono forge-break-all">
                  {alert.machineDisplayName} ({alert.mountPoint}: {formatPercent(alert.utilizationPercent, 0)})
                </span>
              {/each}
            </div>
          {/if}
        </div>
        <a class="forge-btn compact" href="/storage">Inspect Storage →</a>
      </div>
    </section>
  {/if}

  <section aria-label="Subscription usage summary">
    <SubscriptionQuotaPanel
      subscriptions={subscriptionsData.subscriptions}
      summary={subscriptionsData.summary}
      variant="compact"
      canManage={canOperate}
      showTokensLink={true}
      title="Current Subscription Usage"
    />
  </section>

  <section class="forge-panel" aria-label="Machine fleet">
    <div class="forge-toolbar">
      <label class="forge-sr-only" for="fleet-search">Search machines</label>
      <input
        id="fleet-search"
        class="forge-input search"
        type="search"
        placeholder="Search hostname, display name, IP, or tag…"
        bind:value={searchQuery}
        oninput={handleSearchInput}
      />

      <label class="forge-sr-only" for="fleet-status">Filter by status</label>
      <select id="fleet-status" class="forge-select" bind:value={statusFilter} onchange={() => syncUrlAndFetch(true)}>
        {#each MACHINE_FILTER_STATUSES as st (st)}
          <option value={st}>{st === 'all' ? 'All statuses' : st}</option>
        {/each}
      </select>

      <label class="forge-sr-only" for="fleet-tag">Filter by tag</label>
      <select id="fleet-tag" class="forge-select" bind:value={tagFilter} onchange={() => syncUrlAndFetch(true)}>
        <option value="">All tags</option>
        {#each availableTags as tag (tag)}
          <option value={tag}>{tag}</option>
        {/each}
      </select>

      <label class="forge-sr-only" for="fleet-os">Filter by OS</label>
      <select id="fleet-os" class="forge-select" bind:value={osFilter} onchange={() => syncUrlAndFetch(true)}>
        <option value="">All OS</option>
        {#each availableOses as os (os)}
          <option value={os}>{os}</option>
        {/each}
      </select>

      {#if hasActiveFilters}
        <button type="button" class="forge-btn compact" onclick={resetFilters}>Reset filters</button>
      {/if}

      <div class="forge-segmented" role="group" aria-label="Display layout">
        <button
          type="button"
          class="forge-segmented-btn"
          aria-pressed={viewMode === 'grid'}
          onclick={() => {
            viewMode = 'grid';
          }}
        >
          Grid
        </button>
        <button
          type="button"
          class="forge-segmented-btn"
          aria-pressed={viewMode === 'table'}
          onclick={() => {
            viewMode = 'table';
          }}
        >
          Table
        </button>
      </div>
    </div>

    {#if summary.total === 0}
      <div class="forge-empty-panel" style="border-style: dashed;">
        <h2 class="forge-panel-title" style="font-size: 17px; margin-bottom: 6px;">No machines reporting yet</h2>
        <p class="forge-panel-sub" style="max-width: 62ch; margin-bottom: 14px;">
          Start the Forge telemetry agent on any workstation, server, or build node to stream live CPU, memory, storage,
          and active agent workloads here.
        </p>
        <pre class="forge-log-tail" style="max-height: 80px; margin-bottom: 14px;">forge agent start</pre>
        <div class="forge-shell-actions">
          <a class="forge-action-link primary" href="/settings/api-keys">Create Agent API Key →</a>
          <a class="forge-action-link" href="/tokens">Open Token Tracking →</a>
        </div>
      </div>
    {:else if machines.length === 0}
      <div class="forge-empty-panel">
        <h2 class="forge-panel-title" style="margin-bottom: 6px;">No machines match the current filters</h2>
        <p class="forge-panel-sub" style="margin-bottom: 12px;">
          {summary.total}
          {summary.total === 1 ? 'machine is' : 'machines are'} registered in the fleet, but none match your search or filter
          criteria.
        </p>
        <button type="button" class="forge-btn primary" onclick={resetFilters}>Reset filters</button>
      </div>
    {:else if viewMode === 'grid'}
      <div class="forge-machine-grid">
        {#each machines as m (m.id)}
          <article class="forge-machine-card">
            <div class="forge-machine-head">
              <div style="min-width: 0;">
                <a class="forge-machine-name" href={`/machines/${encodeURIComponent(m.id)}`}>{m.displayName}</a>
                <div class="forge-machine-meta">
                  {m.hostname} · {m.os}/{m.arch}{#if m.ipAddress}{' · '}{m.ipAddress}{/if}
                </div>
              </div>
              <div class="forge-inline-actions" style="flex-shrink: 0;">
                <StatusBadge status={m.effectiveStatus} dot />
                {#if m.draining}
                  <StatusBadge status="draining" />
                {/if}
              </div>
            </div>

            <div class="forge-machine-metrics">
              <MeterBar
                percent={m.cpuPercent}
                label={`CPU (${m.cpuCores}c)`}
                valueText={formatPercent(m.cpuPercent, 0)}
                tone={thresholdTone(m.cpuPercent, 75, 90)}
                size="sm"
                ariaLabel={`${m.displayName} CPU utilization`}
              />
              <MeterBar
                percent={m.memoryPercent}
                label="Memory"
                valueText={`${formatBytes(m.memoryUsedBytes)} / ${formatBytes(m.memoryTotalBytes)}`}
                tone={thresholdTone(m.memoryPercent, 80, 92)}
                size="sm"
                ariaLabel={`${m.displayName} memory utilization`}
              />
            </div>

            <div>
              <Sparkline
                values={m.recentHistory.map((s) => s.cpuPercent)}
                stroke={m.effectiveStatus === 'offline' ? 'var(--status-offline)' : 'var(--accent)'}
                label={`${m.displayName} recent CPU trend`}
              />
            </div>

            <div class="forge-sub-window-meta">
              <span>
                Slots: <strong class="forge-mono">{m.activeSlots} / {m.maxConcurrency}</strong>
                {#if m.runningJobsCount > 0}
                  · {m.runningJobsCount} {m.runningJobsCount === 1 ? 'job' : 'jobs'}
                {/if}
              </span>
              <span>Seen {formatRelativeTime(m.lastHeartbeatAt, nowMs)}</span>
            </div>

            {#if m.tags.length > 0 || m.harnesses.length > 0}
              <div class="forge-chips">
                {#each m.harnesses as h (h)}
                  <span class="forge-pill accent">{h}</span>
                {/each}
                {#each m.tags as tag (tag)}
                  <span class="forge-chip">#{tag}</span>
                {/each}
              </div>
            {/if}

            {#if m.activeWorkloads.length > 0}
              <div class="forge-machine-workloads">
                <div class="forge-kv-label">Active Workloads ({m.activeWorkloads.length})</div>
                {#each m.activeWorkloads.slice(0, 3) as wl (wl.id)}
                  <div class="forge-mini-workload">
                    <button
                      type="button"
                      class="forge-mini-workload-title"
                      style="text-align: left; text-decoration: underline dotted;"
                      onclick={() => {
                        selectedWorkload = wl;
                      }}
                    >
                      {wl.title}
                    </button>
                    <StatusBadge status={wl.status} />
                  </div>
                {/each}
                {#if m.activeWorkloads.length > 3}
                  <a class="forge-muted" href={`/activity?machine=${encodeURIComponent(m.id)}`}>
                    +{m.activeWorkloads.length - 3} more workloads →
                  </a>
                {/if}
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {:else}
      <div class="forge-table-wrap">
        <table class="forge-table">
          <thead>
            <tr>
              <th>Machine</th>
              <th>Status</th>
              <th>CPU</th>
              <th>Memory</th>
              <th>Slots</th>
              <th>Workloads</th>
              <th>Tags & Harnesses</th>
              <th>Heartbeat</th>
            </tr>
          </thead>
          <tbody>
            {#each machines as m (m.id)}
              <tr>
                <td>
                  <a
                    class="forge-machine-name"
                    style="font-size: 13.5px;"
                    href={`/machines/${encodeURIComponent(m.id)}`}
                  >
                    {m.displayName}
                  </a>
                  <div class="forge-machine-meta">{m.hostname} · {m.os}/{m.arch}</div>
                </td>
                <td>
                  <div class="forge-inline-actions">
                    <StatusBadge status={m.effectiveStatus} dot />
                    {#if m.draining}
                      <StatusBadge status="draining" />
                    {/if}
                  </div>
                </td>
                <td class="num forge-mono">{formatPercent(m.cpuPercent, 1)} ({m.cpuCores}c)</td>
                <td class="num forge-mono">
                  {formatPercent(m.memoryPercent, 0)} ({formatBytes(m.memoryUsedBytes)})
                </td>
                <td class="num forge-mono">{m.activeSlots} / {m.maxConcurrency}</td>
                <td class="num forge-mono">{m.activeWorkloads.length}</td>
                <td>
                  <div class="forge-chips">
                    {#each m.harnesses as h (h)}
                      <span class="forge-pill accent">{h}</span>
                    {/each}
                    {#each m.tags as tag (tag)}
                      <span class="forge-chip">#{tag}</span>
                    {/each}
                  </div>
                </td>
                <td class="forge-mono forge-muted">{formatRelativeTime(m.lastHeartbeatAt, nowMs)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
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
