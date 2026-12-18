<script lang="ts">
  import { formatLiveDuration, formatPercent, formatTimestamp, thresholdTone } from '#lib/client/forge-format';
  import { safeTraceUrl, safeWebUrl, type Workload } from '#lib/shared/forge';
  import MeterBar from './MeterBar.svelte';
  import StatusBadge from './StatusBadge.svelte';

  interface Props {
    readonly workload: Workload | null;
    readonly onClose: () => void;
  }

  let { workload, onClose }: Props = $props();
  let nowMs = $state(Date.now());

  $effect(() => {
    if (!workload || workload.completedAt || typeof document === 'undefined') return;
    nowMs = Date.now();
    const timer = setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  const traceHref = $derived(workload ? safeTraceUrl(workload.traceUrl) : null);
  const isExternalTrace = $derived(traceHref !== null && !traceHref.startsWith('/'));
  const safeT3Url = $derived(workload ? safeWebUrl(workload.t3ThreadUrl) : null);
  const metadataEntries = $derived(workload ? Object.entries(workload.metadata) : []);

  const formatMetadataValue = (value: unknown): string => {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };

  const handleKeydown = (event: KeyboardEvent) => {
    if (workload && event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };
</script>

<svelte:window onkeydown={handleKeydown} />

{#if workload}
  <div class="forge-overlay-root">
    <button type="button" class="forge-backdrop" aria-label="Close workload inspector" onclick={onClose}></button>

    <div class="forge-drawer" role="dialog" aria-modal="true" aria-labelledby="workload-drawer-title">
      <div class="forge-drawer-head">
        <div style="min-width: 0;">
          <div class="forge-inline-actions" style="margin-bottom: 6px;">
            <StatusBadge status={workload.status} dot />
            <span class="forge-chip">{workload.kind}</span>
            {#if workload.harness}
              <span class="forge-chip">{workload.harness}</span>
            {/if}
          </div>
          <h2 id="workload-drawer-title" class="forge-panel-title">{workload.title}</h2>
          <div class="forge-muted forge-mono forge-break-all">{workload.id}</div>
        </div>
        <button type="button" class="forge-btn compact" aria-label="Close drawer" onclick={onClose}>Close</button>
      </div>

      <div class="forge-drawer-body">
        {#if workload.description}
          <div>
            <div class="forge-kv-label">Description</div>
            <p class="forge-panel-sub" style="color: var(--ink); margin-top: 4px;">{workload.description}</p>
          </div>
        {/if}

        {#if workload.progressPercent !== null}
          <div>
            <MeterBar
              percent={workload.progressPercent}
              label={workload.progressMessage ?? 'Progress'}
              valueText={formatPercent(workload.progressPercent, 0)}
              tone={workload.status === 'failed'
                ? 'critical'
                : workload.status === 'completed'
                  ? 'healthy'
                  : thresholdTone(workload.progressPercent, 95, 101)}
              ariaLabel="Workload progress"
            />
          </div>
        {:else if workload.progressMessage}
          <div class="forge-alert">{workload.progressMessage}</div>
        {/if}

        <div class="forge-kv-grid">
          <div class="forge-kv-item">
            <span class="forge-kv-label">Machine</span>
            <span class="forge-kv-value">
              <a
                class="forge-machine-name"
                style="font-size: 13.5px;"
                href={`/machines/${encodeURIComponent(workload.machineId)}`}
              >
                {workload.machineDisplayName ?? workload.machineId}
              </a>
            </span>
          </div>

          <div class="forge-kv-item">
            <span class="forge-kv-label">Duration</span>
            <span class="forge-kv-value forge-mono forge-tabular">
              {formatLiveDuration(workload.startedAt, workload.completedAt, nowMs)}
            </span>
          </div>

          <div class="forge-kv-item">
            <span class="forge-kv-label">Started</span>
            <span class="forge-kv-value forge-mono">{formatTimestamp(workload.startedAt)}</span>
          </div>

          <div class="forge-kv-item">
            <span class="forge-kv-label">Updated</span>
            <span class="forge-kv-value forge-mono">{formatTimestamp(workload.updatedAt)}</span>
          </div>

          {#if workload.project}
            <div class="forge-kv-item">
              <span class="forge-kv-label">Project</span>
              <span class="forge-kv-value forge-mono">{workload.project}</span>
            </div>
          {/if}

          {#if workload.pid !== null}
            <div class="forge-kv-item">
              <span class="forge-kv-label">PID</span>
              <span class="forge-kv-value forge-mono">{workload.pid}</span>
            </div>
          {/if}
        </div>

        {#if workload.command}
          <div>
            <div class="forge-kv-label" style="margin-bottom: 4px;">Command</div>
            <pre class="forge-log-tail" style="max-height: 120px;">{workload.command}</pre>
          </div>
        {/if}

        {#if workload.jobId || traceHref || safeT3Url}
          <div class="forge-inline-actions">
            {#if workload.jobId}
              <a class="forge-btn compact" href={`/queue?job=${encodeURIComponent(workload.jobId)}`}>
                View Forge Job →
              </a>
            {/if}
            {#if traceHref}
              {#if isExternalTrace}
                <a class="forge-btn compact primary" href={traceHref} target="_blank" rel="noopener noreferrer">
                  Open Trace ↗
                </a>
              {:else}
                <a class="forge-btn compact primary" href={traceHref}>Open Trace →</a>
              {/if}
            {/if}
            {#if safeT3Url}
              <a class="forge-btn compact" href={safeT3Url} target="_blank" rel="noopener noreferrer">
                Open T3 Thread ↗
              </a>
            {/if}
          </div>
        {/if}

        {#if metadataEntries.length > 0}
          <div>
            <div class="forge-kv-label" style="margin-bottom: 6px;">Metadata</div>
            <div class="forge-table-wrap">
              <table class="forge-table compact">
                <thead>
                  <tr>
                    <th>Key</th>
                    <th>Value</th>
                  </tr>
                </thead>
                <tbody>
                  {#each metadataEntries as [key, value] (key)}
                    <tr>
                      <td class="forge-mono">{key}</td>
                      <td class="forge-mono forge-break-all">{formatMetadataValue(value)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        <div>
          <div class="forge-kv-label" style="margin-bottom: 6px;">Log Tail</div>
          {#if workload.logTail}
            <pre class="forge-log-tail">{workload.logTail}</pre>
          {:else}
            <p class="forge-muted">No log output captured for this workload.</p>
          {/if}
        </div>
      </div>

      <div class="forge-drawer-foot">
        <a class="forge-btn compact" href={`/machines/${encodeURIComponent(workload.machineId)}`}>
          Inspect Machine →
        </a>
        <button type="button" class="forge-btn compact" onclick={onClose}>Done</button>
      </div>
    </div>
  </div>
{/if}
