<script lang="ts">
  import { forgeApi, isForgeApiError } from '#lib/client/forge-api';
  import { datetimeLocalToIso, normalizeFormText, parseOptionalFiniteNumber } from '#lib/client/forge-format';
  import { FORGE_HARNESSES, type ForgeJob, type MachineView } from '#lib/shared/forge';

  interface Props {
    readonly open: boolean;
    readonly machines: readonly MachineView[];
    readonly onClose: () => void;
    readonly onCreated: (job: ForgeJob) => void;
  }

  let { open, machines, onClose, onCreated }: Props = $props();

  let title = $state('');
  let jobType = $state('echo');
  let priority = $state<string | number | null>('50');
  let requiredTags = $state('');
  let requiredHarness = $state('');
  let targetMachineId = $state('');
  let maxRetries = $state<string | number | null>('3');
  let scheduledFor = $state('');
  let payloadText = $state('{\n  "message": "hello from forge"\n}');
  let submitting = $state(false);
  let formError = $state('');

  const payloadError = $derived.by(() => {
    const trimmed = payloadText.trim();
    if (!trimmed) return '';
    try {
      JSON.parse(trimmed);
      return '';
    } catch {
      return 'Payload must be valid JSON.';
    }
  });

  const resetForm = () => {
    title = '';
    jobType = 'echo';
    priority = '50';
    requiredTags = '';
    requiredHarness = '';
    targetMachineId = '';
    maxRetries = '3';
    scheduledFor = '';
    payloadText = '{\n  "message": "hello from forge"\n}';
    formError = '';
  };

  $effect(() => {
    if (open) {
      formError = '';
    }
  });

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    formError = '';
    const cleanTitle = title.trim();
    const cleanType = jobType.trim();
    if (!cleanTitle) {
      formError = 'Job title is required.';
      return;
    }
    if (!cleanType) {
      formError = 'Job type is required.';
      return;
    }
    if (payloadError) {
      formError = payloadError;
      return;
    }

    const parsedPriority = parseOptionalFiniteNumber(priority);
    if (parsedPriority === null || !Number.isInteger(parsedPriority) || parsedPriority < 0 || parsedPriority > 100) {
      formError = 'Priority must be an integer between 0 and 100.';
      return;
    }

    const parsedRetries = parseOptionalFiniteNumber(maxRetries);
    if (parsedRetries === null || !Number.isInteger(parsedRetries) || parsedRetries < 0 || parsedRetries > 20) {
      formError = 'Max retries must be an integer between 0 and 20.';
      return;
    }

    let payload: unknown = {};
    if (payloadText.trim()) {
      try {
        payload = JSON.parse(payloadText);
      } catch {
        formError = 'Payload must be valid JSON.';
        return;
      }
    }

    const tags = requiredTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const cleanScheduled = normalizeFormText(scheduledFor);
    const scheduledIso = cleanScheduled ? datetimeLocalToIso(cleanScheduled) : null;
    if (cleanScheduled && !scheduledIso) {
      formError = 'Scheduled time must be a valid date and time.';
      return;
    }

    submitting = true;
    try {
      const response = await forgeApi.createJob({
        title: cleanTitle,
        type: cleanType,
        priority: parsedPriority,
        ...(tags.length > 0 ? { requiredTags: tags } : {}),
        ...(requiredHarness ? { requiredHarness } : {}),
        ...(targetMachineId ? { targetMachineId } : {}),
        payload,
        maxRetries: parsedRetries,
        ...(scheduledIso ? { scheduledFor: scheduledIso } : {}),
      });
      resetForm();
      onCreated(response.job);
      onClose();
    } catch (err) {
      formError = isForgeApiError(err) ? err.message : 'Unable to submit job.';
    } finally {
      submitting = false;
    }
  };

  const handleKeydown = (event: KeyboardEvent) => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="forge-overlay-root modal">
    <button type="button" class="forge-backdrop" aria-label="Close submit job dialog" onclick={onClose}></button>

    <div class="forge-modal" role="dialog" aria-modal="true" aria-labelledby="submit-job-title">
      <div class="forge-modal-head">
        <div>
          <h2 id="submit-job-title" class="forge-panel-title">Submit Forge Job</h2>
          <p class="forge-panel-sub">Enqueue work for distributed execution across eligible fleet workers.</p>
        </div>
        <button type="button" class="forge-btn compact" aria-label="Close modal" onclick={onClose}>Close</button>
      </div>

      <form class="forge-modal-body" novalidate onsubmit={handleSubmit}>
        {#if formError}
          <p class="forge-alert error" role="alert">{formError}</p>
        {/if}

        <div class="forge-form-grid">
          <div class="forge-form-field full">
            <label for="job-title">Title</label>
            <input
              id="job-title"
              class="forge-input"
              type="text"
              placeholder="e.g. Sync workspace token telemetry"
              bind:value={title}
              required
            />
          </div>

          <div class="forge-form-field">
            <label for="job-type">Job Type</label>
            <input
              id="job-type"
              class="forge-input forge-mono"
              type="text"
              placeholder="echo, noop, token-sync"
              bind:value={jobType}
              required
            />
          </div>

          <div class="forge-form-field">
            <label for="job-priority">Priority (0–100)</label>
            <input
              id="job-priority"
              class="forge-input forge-mono"
              type="number"
              min="0"
              max="100"
              step="1"
              bind:value={priority}
            />
          </div>

          <div class="forge-form-field">
            <label for="job-harness">Required Harness</label>
            <select id="job-harness" class="forge-select" bind:value={requiredHarness}>
              <option value="">Any harness</option>
              {#each FORGE_HARNESSES as h (h)}
                <option value={h}>{h}</option>
              {/each}
            </select>
          </div>

          <div class="forge-form-field">
            <label for="job-machine">Target Machine</label>
            <select id="job-machine" class="forge-select" bind:value={targetMachineId}>
              <option value="">Any eligible machine</option>
              {#each machines as m (m.id)}
                <option value={m.id}>{m.displayName} ({m.effectiveStatus})</option>
              {/each}
            </select>
          </div>

          <div class="forge-form-field">
            <label for="job-tags">Required Tags (comma-separated)</label>
            <input
              id="job-tags"
              class="forge-input forge-mono"
              type="text"
              placeholder="gpu, macos, studio"
              bind:value={requiredTags}
            />
          </div>

          <div class="forge-form-field">
            <label for="job-retries">Max Retries (0–20)</label>
            <input
              id="job-retries"
              class="forge-input forge-mono"
              type="number"
              min="0"
              max="20"
              step="1"
              bind:value={maxRetries}
            />
          </div>

          <div class="forge-form-field full">
            <label for="job-scheduled">Schedule For (optional)</label>
            <input id="job-scheduled" class="forge-input forge-mono" type="datetime-local" bind:value={scheduledFor} />
          </div>

          <div class="forge-form-field full">
            <label for="job-payload">JSON Payload</label>
            <textarea id="job-payload" class="forge-textarea forge-mono" rows="5" bind:value={payloadText}></textarea>
            {#if payloadError}
              <span class="forge-muted" style="color: var(--status-offline);" role="alert">{payloadError}</span>
            {/if}
          </div>
        </div>

        <div class="forge-modal-foot" style="padding: 12px 0 0; border-top: 1px solid var(--border);">
          <button type="button" class="forge-btn" onclick={onClose}>Cancel</button>
          <button type="submit" class="forge-btn primary" disabled={submitting || Boolean(payloadError)}>
            {submitting ? 'Submitting…' : 'Enqueue Job'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}
