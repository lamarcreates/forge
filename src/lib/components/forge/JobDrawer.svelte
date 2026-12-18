<script lang="ts">
  import { forgeApi, isAbortError, isForgeApiError } from '#lib/client/forge-api';
  import { formatPercent, formatTimestamp, priorityToLane } from '#lib/client/forge-format';
  import type { ForgeJob, ForgeJobEvent } from '#lib/shared/forge';
  import MeterBar from './MeterBar.svelte';
  import StatusBadge from './StatusBadge.svelte';

  interface Props {
    readonly jobId: string | null;
    readonly canOperate?: boolean | undefined;
    readonly onClose: () => void;
    readonly onMutated?: (() => void) | undefined;
  }

  let { jobId, canOperate = false, onClose, onMutated }: Props = $props();

  let job = $state<ForgeJob | null>(null);
  let events = $state<readonly ForgeJobEvent[]>([]);
  let loading = $state(false);
  let errorMsg = $state('');
  let actionBusy = $state(false);
  let actionError = $state('');

  const loadJob = async (id: string, signal?: AbortSignal) => {
    loading = true;
    errorMsg = '';
    actionError = '';
    try {
      const detail = await forgeApi.getJob(id, signal ? { signal } : undefined);
      job = detail.job;
      events = detail.events;
    } catch (err) {
      if (isAbortError(err)) return;
      errorMsg = isForgeApiError(err) ? err.message : 'Unable to load job details.';
    } finally {
      loading = false;
    }
  };

  $effect(() => {
    if (!jobId) {
      job = null;
      events = [];
      errorMsg = '';
      actionError = '';
      return;
    }
    const controller = new AbortController();
    void loadJob(jobId, controller.signal);
    return () => controller.abort();
  });

  const canCancel = $derived(
    canOperate && job !== null && (job.status === 'queued' || job.status === 'leased' || job.status === 'running'),
  );
  const canRetry = $derived(
    canOperate &&
      job !== null &&
      (job.status === 'failed' || job.status === 'cancelled' || job.status === 'dead_letter'),
  );

  const formatJson = (value: unknown): string => {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  };

  const handleCancel = async () => {
    if (!job || actionBusy) return;
    actionBusy = true;
    actionError = '';
    try {
      await forgeApi.cancelJob(job.id, { reason: 'Cancelled from Forge dashboard' });
      await loadJob(job.id);
      onMutated?.();
    } catch (err) {
      actionError = isForgeApiError(err) ? err.message : 'Unable to cancel job.';
    } finally {
      actionBusy = false;
    }
  };

  const handleRetry = async () => {
    if (!job || actionBusy) return;
    actionBusy = true;
    actionError = '';
    try {
      await forgeApi.retryJob(job.id);
      await loadJob(job.id);
      onMutated?.();
    } catch (err) {
      actionError = isForgeApiError(err) ? err.message : 'Unable to retry job.';
    } finally {
      actionBusy = false;
    }
  };

  const handleKeydown = (event: KeyboardEvent) => {
    if (jobId && event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };
</script>

<svelte:window onkeydown={handleKeydown} />

{#if jobId}
  <div class="forge-overlay-root">
    <button type="button" class="forge-backdrop" aria-label="Close job inspector" onclick={onClose}></button>

    <div class="forge-drawer" role="dialog" aria-modal="true" aria-labelledby="job-drawer-title">
      <div class="forge-drawer-head">
        <div style="min-width: 0;">
          {#if job}
            <div class="forge-inline-actions" style="margin-bottom: 6px;">
              <StatusBadge status={job.status} dot />
              <StatusBadge
                status={priorityToLane(job.priority)}
                label={`P${job.priority} ${priorityToLane(job.priority)}`}
                variant="priority"
              />
              <span class="forge-chip">{job.type}</span>
            </div>
            <h2 id="job-drawer-title" class="forge-panel-title">{job.title}</h2>
          {:else}
            <h2 id="job-drawer-title" class="forge-panel-title">Job Details</h2>
          {/if}
          <div class="forge-muted forge-mono forge-break-all">{jobId}</div>
        </div>
        <button type="button" class="forge-btn compact" aria-label="Close drawer" onclick={onClose}>Close</button>
      </div>

      <div class="forge-drawer-body">
        {#if loading && !job}
          <p class="forge-muted" role="status">Loading job details and event timeline…</p>
        {:else if errorMsg}
          <p class="forge-alert error" role="alert">{errorMsg}</p>
        {:else if job}
          {#if actionError}
            <p class="forge-alert error" role="alert">{actionError}</p>
          {/if}

          {#if job.errorMessage}
            <div class="forge-alert error" role="alert">
              <strong>Error:</strong>
              {job.errorMessage}
            </div>
          {/if}

          {#if job.progressPercent !== null}
            <MeterBar
              percent={job.progressPercent}
              label={job.progressMessage ?? 'Execution progress'}
              valueText={formatPercent(job.progressPercent, 0)}
              tone={job.status === 'failed' || job.status === 'dead_letter'
                ? 'critical'
                : job.status === 'completed'
                  ? 'healthy'
                  : 'busy'}
              ariaLabel="Job progress"
            />
          {/if}

          <div class="forge-kv-grid">
            <div class="forge-kv-item">
              <span class="forge-kv-label">Attempts</span>
              <span class="forge-kv-value forge-mono">{job.attempts} / {job.maxRetries} retries</span>
            </div>

            <div class="forge-kv-item">
              <span class="forge-kv-label">Assigned Machine</span>
              <span class="forge-kv-value">
                {#if job.assignedMachineId}
                  <a
                    class="forge-machine-name"
                    style="font-size: 13.5px;"
                    href={`/machines/${encodeURIComponent(job.assignedMachineId)}`}
                  >
                    {job.assignedMachineId}
                  </a>
                {:else}
                  <span class="forge-muted">Unassigned</span>
                {/if}
              </span>
            </div>

            <div class="forge-kv-item">
              <span class="forge-kv-label">Target Machine</span>
              <span class="forge-kv-value forge-mono">{job.targetMachineId ?? 'Any eligible'}</span>
            </div>

            <div class="forge-kv-item">
              <span class="forge-kv-label">Required Harness</span>
              <span class="forge-kv-value forge-mono">{job.requiredHarness ?? 'Any'}</span>
            </div>

            <div class="forge-kv-item">
              <span class="forge-kv-label">Created</span>
              <span class="forge-kv-value forge-mono">{formatTimestamp(job.createdAt)}</span>
            </div>

            <div class="forge-kv-item">
              <span class="forge-kv-label">Completed</span>
              <span class="forge-kv-value forge-mono">{formatTimestamp(job.completedAt)}</span>
            </div>
          </div>

          {#if job.requiredTags.length > 0}
            <div>
              <div class="forge-kv-label" style="margin-bottom: 5px;">Required Tags</div>
              <div class="forge-chips">
                {#each job.requiredTags as tag (tag)}
                  <span class="forge-chip">{tag}</span>
                {/each}
              </div>
            </div>
          {/if}

          <div>
            <div class="forge-kv-label" style="margin-bottom: 5px;">Payload</div>
            <pre class="forge-log-tail" style="max-height: 180px;">{formatJson(job.payload)}</pre>
          </div>

          {#if job.result !== null && job.result !== undefined}
            <div>
              <div class="forge-kv-label" style="margin-bottom: 5px;">Result</div>
              <pre class="forge-log-tail" style="max-height: 180px;">{formatJson(job.result)}</pre>
            </div>
          {/if}

          <div>
            <div class="forge-kv-label" style="margin-bottom: 6px;">Event Timeline ({events.length})</div>
            {#if events.length === 0}
              <p class="forge-muted">No audit events recorded.</p>
            {:else}
              <ol class="forge-timeline">
                {#each events as ev (ev.id)}
                  <li class="forge-timeline-item">
                    <div class="forge-inline-actions" style="justify-content: space-between;">
                      <span class="forge-chip">{ev.eventType}</span>
                      <span class="forge-muted forge-mono">{formatTimestamp(ev.createdAt)}</span>
                    </div>
                    {#if ev.message}
                      <div style="font-size: 13px; overflow-wrap: anywhere;">{ev.message}</div>
                    {/if}
                    {#if ev.actor || ev.machineId}
                      <div class="forge-muted forge-mono">
                        {#if ev.actor}actor: {ev.actor}{/if}{#if ev.actor && ev.machineId}
                          ·
                        {/if}{#if ev.machineId}machine: {ev.machineId}{/if}
                      </div>
                    {/if}
                  </li>
                {/each}
              </ol>
            {/if}
          </div>
        {/if}
      </div>

      <div class="forge-drawer-foot">
        {#if canCancel}
          <button type="button" class="forge-btn compact danger" disabled={actionBusy} onclick={handleCancel}>
            {actionBusy ? 'Working…' : 'Cancel Job'}
          </button>
        {/if}
        {#if canRetry}
          <button type="button" class="forge-btn compact primary" disabled={actionBusy} onclick={handleRetry}>
            {actionBusy ? 'Working…' : 'Retry Job'}
          </button>
        {/if}
        <button type="button" class="forge-btn compact" onclick={onClose}>Done</button>
      </div>
    </div>
  </div>
{/if}
