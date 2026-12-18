<script lang="ts">
  import { goto } from '$app/navigation';
  import { createRequestGuard, forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import {
    buildTokensDeviceHref,
    formatBytes,
    formatCompactNumber,
    formatDurationSeconds,
    formatPercent,
    formatRelativeTime,
    formatTimestamp,
    formatUsd,
    normalizeFormText,
    parseOptionalFiniteNumber,
    priorityToLane,
  } from '#lib/client/forge-format';
  import JobDrawer from '#lib/components/forge/JobDrawer.svelte';
  import MachineMetricsChart from '#lib/components/forge/MachineMetricsChart.svelte';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import WorkloadDrawer from '#lib/components/forge/WorkloadDrawer.svelte';
  import { MACHINE_HISTORY_WINDOWS, type MachineHistoryWindow, type Workload } from '#lib/shared/forge';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let detail = $derived(data.detail);
  let historyWindow = $derived<MachineHistoryWindow>(data.initialWindow);
  let refreshing = $state(false);
  let loadError = $state('');
  let nowMs = $state(Date.now());

  // Edit & operator state
  let editing = $state(false);
  let editDisplayName = $state('');
  let editTags = $state('');
  let editMaxConcurrency = $state<string | number | null>('4');
  let savingEdit = $state(false);
  let editError = $state('');
  let editSuccess = $state('');

  let drainBusy = $state(false);
  let confirmDelete = $state(false);
  let forceDelete = $state(false);
  let requiresForceDelete = $state(false);
  let deleting = $state(false);
  let deleteError = $state('');

  let selectedWorkload = $state<Workload | null>(null);
  let selectedJobId = $state<string | null>(null);

  const canOperate = $derived(data.user?.role === 'admin' || data.user?.role === 'operator');
  const machine = $derived(detail.machine);
  const linkedDevice = $derived(detail.linkedDevice);

  const requestGuard = createRequestGuard();

  const refreshDetail = async (nextWindow?: MachineHistoryWindow) => {
    const targetWindow = nextWindow ?? historyWindow;
    const controller = requestGuard.begin();
    refreshing = true;
    try {
      const updated = await forgeApi.getMachine(machine.id, { window: targetWindow }, { signal: controller.signal });
      if (!requestGuard.isCurrent(controller)) return;
      detail = updated;
      loadError = '';
    } catch (err) {
      if (isAbortError(err) || !requestGuard.isCurrent(controller)) return;
      loadError = isForgeApiError(err) ? err.message : 'Unable to refresh machine details.';
    } finally {
      if (requestGuard.release(controller)) {
        refreshing = false;
      }
    }
  };

  const switchWindow = (win: MachineHistoryWindow) => {
    if (win === historyWindow) return;
    historyWindow = win;
    const qs = win === '1h' ? '' : `?window=${win}`;
    void goto(`/machines/${encodeURIComponent(machine.id)}${qs}`, { shallow: true, replace: true, reset: false });
    void refreshDetail(win);
  };

  const openEdit = () => {
    editDisplayName = machine.displayName;
    editTags = machine.tags.join(', ');
    editMaxConcurrency = String(machine.maxConcurrency);
    editError = '';
    editSuccess = '';
    editing = true;
  };

  const saveEdit = async (event: SubmitEvent) => {
    event.preventDefault();
    editError = '';
    editSuccess = '';
    const cleanName = normalizeFormText(editDisplayName);
    if (!cleanName) {
      editError = 'Display name cannot be empty.';
      return;
    }
    const parsedConcurrency = parseOptionalFiniteNumber(editMaxConcurrency);
    if (
      parsedConcurrency === null ||
      !Number.isInteger(parsedConcurrency) ||
      parsedConcurrency < 1 ||
      parsedConcurrency > 1024
    ) {
      editError = 'Max concurrency must be an integer between 1 and 1024.';
      return;
    }
    const tags = editTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    savingEdit = true;
    try {
      await forgeApi.patchMachine(machine.id, {
        displayName: cleanName,
        tags,
        maxConcurrency: parsedConcurrency,
      });
      await refreshDetail();
      editing = false;
      editSuccess = 'Machine configuration updated.';
    } catch (err) {
      editError = isForgeApiError(err) ? err.message : 'Unable to update machine.';
    } finally {
      savingEdit = false;
    }
  };

  const toggleDrain = async () => {
    if (drainBusy) return;
    drainBusy = true;
    editError = '';
    editSuccess = '';
    const nextDraining = !machine.draining;
    try {
      await forgeApi.patchMachine(machine.id, { draining: nextDraining });
      await refreshDetail();
      editSuccess = nextDraining ? 'Machine set to draining mode.' : 'Machine resumed and accepting jobs.';
    } catch (err) {
      editError = isForgeApiError(err) ? err.message : 'Unable to toggle draining state.';
    } finally {
      drainBusy = false;
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    deleting = true;
    deleteError = '';
    try {
      await forgeApi.deleteMachine(machine.id, forceDelete ? { force: true } : undefined);
      await goto('/');
    } catch (err) {
      if (isForgeApiError(err) && err.code === 'MACHINE_ONLINE') {
        requiresForceDelete = true;
        forceDelete = false;
        deleteError = `${err.message} Check "Force delete online machine" below and confirm again.`;
        void refreshDetail();
      } else {
        deleteError = isForgeApiError(err) ? err.message : 'Unable to delete machine.';
      }
    } finally {
      deleting = false;
    }
  };

  $effect(() => {
    if (typeof document === 'undefined') return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (!document.hidden) {
          nowMs = Date.now();
          void refreshDetail();
        }
      }, 10_000);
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
        nowMs = Date.now();
        void refreshDetail();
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

<svelte:head>
  <title>{machine.displayName} · Machines · Forge</title>
</svelte:head>

<main class="forge-shell">
  <nav class="forge-breadcrumb" aria-label="Breadcrumb">
    <a href="/">Machines</a>
    <span aria-hidden="true">/</span>
    <span>{machine.displayName}</span>
  </nav>

  <section class="forge-shell-head">
    <div style="min-width: 0;">
      <div class="forge-inline-actions" style="margin-bottom: 6px;">
        <StatusBadge status={machine.effectiveStatus} dot />
        {#if machine.draining}
          <StatusBadge status="draining" />
        {/if}
        <span class="forge-chip">{machine.os}/{machine.arch}</span>
        {#if machine.agentVersion}
          <span class="forge-chip">agent {machine.agentVersion}</span>
        {/if}
      </div>
      <h1 class="forge-shell-title">{machine.displayName}</h1>
      <p class="forge-shell-subtitle forge-mono">
        {machine.hostname}{#if machine.ipAddress}{' · '}{machine.ipAddress}{/if} · ID: {machine.id}
      </p>
    </div>

    <div class="forge-head-controls">
      <button type="button" class="forge-btn compact" disabled={refreshing} onclick={() => void refreshDetail()}>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
      {#if canOperate}
        <button type="button" class="forge-btn compact" onclick={openEdit}>Edit Machine</button>
        <button type="button" class="forge-btn compact" disabled={drainBusy} onclick={toggleDrain}>
          {drainBusy ? 'Saving…' : machine.draining ? 'Resume Machine' : 'Drain Machine'}
        </button>
      {/if}
    </div>
  </section>

  {#if loadError}
    <p class="forge-alert error" role="alert">{loadError}</p>
  {/if}
  {#if editSuccess}
    <p class="forge-alert success" role="status">{editSuccess}</p>
  {/if}
  {#if editError}
    <p class="forge-alert error" role="alert">{editError}</p>
  {/if}

  {#if canOperate && editing}
    <section class="forge-panel" aria-label="Edit machine configuration">
      <div class="forge-panel-head">
        <div>
          <h2 class="forge-panel-title">Edit Machine</h2>
          <p class="forge-panel-sub">Update display name, concurrency slot capacity, and host routing tags.</p>
        </div>
      </div>
      <form class="forge-form-grid" novalidate onsubmit={saveEdit}>
        <div class="forge-form-field">
          <label for="edit-machine-name">Display Name</label>
          <input id="edit-machine-name" class="forge-input" type="text" bind:value={editDisplayName} required />
        </div>

        <div class="forge-form-field">
          <label for="edit-machine-concurrency">Max Concurrency (1–1024)</label>
          <input
            id="edit-machine-concurrency"
            class="forge-input forge-mono"
            type="number"
            min="1"
            max="1024"
            step="1"
            bind:value={editMaxConcurrency}
            required
          />
        </div>

        <div class="forge-form-field full">
          <label for="edit-machine-tags">Tags (comma-separated)</label>
          <input
            id="edit-machine-tags"
            class="forge-input forge-mono"
            type="text"
            placeholder="gpu, macos, studio"
            bind:value={editTags}
          />
        </div>

        <div class="forge-form-field full">
          <div class="forge-inline-actions">
            <button type="submit" class="forge-btn primary" disabled={savingEdit}>
              {savingEdit ? 'Saving…' : 'Save Changes'}
            </button>
            <button
              type="button"
              class="forge-btn"
              onclick={() => {
                editing = false;
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      </form>
    </section>
  {/if}

  <section class="forge-kpi-grid" aria-label="Machine metrics">
    <div class="forge-kpi-card">
      <div class="forge-kpi-label">CPU Utilization</div>
      <div class="forge-kpi-value forge-tabular">{formatPercent(machine.cpuPercent, 1)}</div>
      <div class="forge-kpi-hint">
        {machine.cpuCores} cores{#if machine.cpuModel}{' · '}{machine.cpuModel}{/if}
      </div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Memory</div>
      <div class="forge-kpi-value forge-tabular">{formatPercent(machine.memoryPercent, 1)}</div>
      <div class="forge-kpi-hint">
        {formatBytes(machine.memoryUsedBytes)} / {formatBytes(machine.memoryTotalBytes)}
      </div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Concurrency Slots</div>
      <div class="forge-kpi-value forge-tabular">{machine.activeSlots} / {machine.maxConcurrency}</div>
      <div class="forge-kpi-hint">{machine.runningJobsCount} running Forge jobs</div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Load & Uptime</div>
      <div class="forge-kpi-value forge-tabular">{machine.loadAvg[0].toFixed(2)}</div>
      <div class="forge-kpi-hint">
        Load {machine.loadAvg.map((v) => v.toFixed(2)).join(' / ')} · up {formatDurationSeconds(machine.uptimeSeconds)}
      </div>
    </div>

    <div class="forge-kpi-card">
      <div class="forge-kpi-label">Last Heartbeat</div>
      <div class="forge-kpi-value forge-tabular">{formatRelativeTime(machine.lastHeartbeatAt, nowMs)}</div>
      <div class="forge-kpi-hint">{formatTimestamp(machine.lastHeartbeatAt)}</div>
    </div>
  </section>

  {#if machine.tags.length > 0 || machine.harnesses.length > 0}
    <section class="forge-panel" aria-label="Machine capabilities">
      <div class="forge-kv-grid">
        <div class="forge-kv-item">
          <span class="forge-kv-label">Installed Harnesses</span>
          <div class="forge-chips" style="margin-top: 4px;">
            {#if machine.harnesses.length > 0}
              {#each machine.harnesses as h (h)}
                <span class="forge-pill accent">{h}</span>
              {/each}
            {:else}
              <span class="forge-muted">None reported</span>
            {/if}
          </div>
        </div>
        <div class="forge-kv-item">
          <span class="forge-kv-label">Tags</span>
          <div class="forge-chips" style="margin-top: 4px;">
            {#if machine.tags.length > 0}
              {#each machine.tags as tag (tag)}
                <span class="forge-chip">#{tag}</span>
              {/each}
            {:else}
              <span class="forge-muted">No tags assigned</span>
            {/if}
          </div>
        </div>
      </div>
    </section>
  {/if}

  {#if linkedDevice}
    <section class="forge-panel" aria-label="Linked token tracking">
      <div class="forge-panel-head">
        <div>
          <h2 class="forge-panel-title">Linked Token Tracking</h2>
          <p class="forge-panel-sub">
            Correlated device <span class="forge-mono">{linkedDevice.name}</span> ({linkedDevice.platform})
          </p>
        </div>
        <a class="forge-btn compact primary" href={buildTokensDeviceHref(linkedDevice.id)}> View Device Tokens → </a>
      </div>
      <div class="forge-kv-grid">
        <div class="forge-kv-item">
          <span class="forge-kv-label">Total Tokens</span>
          <span class="forge-kv-value forge-mono forge-tabular">{formatCompactNumber(linkedDevice.totalTokens)}</span>
        </div>
        <div class="forge-kv-item">
          <span class="forge-kv-label">Total API Cost</span>
          <span class="forge-kv-value forge-mono forge-tabular">{formatUsd(linkedDevice.totalCostUsd)}</span>
        </div>
        <div class="forge-kv-item">
          <span class="forge-kv-label">Usage Events</span>
          <span class="forge-kv-value forge-mono forge-tabular">{linkedDevice.eventCount.toLocaleString('en-US')}</span>
        </div>
        <div class="forge-kv-item">
          <span class="forge-kv-label">Last Token Sync</span>
          <span class="forge-kv-value forge-mono">{formatTimestamp(linkedDevice.lastSeen)}</span>
        </div>
      </div>
    </section>
  {/if}

  <section class="forge-chart-card" aria-label="Metric history">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">CPU & Memory History</h2>
        <p class="forge-panel-sub">{detail.history.length} samples in selected {historyWindow} window</p>
      </div>
      <div class="forge-segmented" role="group" aria-label="History window">
        {#each MACHINE_HISTORY_WINDOWS as win (win)}
          <button
            type="button"
            class="forge-segmented-btn"
            aria-pressed={historyWindow === win}
            onclick={() => switchWindow(win)}
          >
            {win}
          </button>
        {/each}
      </div>
    </div>

    <MachineMetricsChart samples={detail.history} window={historyWindow} machineName={machine.displayName} />
  </section>

  <section class="forge-panel" aria-label="Mounted storage volumes">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">Mounted Storage Volumes ({detail.volumes.length})</h2>
        <p class="forge-panel-sub">Disk usage and threshold health reported by this machine.</p>
      </div>
      <a class="forge-btn compact" href={`/storage?machine=${encodeURIComponent(machine.id)}`}>Open in Storage →</a>
    </div>

    {#if detail.volumes.length === 0}
      <p class="forge-muted">No storage volumes reported for this machine yet.</p>
    {:else}
      <div class="forge-volume-list">
        {#each detail.volumes as vol (vol.id)}
          <div class="forge-volume-item">
            <div class="forge-panel-head forge-volume-head">
              <div style="min-width: 0; max-width: 100%;">
                <div class="forge-mono forge-break-all" style="font-weight: 600;">
                  {vol.mountPoint}{#if vol.label}{' '}<span class="forge-muted">({vol.label})</span>{/if}
                </div>
                <div class="forge-muted forge-mono forge-break-all">
                  {vol.deviceName} · {vol.filesystem}
                </div>
              </div>
              <StatusBadge status={vol.health} dot />
            </div>
            <MeterBar
              percent={vol.utilizationPercent}
              label={`${formatBytes(vol.usedBytes)} used of ${formatBytes(vol.totalBytes)}`}
              valueText={`${formatPercent(vol.utilizationPercent, 1)} (${formatBytes(vol.availableBytes)} free)`}
              tone={vol.health}
              size="sm"
              ariaLabel={`${vol.mountPoint} storage usage`}
            />
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <div class="forge-split-2">
    <section class="forge-panel" aria-label="Machine workloads">
      <div class="forge-panel-head">
        <div>
          <h2 class="forge-panel-title">Workloads ({detail.workloads.length})</h2>
          <p class="forge-panel-sub">Active and recent agent workloads on this machine.</p>
        </div>
        <a class="forge-btn compact" href={`/activity?machine=${encodeURIComponent(machine.id)}`}>All Activity →</a>
      </div>

      {#if detail.workloads.length === 0}
        <p class="forge-muted">No workloads recorded on this machine.</p>
      {:else}
        <div class="forge-list">
          {#each detail.workloads.slice(0, 12) as wl (wl.id)}
            <div class="forge-list-item">
              <div class="forge-list-main">
                <div class="forge-list-title-row">
                  <button
                    type="button"
                    class="forge-list-title forge-title-btn"
                    onclick={() => {
                      selectedWorkload = wl;
                    }}
                  >
                    {wl.title}
                  </button>
                  <StatusBadge status={wl.status} />
                  {#if wl.harness}
                    <span class="forge-chip">{wl.harness}</span>
                  {/if}
                </div>
                <div class="forge-muted forge-mono">
                  {wl.kind} · updated {formatRelativeTime(wl.updatedAt, nowMs)}
                </div>
              </div>
              <button
                type="button"
                class="forge-btn compact"
                onclick={() => {
                  selectedWorkload = wl;
                }}
              >
                Inspect
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <section class="forge-panel" aria-label="Machine Forge jobs">
      <div class="forge-panel-head">
        <div>
          <h2 class="forge-panel-title">Recent Forge Jobs ({detail.jobs.length})</h2>
          <p class="forge-panel-sub">Distributed queue jobs assigned to or targeting this machine.</p>
        </div>
        <a class="forge-btn compact" href={`/queue?machine=${encodeURIComponent(machine.id)}`}>Open Queue →</a>
      </div>

      {#if detail.jobs.length === 0}
        <p class="forge-muted">No Forge jobs associated with this machine.</p>
      {:else}
        <div class="forge-list">
          {#each detail.jobs.slice(0, 12) as job (job.id)}
            <div class="forge-list-item">
              <div class="forge-list-main">
                <div class="forge-list-title-row">
                  <button
                    type="button"
                    class="forge-list-title forge-title-btn"
                    onclick={() => {
                      selectedJobId = job.id;
                    }}
                  >
                    {job.title}
                  </button>
                  <StatusBadge status={job.status} />
                  <StatusBadge status={priorityToLane(job.priority)} label={`P${job.priority}`} variant="priority" />
                </div>
                <div class="forge-muted forge-mono">
                  {job.type} · updated {formatRelativeTime(job.updatedAt, nowMs)}
                </div>
              </div>
              <button
                type="button"
                class="forge-btn compact"
                onclick={() => {
                  selectedJobId = job.id;
                }}
              >
                Timeline
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  </div>

  <section class="forge-panel" aria-label="Machine management">
    <div class="forge-panel-head">
      <div>
        <h2 class="forge-panel-title">Machine Management</h2>
        <p class="forge-panel-sub">
          Update display metadata, concurrency capacity, draining mode, or remove this host.
        </p>
      </div>
    </div>

    {#if !canOperate}
      <p class="forge-alert">
        Your <span class="forge-mono">{data.user?.role ?? 'viewer'}</span> role has read-only access. Ask an admin or operator
        to edit, drain, or delete machines.
      </p>
    {:else}
      <div class="forge-list-item">
        <div class="forge-list-main">
          <div class="forge-list-title">Delete Machine</div>
          <div class="forge-muted">
            Removes this machine, its metrics history, and storage snapshots. Active leased jobs will be requeued.
          </div>
          {#if deleteError}
            <p class="forge-alert error" role="alert" style="margin-top: 8px;">{deleteError}</p>
          {/if}
          {#if confirmDelete && (machine.isOnline || requiresForceDelete)}
            <label class="forge-inline-actions" style="margin-top: 8px; font-size: 12.5px; cursor: pointer;">
              <input type="checkbox" bind:checked={forceDelete} />
              <span>Force delete online machine (currently reporting live heartbeats)</span>
            </label>
          {/if}
        </div>
        <div class="forge-inline-actions">
          {#if !confirmDelete}
            <button
              type="button"
              class="forge-btn compact danger"
              onclick={() => {
                confirmDelete = true;
                forceDelete = false;
                requiresForceDelete = false;
                deleteError = '';
              }}
            >
              Delete Machine
            </button>
          {:else}
            <button
              type="button"
              class="forge-btn compact danger"
              disabled={deleting || ((machine.isOnline || requiresForceDelete) && !forceDelete)}
              onclick={handleDelete}
            >
              {deleting ? 'Deleting…' : 'Confirm Delete'}
            </button>
            <button
              type="button"
              class="forge-btn compact"
              onclick={() => {
                confirmDelete = false;
                forceDelete = false;
                requiresForceDelete = false;
                deleteError = '';
              }}
            >
              Cancel
            </button>
          {/if}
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

<JobDrawer
  jobId={selectedJobId}
  {canOperate}
  onClose={() => {
    selectedJobId = null;
  }}
  onMutated={() => void refreshDetail()}
/>
