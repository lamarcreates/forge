<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import { createRequestGuard, forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import {
    formatDurationMs,
    formatPercent,
    formatRelativeTime,
    parseQueueFilters,
    priorityToLane,
    QUEUE_PRIORITY_FILTERS,
    serializeQueueFilters,
    type QueuePriorityFilter,
  } from '#lib/client/forge-format';
  import JobDrawer from '#lib/components/forge/JobDrawer.svelte';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import QueueThroughputChart from '#lib/components/forge/QueueThroughputChart.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import SubmitJobModal from '#lib/components/forge/SubmitJobModal.svelte';
  import {
    FORGE_JOB_STATUSES,
    QUEUE_STATS_WINDOWS,
    type ForgeJob,
    type ForgeJobStatus,
    type QueueStatsWindow,
  } from '#lib/shared/forge';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let stats = $derived(data.stats);
  let jobsData = $derived(data.jobsData);
  let machines = $derived(data.machines);
  let loadError = $derived(data.loadError);

  let chartWindow = $derived<QueueStatsWindow>(data.initialFilters.window);
  let statusFilter = $derived<ForgeJobStatus | 'all'>(data.initialFilters.status);
  let priorityFilter = $derived<QueuePriorityFilter>(data.initialFilters.priority);
  let machineFilter = $derived(data.initialFilters.machine);
  let searchQuery = $derived(data.initialFilters.q);
  let pageNum = $derived(data.initialFilters.page);
  let selectedJobId = $derived<string | null>(data.initialFilters.job || null);

  let submitOpen = $state(false);
  let autoRefresh = $state(true);
  let refreshing = $state(false);
  let sessionExpired = $state(false);
  let actionBusyId = $state<string | null>(null);
  let actionFeedback = $state('');
  let actionError = $state('');
  let nowMs = $state(Date.now());

  const canOperate = $derived(data.user?.role === 'admin' || data.user?.role === 'operator');
  const totalPages = $derived(Math.max(1, Math.ceil(jobsData.total / Math.max(1, jobsData.limit))));
  const totalJobsAllTime = $derived(
    stats.counts.queued +
      stats.counts.leased +
      stats.counts.running +
      stats.counts.completed +
      stats.counts.failed +
      stats.counts.cancelled +
      stats.counts.deadLetter,
  );
  const hasActiveFilters = $derived(
    statusFilter !== 'all' || priorityFilter !== 'all' || machineFilter !== '' || searchQuery.trim() !== '',
  );
  const drainingMachineIds = $derived(new Set(machines.filter((m) => m.draining).map((m) => m.id)));
  const machineNamesById = $derived.by(() => {
    const names = new Map<string, string>();
    for (const m of stats.machines) {
      names.set(m.machineId, m.displayName);
    }
    for (const m of machines) {
      names.set(m.id, m.displayName);
    }
    return names;
  });

  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  const currentFilters = () => ({
    window: chartWindow,
    status: statusFilter,
    priority: priorityFilter,
    machine: machineFilter,
    q: searchQuery,
    page: pageNum,
    job: selectedJobId ?? '',
  });

  const syncUrl = () => {
    const qs = serializeQueueFilters(currentFilters());
    void goto(`/queue${qs}`, { shallow: true, replace: true, reset: false });
  };

  const requestGuard = createRequestGuard();

  const clearPendingSearch = () => {
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
  };

  const fetchQueue = async () => {
    const controller = requestGuard.begin();
    refreshing = true;
    try {
      const [statsRes, jobsRes, machinesRes] = await Promise.all([
        forgeApi.getQueueStats({ window: chartWindow }, { signal: controller.signal }),
        forgeApi.listJobs(
          {
            status: statusFilter,
            priority: priorityFilter,
            machine: machineFilter,
            q: searchQuery,
            page: pageNum,
            limit: 25,
          },
          { signal: controller.signal },
        ),
        forgeApi.listMachines(undefined, { signal: controller.signal }).catch(() => null),
      ]);
      if (!requestGuard.isCurrent(controller)) return;
      stats = statsRes;
      jobsData = jobsRes;
      if (machinesRes) machines = machinesRes.machines;
      loadError = '';
      sessionExpired = false;
    } catch (err) {
      if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      if (isForgeApiError(err) && err.status === 401) {
        sessionExpired = true;
        autoRefresh = false;
      } else {
        loadError = isForgeApiError(err) ? err.message : 'Unable to refresh Forge queue.';
      }
    } finally {
      if (requestGuard.release(controller)) {
        refreshing = false;
      }
    }
  };

  const applyFilters = (resetPage = true) => {
    clearPendingSearch();
    if (resetPage) pageNum = 1;
    syncUrl();
    void fetchQueue();
  };

  const handleSearchInput = () => {
    clearPendingSearch();
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      applyFilters(true);
    }, 220);
  };

  const resetFilters = () => {
    clearPendingSearch();
    statusFilter = 'all';
    priorityFilter = 'all';
    machineFilter = '';
    searchQuery = '';
    pageNum = 1;
    applyFilters(false);
  };

  const toggleLane = (lane: 'critical' | 'high' | 'normal' | 'low') => {
    priorityFilter = priorityFilter === lane ? 'all' : lane;
    applyFilters(true);
  };

  const openJobDrawer = (id: string) => {
    selectedJobId = id;
    syncUrl();
  };

  const closeJobDrawer = () => {
    selectedJobId = null;
    syncUrl();
  };

  const canCancelJob = (job: ForgeJob): boolean =>
    canOperate && (job.status === 'queued' || job.status === 'leased' || job.status === 'running');

  const canRetryJob = (job: ForgeJob): boolean =>
    canOperate && (job.status === 'failed' || job.status === 'cancelled' || job.status === 'dead_letter');

  const handleCancelJob = async (job: ForgeJob) => {
    if (actionBusyId) return;
    actionBusyId = job.id;
    actionError = '';
    actionFeedback = '';
    try {
      await forgeApi.cancelJob(job.id, { reason: 'Cancelled from Forge Queue UI' });
      actionFeedback = `Cancelled "${job.title}".`;
      await fetchQueue();
    } catch (err) {
      actionError = isForgeApiError(err) ? err.message : 'Unable to cancel job.';
    } finally {
      actionBusyId = null;
    }
  };

  const handleRetryJob = async (job: ForgeJob) => {
    if (actionBusyId) return;
    actionBusyId = job.id;
    actionError = '';
    actionFeedback = '';
    try {
      await forgeApi.retryJob(job.id);
      actionFeedback = `Re-queued "${job.title}" for retry.`;
      await fetchQueue();
    } catch (err) {
      actionError = isForgeApiError(err) ? err.message : 'Unable to retry job.';
    } finally {
      actionBusyId = null;
    }
  };

  afterNavigate(({ to, type }) => {
    if (!to || to.route.id !== '/queue' || type !== 'popstate') return;
    clearPendingSearch();
    const parsed = parseQueueFilters(to.url.searchParams);
    chartWindow = parsed.window;
    statusFilter = parsed.status;
    priorityFilter = parsed.priority;
    machineFilter = parsed.machine;
    searchQuery = parsed.q;
    pageNum = parsed.page;
    selectedJobId = parsed.job || null;
    void fetchQueue();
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
        if (!document.hidden) void fetchQueue();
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
        void fetchQueue();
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

  const priorityLanesList = $derived([
    { key: 'critical' as const, label: 'Critical (80–100)', count: stats.priorityLanes.critical },
    { key: 'high' as const, label: 'High (60–79)', count: stats.priorityLanes.high },
    { key: 'normal' as const, label: 'Normal (30–59)', count: stats.priorityLanes.normal },
    { key: 'low' as const, label: 'Low (0–29)', count: stats.priorityLanes.low },
  ]);
</script>

<svelte:head>
  <title>Queue · Forge</title>
</svelte:head>

<main class="forge-shell">
  <section class="forge-shell-head">
    <div>
      <div class="forge-shell-eyebrow">Compute load & scheduling</div>
      <h1 class="forge-shell-title">Forge Queue</h1>
      <p class="forge-shell-subtitle">
        Monitor distributed job execution, per-machine concurrency slot utilization, waiting priority lanes, and queue
        throughput.
      </p>
    </div>

    <div class="forge-head-controls">
      {#if canOperate}
        <button
          type="button"
          class="forge-btn primary"
          onclick={() => {
            submitOpen = true;
          }}
        >
          + Submit Job
        </button>
      {/if}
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
      <button type="button" class="forge-btn compact" disabled={refreshing} onclick={() => void fetchQueue()}>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  </section>

  {#if !canOperate}
    <p class="forge-alert">
      Viewing queue in read-only mode (<span class="forge-mono">{data.user?.role ?? 'viewer'}</span>). Operators and
      admins can submit, cancel, and retry jobs.
    </p>
  {/if}

  {#if sessionExpired}
    <div class="forge-alert error" role="alert">
      Session expired. <a href="/login" style="color: inherit; text-decoration: underline;">Sign in again</a> to resume live
      updates.
    </div>
  {:else if loadError}
    <p class="forge-alert error" role="alert">{loadError}</p>
  {/if}
  {#if actionError}
    <p class="forge-alert error" role="alert">{actionError}</p>
  {/if}
  {#if actionFeedback}
    <p class="forge-alert success" role="status">{actionFeedback}</p>
  {/if}

  <section class="forge-kpi-grid" aria-label="Queue KPIs">
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Queued</div>
      <div class="forge-kpi-value forge-tabular">{stats.counts.queued}</div>
      <div class="forge-kpi-hint">Waiting for eligible workers</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Running / Leased</div>
      <div class="forge-kpi-value forge-tabular">{stats.counts.running + stats.counts.leased}</div>
      <div class="forge-kpi-hint">{stats.counts.running} running · {stats.counts.leased} leased</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Completed</div>
      <div class="forge-kpi-value forge-tabular">{stats.counts.completed}</div>
      <div class="forge-kpi-hint">Avg run {formatDurationMs(stats.avgRunMs)}</div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Failed / Dead-Letter</div>
      <div class="forge-kpi-value forge-tabular">{stats.counts.failed + stats.counts.deadLetter}</div>
      <div class="forge-kpi-hint">
        {stats.counts.failed} failed · {stats.counts.deadLetter} dead-letter · {stats.counts.cancelled} cancelled
      </div>
    </div>
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Avg Wait Time</div>
      <div class="forge-kpi-value forge-tabular">{formatDurationMs(stats.avgWaitMs)}</div>
      <div class="forge-kpi-hint">Enqueue → worker claim</div>
    </div>
  </section>

  <section class="forge-panel" aria-label="Waiting priority lanes">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">Waiting Priority Lanes</h2>
        <p class="forge-panel-sub">Click a priority lane to filter the jobs table below.</p>
      </div>
      {#if priorityFilter !== 'all'}
        <button
          type="button"
          class="forge-btn compact"
          onclick={() => {
            priorityFilter = 'all';
            applyFilters(true);
          }}
        >
          Clear lane filter
        </button>
      {/if}
    </div>

    <div class="forge-lane-grid">
      {#each priorityLanesList as lane (lane.key)}
        <button
          type="button"
          class={priorityFilter === lane.key ? 'forge-lane-btn active' : 'forge-lane-btn'}
          aria-pressed={priorityFilter === lane.key}
          onclick={() => toggleLane(lane.key)}
        >
          <div class="forge-inline-actions" style="justify-content: space-between; width: 100%;">
            <StatusBadge status={lane.key} label={lane.key} variant="priority" />
            <span class="forge-kpi-value forge-tabular" style="font-size: 20px;">{lane.count}</span>
          </div>
          <span class="forge-muted">{lane.label}</span>
        </button>
      {/each}
    </div>
  </section>

  <section class="forge-chart-card" aria-label="Queue throughput chart">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">Queue Throughput & Load</h2>
        <p class="forge-panel-sub">Enqueued, completed, and failed jobs over {chartWindow}.</p>
      </div>
      <div class="forge-segmented" role="group" aria-label="Throughput time window">
        {#each QUEUE_STATS_WINDOWS as win (win)}
          <button
            type="button"
            class="forge-segmented-btn"
            aria-pressed={chartWindow === win}
            onclick={() => {
              chartWindow = win;
              applyFilters(false);
            }}
          >
            {win}
          </button>
        {/each}
      </div>
    </div>

    <QueueThroughputChart buckets={stats.throughput} window={chartWindow} />
  </section>

  <section class="forge-panel" aria-label="Per-machine concurrency slot matrix">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">Machine Concurrency Slot Matrix</h2>
        <p class="forge-panel-sub">Active execution slots vs configured concurrency limit across fleet workers.</p>
      </div>
    </div>

    {#if stats.machines.length === 0}
      <p class="forge-muted">
        No machines registered yet. Start <span class="forge-mono">forge worker start</span> on a node to claim queued jobs.
      </p>
    {:else}
      <div class="forge-slot-grid">
        {#each stats.machines as m (m.machineId)}
          {@const utilPct = m.maxConcurrency > 0 ? (m.activeSlots / m.maxConcurrency) * 100 : 0}
          {@const pipCap = Math.min(m.maxConcurrency, 16)}
          {@const filledPips = Math.min(pipCap, Math.round((m.activeSlots / Math.max(1, m.maxConcurrency)) * pipCap))}
          <div class="forge-slot-card">
            <div class="forge-panel-head">
              <a
                class="forge-machine-name"
                style="font-size: 13.5px;"
                href={`/machines/${encodeURIComponent(m.machineId)}`}
              >
                {m.displayName}
              </a>
              <div class="forge-inline-actions" style="flex-shrink: 0;">
                <StatusBadge status={m.effectiveStatus} dot />
                {#if drainingMachineIds.has(m.machineId)}
                  <StatusBadge status="draining" />
                {/if}
              </div>
            </div>

            <MeterBar
              percent={utilPct}
              label={`${m.activeSlots} / ${m.maxConcurrency} slots`}
              valueText={formatPercent(utilPct, 0)}
              tone={utilPct >= 95 ? 'critical' : utilPct >= 75 ? 'warning' : 'busy'}
              size="sm"
              ariaLabel={`${m.displayName} slot utilization`}
            />

            <div class="forge-slot-pips" aria-hidden="true">
              {#each Array.from({ length: pipCap }, (_, i) => i) as idx (idx)}
                <span class={idx < filledPips ? 'forge-slot-pip filled' : 'forge-slot-pip'}></span>
              {/each}
            </div>

            <div class="forge-muted forge-mono">
              {m.runningJobs} active {m.runningJobs === 1 ? 'job' : 'jobs'}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <section class="forge-panel" aria-label="Queued and recent jobs">
    <div class="forge-toolbar">
      <label class="forge-sr-only" for="queue-search">Search jobs</label>
      <input
        id="queue-search"
        class="forge-input search"
        type="search"
        placeholder="Search job title, type, error, or ID…"
        bind:value={searchQuery}
        oninput={handleSearchInput}
      />

      <label class="forge-sr-only" for="queue-status">Filter by status</label>
      <select id="queue-status" class="forge-select" bind:value={statusFilter} onchange={() => applyFilters(true)}>
        <option value="all">All statuses</option>
        {#each FORGE_JOB_STATUSES as st (st)}
          <option value={st}>{st}</option>
        {/each}
      </select>

      <label class="forge-sr-only" for="queue-priority">Filter by priority</label>
      <select id="queue-priority" class="forge-select" bind:value={priorityFilter} onchange={() => applyFilters(true)}>
        {#each QUEUE_PRIORITY_FILTERS as p (p)}
          <option value={p}>{p === 'all' ? 'All priorities' : `${p} priority`}</option>
        {/each}
      </select>

      <label class="forge-sr-only" for="queue-machine">Filter by machine</label>
      <select id="queue-machine" class="forge-select" bind:value={machineFilter} onchange={() => applyFilters(true)}>
        <option value="">All machines</option>
        {#each machines as m (m.id)}
          <option value={m.id}>{m.displayName}</option>
        {/each}
        {#if machineFilter && !machines.some((m) => m.id === machineFilter)}
          <option value={machineFilter}>{machineFilter}</option>
        {/if}
      </select>

      {#if hasActiveFilters}
        <button type="button" class="forge-btn compact" onclick={resetFilters}>Reset filters</button>
      {/if}
    </div>

    {#if totalJobsAllTime === 0 && !hasActiveFilters}
      <div class="forge-empty-panel" style="border-style: dashed;">
        <h2 class="forge-panel-title" style="font-size: 17px; margin-bottom: 6px;">No jobs in the Forge queue yet</h2>
        <p class="forge-panel-sub" style="max-width: 62ch; margin-bottom: 14px;">
          Enqueue distributed jobs from the button below or via the CLI, and run workers on any machine in your fleet.
        </p>
        <pre class="forge-log-tail" style="max-height: 80px; margin-bottom: 14px;">forge worker start</pre>
        {#if canOperate}
          <button
            type="button"
            class="forge-btn primary"
            onclick={() => {
              submitOpen = true;
            }}
          >
            + Submit First Job
          </button>
        {/if}
      </div>
    {:else if jobsData.jobs.length === 0}
      <div class="forge-empty-panel">
        <h2 class="forge-panel-title" style="margin-bottom: 6px;">No jobs match the current filters</h2>
        <p class="forge-panel-sub" style="margin-bottom: 12px;">
          Reset filters to inspect all queued and completed jobs.
        </p>
        <button type="button" class="forge-btn primary" onclick={resetFilters}>Reset filters</button>
      </div>
    {:else}
      <div class="forge-table-wrap">
        <table class="forge-table">
          <thead>
            <tr>
              <th>Job</th>
              <th>Status</th>
              <th>Priority</th>
              <th>Machine</th>
              <th class="num">Attempts</th>
              <th>Updated</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {#each jobsData.jobs as job (job.id)}
              <tr>
                <td style="min-width: 210px;">
                  <button type="button" class="forge-list-title forge-title-btn" onclick={() => openJobDrawer(job.id)}>
                    {job.title}
                  </button>
                  <div class="forge-muted forge-mono">
                    {job.type}{#if job.requiredHarness}{' · '}{job.requiredHarness}{/if}
                  </div>
                </td>
                <td>
                  <StatusBadge status={job.status} dot />
                </td>
                <td>
                  <StatusBadge
                    status={priorityToLane(job.priority)}
                    label={`P${job.priority} ${priorityToLane(job.priority)}`}
                    variant="priority"
                  />
                </td>
                <td>
                  {#if job.assignedMachineId}
                    <a
                      class="forge-machine-name"
                      style="font-size: 13px;"
                      href={`/machines/${encodeURIComponent(job.assignedMachineId)}`}
                    >
                      {machineNamesById.get(job.assignedMachineId) ?? job.assignedMachineId}
                    </a>
                  {:else if job.targetMachineId}
                    <span class="forge-muted forge-mono"
                      >target: {machineNamesById.get(job.targetMachineId) ?? job.targetMachineId}</span
                    >
                  {:else}
                    <span class="forge-muted">Any eligible</span>
                  {/if}
                </td>
                <td class="num forge-mono">{job.attempts} / {job.maxRetries}</td>
                <td class="forge-mono forge-muted">{formatRelativeTime(job.updatedAt, nowMs)}</td>
                <td>
                  <div class="forge-inline-actions">
                    <button type="button" class="forge-btn compact" onclick={() => openJobDrawer(job.id)}>
                      Inspect
                    </button>
                    {#if canCancelJob(job)}
                      <button
                        type="button"
                        class="forge-btn compact danger"
                        disabled={actionBusyId === job.id}
                        onclick={() => void handleCancelJob(job)}
                      >
                        Cancel
                      </button>
                    {/if}
                    {#if canRetryJob(job)}
                      <button
                        type="button"
                        class="forge-btn compact primary"
                        disabled={actionBusyId === job.id}
                        onclick={() => void handleRetryJob(job)}
                      >
                        Retry
                      </button>
                    {/if}
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="forge-pagination">
        <span>
          Page <strong class="forge-mono">{jobsData.page}</strong> of
          <strong class="forge-mono">{totalPages}</strong> ({jobsData.total} matching)
        </span>
        <div class="forge-inline-actions">
          <button
            type="button"
            class="forge-btn compact"
            disabled={pageNum <= 1}
            onclick={() => {
              pageNum = Math.max(1, pageNum - 1);
              applyFilters(false);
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
              applyFilters(false);
            }}
          >
            Next →
          </button>
        </div>
      </div>
    {/if}
  </section>
</main>

<SubmitJobModal
  open={submitOpen}
  {machines}
  onClose={() => {
    submitOpen = false;
  }}
  onCreated={(created) => {
    actionFeedback = `Enqueued "${created.title}" (${created.id}).`;
    actionError = '';
    void fetchQueue();
  }}
/>

<JobDrawer jobId={selectedJobId} {canOperate} onClose={closeJobDrawer} onMutated={() => void fetchQueue()} />
