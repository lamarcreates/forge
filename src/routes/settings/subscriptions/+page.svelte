<script lang="ts">
  import { forgeApi, isForgeApiError } from '#lib/client/forge-api';
  import {
    datetimeLocalToIso,
    formatPercent,
    formatQuotaValue,
    formatResetCountdown,
    formatUsd,
    isoToDatetimeLocal,
    normalizeFormText,
    parseOptionalFiniteNumber,
    providerSeriesColor,
    resolveEditedResetAt,
    SUBSCRIPTION_PRESETS,
    worstSubscriptionStatus,
    type SubscriptionPreset,
  } from '#lib/client/forge-format';
  import MeterBar from '#lib/components/forge/MeterBar.svelte';
  import StatusBadge from '#lib/components/forge/StatusBadge.svelte';
  import {
    FORGE_HARNESSES,
    SUBSCRIPTION_BILLING_CYCLES,
    SUBSCRIPTION_QUOTA_UNITS,
    type SubscriptionBillingCycle,
    type SubscriptionCreateInput,
    type SubscriptionPatchInput,
    type SubscriptionQuotaUnit,
    type SubscriptionView,
  } from '#lib/shared/forge';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let subscriptionsData = $derived(data.subscriptionsData);
  let loadError = $derived(data.loadError);
  let nowMs = $state(Date.now());

  const canOperate = $derived(data.user?.role === 'admin' || data.user?.role === 'operator');

  const CYCLE_LABELS: Record<SubscriptionBillingCycle, string> = {
    rolling_5h: 'Rolling 5 hours',
    rolling_24h: 'Rolling 24 hours',
    weekly: 'Weekly (7 days)',
    monthly: 'Monthly (30 days)',
    custom: 'Custom window',
  };

  // Create form state
  let provider = $state('anthropic');
  let planName = $state('');
  let accountLabel = $state('');
  let harness = $state('claude');
  let billingCycle = $state<SubscriptionBillingCycle>('rolling_5h');
  let customWindowSeconds = $state<string | number | null>('18000');
  let quotaUnit = $state<SubscriptionQuotaUnit>('usd');
  let quotaLimit = $state<string | number | null>('45');
  let monthlyPriceUsd = $state<string | number | null>('200');
  let resetAtLocal = $state('');
  let overrideUsed = $state<string | number | null>('');

  let hasSecondary = $state(false);
  let secondaryLabel = $state('Weekly');
  let secondaryWindowSeconds = $state<string | number | null>('604800');
  let secondaryQuotaLimit = $state<string | number | null>('250');
  let secondaryOverrideUsed = $state<string | number | null>('');
  let secondaryResetAtLocal = $state('');

  let creating = $state(false);
  let createError = $state('');
  let createSuccess = $state('');

  // List actions & inline edit state
  let listError = $state('');
  let listSuccess = $state('');
  let busyId = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);

  let editingId = $state<string | null>(null);
  let editProvider = $state('');
  let editPlanName = $state('');
  let editAccountLabel = $state('');
  let editHarness = $state('');
  let editBillingCycle = $state<SubscriptionBillingCycle>('rolling_5h');
  let editWindowSeconds = $state<string | number | null>('');
  let editQuotaUnit = $state<SubscriptionQuotaUnit>('usd');
  let editQuotaLimit = $state<string | number | null>('');
  let editMonthlyPriceUsd = $state<string | number | null>('');
  let editOverrideUsed = $state<string | number | null>('');
  let editResetAtLocal = $state('');
  let editInitialResetAtLocal = $state('');
  let editHasSecondary = $state(false);
  let editSecondaryLabel = $state('');
  let editSecondaryWindowSeconds = $state<string | number | null>('');
  let editSecondaryQuotaLimit = $state<string | number | null>('');
  let editSecondaryOverrideUsed = $state<string | number | null>('');
  let editSecondaryResetAtLocal = $state('');
  let editInitialSecondaryResetAtLocal = $state('');
  let savingEdit = $state(false);
  let editError = $state('');

  const reloadSubscriptions = async () => {
    try {
      subscriptionsData = await forgeApi.listSubscriptions({ includeDisabled: true });
      loadError = '';
    } catch (err) {
      loadError = isForgeApiError(err) ? err.message : 'Unable to refresh subscriptions.';
    }
  };

  const applyPreset = (preset: SubscriptionPreset) => {
    provider = preset.provider;
    planName = preset.planName;
    harness = preset.harness;
    billingCycle = preset.billingCycle;
    customWindowSeconds = String(preset.windowSeconds);
    quotaUnit = preset.quotaUnit;
    quotaLimit = String(preset.quotaLimit);
    monthlyPriceUsd = String(preset.monthlyPriceUsd);
    resetAtLocal = '';
    overrideUsed = '';

    if (preset.secondaryWindowSeconds !== undefined && preset.secondaryQuotaLimit !== undefined) {
      hasSecondary = true;
      secondaryLabel = preset.secondaryWindowLabel ?? 'Weekly';
      secondaryWindowSeconds = String(preset.secondaryWindowSeconds);
      secondaryQuotaLimit = String(preset.secondaryQuotaLimit);
      secondaryOverrideUsed = '';
      secondaryResetAtLocal = '';
    } else {
      hasSecondary = false;
      secondaryLabel = 'Weekly';
      secondaryWindowSeconds = '604800';
      secondaryQuotaLimit = '';
      secondaryOverrideUsed = '';
      secondaryResetAtLocal = '';
    }
    createError = '';
    createSuccess = `Loaded "${preset.label}" preset into form. Review values and click Add Subscription.`;
  };

  const handleCreate = async (event: SubmitEvent) => {
    event.preventDefault();
    createError = '';
    createSuccess = '';

    const cleanProvider = normalizeFormText(provider).toLowerCase();
    const cleanPlan = normalizeFormText(planName);
    const cleanHarness = normalizeFormText(harness).toLowerCase();
    const parsedLimit = parseOptionalFiniteNumber(quotaLimit);
    const parsedPriceRaw = parseOptionalFiniteNumber(monthlyPriceUsd);
    const parsedPrice = parsedPriceRaw === null ? 0 : parsedPriceRaw;

    if (!cleanProvider || !cleanPlan || !cleanHarness) {
      createError = 'Provider, plan name, and harness are required.';
      return;
    }
    if (parsedLimit === null || !Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      createError = 'Quota limit must be greater than 0.';
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      createError = 'Monthly price must be 0 or greater.';
      return;
    }

    let parsedWindowSec: number | undefined;
    if (billingCycle === 'custom') {
      const n = parseOptionalFiniteNumber(customWindowSeconds);
      if (n === null || !Number.isInteger(n) || n < 1 || n > 31_622_400) {
        createError = 'Custom window seconds must be an integer between 1 and 31622400.';
        return;
      }
      parsedWindowSec = n;
    }

    let parsedOverride: number | null | undefined;
    const overrideNum = parseOptionalFiniteNumber(overrideUsed);
    if (overrideNum !== null) {
      if (!Number.isFinite(overrideNum) || overrideNum < 0) {
        createError = 'Current used override must be 0 or greater.';
        return;
      }
      parsedOverride = overrideNum;
    }

    const cleanResetAt = normalizeFormText(resetAtLocal);
    const parsedResetIso = cleanResetAt ? datetimeLocalToIso(cleanResetAt) : null;
    if (cleanResetAt && !parsedResetIso) {
      createError = 'Primary reset time must be a valid date and time.';
      return;
    }

    let secWindowSec: number | undefined;
    let secLimit: number | undefined;
    let secOverride: number | undefined;
    let secResetIso: string | null = null;

    if (hasSecondary) {
      const sw = parseOptionalFiniteNumber(secondaryWindowSeconds);
      const sl = parseOptionalFiniteNumber(secondaryQuotaLimit);
      if (sw === null || !Number.isInteger(sw) || sw < 1 || sw > 31_622_400) {
        createError = 'Secondary window seconds must be a positive integer.';
        return;
      }
      if (sl === null || !Number.isFinite(sl) || sl <= 0) {
        createError = 'Secondary quota limit must be greater than 0.';
        return;
      }
      secWindowSec = sw;
      secLimit = sl;

      const so = parseOptionalFiniteNumber(secondaryOverrideUsed);
      if (so !== null) {
        if (!Number.isFinite(so) || so < 0) {
          createError = 'Secondary used override must be 0 or greater.';
          return;
        }
        secOverride = so;
      }
      const cleanSecReset = normalizeFormText(secondaryResetAtLocal);
      if (cleanSecReset) {
        secResetIso = datetimeLocalToIso(cleanSecReset);
        if (!secResetIso) {
          createError = 'Secondary reset time must be a valid date and time.';
          return;
        }
      }
    }

    const body: SubscriptionCreateInput = {
      provider: cleanProvider,
      planName: cleanPlan,
      accountLabel: normalizeFormText(accountLabel),
      harness: cleanHarness,
      billingCycle,
      ...(parsedWindowSec !== undefined ? { windowSeconds: parsedWindowSec } : {}),
      quotaUnit,
      quotaLimit: parsedLimit,
      monthlyPriceUsd: parsedPrice,
      ...(parsedResetIso !== null ? { resetAt: parsedResetIso } : {}),
      ...(parsedOverride !== undefined ? { overrideUsed: parsedOverride } : {}),
      ...(hasSecondary
        ? {
            secondaryWindowLabel: normalizeFormText(secondaryLabel) || 'Secondary',
            secondaryWindowSeconds: secWindowSec,
            secondaryQuotaLimit: secLimit,
            ...(secOverride !== undefined ? { secondaryOverrideUsed: secOverride } : {}),
            ...(secResetIso !== null ? { secondaryResetAt: secResetIso } : {}),
          }
        : {}),
      enabled: true,
    };

    creating = true;
    try {
      const created = await forgeApi.createSubscription(body);
      planName = '';
      accountLabel = '';
      overrideUsed = '';
      resetAtLocal = '';
      secondaryOverrideUsed = '';
      secondaryResetAtLocal = '';
      createSuccess = `Added subscription "${created.subscription.planName}".`;
      await reloadSubscriptions();
    } catch (err) {
      createError = isForgeApiError(err) ? err.message : 'Unable to create subscription.';
    } finally {
      creating = false;
    }
  };

  const startEdit = (sub: SubscriptionView) => {
    editingId = sub.id;
    editProvider = sub.provider;
    editPlanName = sub.planName;
    editAccountLabel = sub.accountLabel;
    editHarness = sub.harness;
    editBillingCycle = sub.billingCycle;
    editWindowSeconds = String(sub.primaryWindow.windowSeconds);
    editQuotaUnit = sub.quotaUnit;
    editQuotaLimit = String(sub.primaryWindow.limit);
    editMonthlyPriceUsd = String(sub.monthlyPriceUsd);
    editOverrideUsed = sub.primaryWindow.source === 'override' ? String(sub.primaryWindow.used) : '';
    const initialResetLocal = isoToDatetimeLocal(sub.primaryWindow.resetAt);
    editResetAtLocal = initialResetLocal;
    editInitialResetAtLocal = initialResetLocal;

    if (sub.secondaryWindow) {
      editHasSecondary = true;
      editSecondaryLabel = sub.secondaryWindow.label;
      editSecondaryWindowSeconds = String(sub.secondaryWindow.windowSeconds);
      editSecondaryQuotaLimit = String(sub.secondaryWindow.limit);
      editSecondaryOverrideUsed = sub.secondaryWindow.source === 'override' ? String(sub.secondaryWindow.used) : '';
      const initialSecResetLocal = isoToDatetimeLocal(sub.secondaryWindow.resetAt);
      editSecondaryResetAtLocal = initialSecResetLocal;
      editInitialSecondaryResetAtLocal = initialSecResetLocal;
    } else {
      editHasSecondary = false;
      editSecondaryLabel = 'Weekly';
      editSecondaryWindowSeconds = '604800';
      editSecondaryQuotaLimit = '';
      editSecondaryOverrideUsed = '';
      editSecondaryResetAtLocal = '';
      editInitialSecondaryResetAtLocal = '';
    }
    editError = '';
  };

  const saveEdit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!editingId) return;
    editError = '';
    listError = '';
    listSuccess = '';

    const cleanEditProvider = normalizeFormText(editProvider).toLowerCase();
    const cleanEditPlan = normalizeFormText(editPlanName);
    const cleanEditHarness = normalizeFormText(editHarness).toLowerCase();
    const parsedLimit = parseOptionalFiniteNumber(editQuotaLimit);
    const parsedPriceRaw = parseOptionalFiniteNumber(editMonthlyPriceUsd);
    const parsedPrice = parsedPriceRaw === null ? 0 : parsedPriceRaw;

    if (!cleanEditProvider || !cleanEditPlan || !cleanEditHarness) {
      editError = 'Provider, plan name, and harness are required.';
      return;
    }
    if (parsedLimit === null || !Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      editError = 'Quota limit must be greater than 0.';
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      editError = 'Monthly price must be 0 or greater.';
      return;
    }

    let parsedWindowSec: number | undefined;
    if (editBillingCycle === 'custom') {
      const n = parseOptionalFiniteNumber(editWindowSeconds);
      if (n === null || !Number.isInteger(n) || n < 1 || n > 31_622_400) {
        editError = 'Custom window seconds must be a positive integer.';
        return;
      }
      parsedWindowSec = n;
    }

    let parsedOverride: number | null = null;
    const editOverrideNum = parseOptionalFiniteNumber(editOverrideUsed);
    if (editOverrideNum !== null) {
      if (!Number.isFinite(editOverrideNum) || editOverrideNum < 0) {
        editError = 'Used override must be 0 or greater.';
        return;
      }
      parsedOverride = editOverrideNum;
    }

    const cleanResetAt = normalizeFormText(editResetAtLocal);
    const resolvedResetAt = resolveEditedResetAt(cleanResetAt, editInitialResetAtLocal);
    if (cleanResetAt !== '' && resolvedResetAt === null) {
      editError = 'Reset timestamp is invalid.';
      return;
    }

    let patch: SubscriptionPatchInput = {
      provider: cleanEditProvider,
      planName: cleanEditPlan,
      accountLabel: normalizeFormText(editAccountLabel),
      harness: cleanEditHarness,
      billingCycle: editBillingCycle,
      ...(parsedWindowSec !== undefined ? { windowSeconds: parsedWindowSec } : {}),
      quotaUnit: editQuotaUnit,
      quotaLimit: parsedLimit,
      monthlyPriceUsd: parsedPrice,
      overrideUsed: parsedOverride,
      ...(resolvedResetAt !== undefined ? { resetAt: resolvedResetAt } : {}),
    };

    if (editHasSecondary) {
      const sw = parseOptionalFiniteNumber(editSecondaryWindowSeconds);
      const sl = parseOptionalFiniteNumber(editSecondaryQuotaLimit);
      if (sw === null || !Number.isInteger(sw) || sw < 1 || sw > 31_622_400) {
        editError = 'Secondary window seconds must be a positive integer.';
        return;
      }
      if (sl === null || !Number.isFinite(sl) || sl <= 0) {
        editError = 'Secondary quota limit must be greater than 0.';
        return;
      }
      let so: number | null = null;
      const editSecOverrideNum = parseOptionalFiniteNumber(editSecondaryOverrideUsed);
      if (editSecOverrideNum !== null) {
        if (!Number.isFinite(editSecOverrideNum) || editSecOverrideNum < 0) {
          editError = 'Secondary used override must be 0 or greater.';
          return;
        }
        so = editSecOverrideNum;
      }
      const cleanSecReset = normalizeFormText(editSecondaryResetAtLocal);
      const resolvedSecResetAt = resolveEditedResetAt(cleanSecReset, editInitialSecondaryResetAtLocal);
      if (cleanSecReset !== '' && resolvedSecResetAt === null) {
        editError = 'Secondary reset timestamp is invalid.';
        return;
      }
      patch = {
        ...patch,
        secondaryWindowLabel: normalizeFormText(editSecondaryLabel) || 'Secondary',
        secondaryWindowSeconds: sw,
        secondaryQuotaLimit: sl,
        secondaryOverrideUsed: so,
        ...(resolvedSecResetAt !== undefined ? { secondaryResetAt: resolvedSecResetAt } : {}),
      };
    } else {
      patch = {
        ...patch,
        secondaryWindowLabel: null,
        secondaryWindowSeconds: null,
        secondaryQuotaLimit: null,
        secondaryOverrideUsed: null,
        secondaryResetAt: null,
      };
    }

    savingEdit = true;
    try {
      const res = await forgeApi.patchSubscription(editingId, patch);
      editingId = null;
      listSuccess = `Updated "${res.subscription.planName}".`;
      await reloadSubscriptions();
    } catch (err) {
      editError = isForgeApiError(err) ? err.message : 'Unable to save subscription changes.';
    } finally {
      savingEdit = false;
    }
  };

  const toggleEnabled = async (sub: SubscriptionView) => {
    if (busyId) return;
    busyId = sub.id;
    listError = '';
    listSuccess = '';
    try {
      await forgeApi.patchSubscription(sub.id, { enabled: !sub.enabled });
      listSuccess = `${sub.planName} ${sub.enabled ? 'disabled' : 'enabled'}.`;
      await reloadSubscriptions();
    } catch (err) {
      listError = isForgeApiError(err) ? err.message : 'Unable to update subscription status.';
    } finally {
      busyId = null;
    }
  };

  const handleDelete = async (sub: SubscriptionView) => {
    if (busyId) return;
    busyId = sub.id;
    listError = '';
    listSuccess = '';
    try {
      await forgeApi.deleteSubscription(sub.id);
      confirmDeleteId = null;
      if (editingId === sub.id) editingId = null;
      listSuccess = `Deleted "${sub.planName}".`;
      await reloadSubscriptions();
    } catch (err) {
      listError = isForgeApiError(err) ? err.message : 'Unable to delete subscription.';
    } finally {
      busyId = null;
    }
  };

  $effect(() => {
    if (typeof document === 'undefined' || subscriptionsData.subscriptions.length === 0) return;
    const tick = setInterval(() => {
      if (!document.hidden) nowMs = Date.now();
    }, 1000);
    return () => clearInterval(tick);
  });
</script>

<svelte:head>
  <title>Subscriptions · Settings · Forge</title>
</svelte:head>

<div class="forge-settings-stack">
  <section class="forge-settings-card">
    <div class="forge-settings-card-head">
      <div>
        <h1 class="forge-settings-card-title" style="font-size: 20px;">Subscription Quotas</h1>
        <p class="forge-settings-card-desc">
          Configure AI and coding-harness subscription plans to track rolling window quotas, % remaining, reset
          countdowns, and API-equivalent value on Machines and Tokens.
        </p>
      </div>
    </div>

    {#if loadError}
      <p class="forge-alert error" role="alert">{loadError}</p>
    {/if}

    {#if !canOperate}
      <p class="forge-alert">
        Your <span class="forge-mono">{data.user?.role ?? 'viewer'}</span> role has read-only access. Ask an admin or operator
        to add, edit, or remove subscription plans.
      </p>
    {:else}
      <div style="display: flex; flex-direction: column; gap: 8px;">
        <div class="forge-kv-label">Quick Provider Presets (populates form below — review before adding)</div>
        <div class="forge-inline-actions">
          {#each SUBSCRIPTION_PRESETS as preset (preset.key)}
            <button type="button" class="forge-btn compact" onclick={() => applyPreset(preset)}>
              {preset.label}
            </button>
          {/each}
        </div>
      </div>

      {#if createError}
        <p class="forge-alert error" role="alert">{createError}</p>
      {/if}
      {#if createSuccess}
        <p class="forge-alert success" role="status">{createSuccess}</p>
      {/if}

      <form class="forge-form-grid" novalidate onsubmit={handleCreate}>
        <div class="forge-form-field">
          <label for="sub-provider">Provider</label>
          <input
            id="sub-provider"
            class="forge-input forge-mono"
            type="text"
            placeholder="anthropic, openai, cursor, google…"
            bind:value={provider}
            required
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-plan">Plan Name</label>
          <input
            id="sub-plan"
            class="forge-input"
            type="text"
            placeholder="e.g. Claude Max"
            bind:value={planName}
            required
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-harness">Harness</label>
          <select id="sub-harness" class="forge-select" bind:value={harness}>
            {#each FORGE_HARNESSES as h (h)}
              <option value={h}>{h}</option>
            {/each}
          </select>
        </div>

        <div class="forge-form-field">
          <label for="sub-account">Account Label (optional)</label>
          <input
            id="sub-account"
            class="forge-input"
            type="text"
            placeholder="Personal, Work, Team…"
            bind:value={accountLabel}
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-cycle">Billing / Rolling Cycle</label>
          <select id="sub-cycle" class="forge-select" bind:value={billingCycle}>
            {#each SUBSCRIPTION_BILLING_CYCLES as c (c)}
              <option value={c}>{CYCLE_LABELS[c]}</option>
            {/each}
          </select>
        </div>

        {#if billingCycle === 'custom'}
          <div class="forge-form-field">
            <label for="sub-custom-window">Custom Window (seconds)</label>
            <input
              id="sub-custom-window"
              class="forge-input forge-mono"
              type="number"
              min="1"
              max="31622400"
              step="1"
              bind:value={customWindowSeconds}
              required
            />
          </div>
        {/if}

        <div class="forge-form-field">
          <label for="sub-unit">Quota Unit</label>
          <select id="sub-unit" class="forge-select" bind:value={quotaUnit}>
            {#each SUBSCRIPTION_QUOTA_UNITS as u (u)}
              <option value={u}>{u}</option>
            {/each}
          </select>
        </div>

        <div class="forge-form-field">
          <label for="sub-limit">Primary Quota Limit</label>
          <input
            id="sub-limit"
            class="forge-input forge-mono"
            type="number"
            min="0.01"
            step="any"
            bind:value={quotaLimit}
            required
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-price">Monthly Price (USD)</label>
          <input
            id="sub-price"
            class="forge-input forge-mono"
            type="number"
            min="0"
            step="any"
            bind:value={monthlyPriceUsd}
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-override">Current Used Override (optional)</label>
          <input
            id="sub-override"
            class="forge-input forge-mono"
            type="number"
            min="0"
            step="any"
            placeholder="Leave blank to auto-sum token events"
            bind:value={overrideUsed}
          />
        </div>

        <div class="forge-form-field">
          <label for="sub-reset">Next Reset At (optional)</label>
          <input id="sub-reset" class="forge-input forge-mono" type="datetime-local" bind:value={resetAtLocal} />
        </div>

        <div class="forge-form-field full">
          <label class="forge-inline-actions" style="cursor: pointer; font-weight: 500;">
            <input type="checkbox" bind:checked={hasSecondary} />
            <span>Enable secondary window (e.g. Weekly cap alongside 5h rolling window)</span>
          </label>
        </div>

        {#if hasSecondary}
          <div class="forge-form-field">
            <label for="sub-sec-label">Secondary Window Label</label>
            <input
              id="sub-sec-label"
              class="forge-input"
              type="text"
              placeholder="Weekly"
              bind:value={secondaryLabel}
            />
          </div>

          <div class="forge-form-field">
            <label for="sub-sec-seconds">Secondary Window (seconds)</label>
            <input
              id="sub-sec-seconds"
              class="forge-input forge-mono"
              type="number"
              min="1"
              max="31622400"
              step="1"
              bind:value={secondaryWindowSeconds}
              required
            />
          </div>

          <div class="forge-form-field">
            <label for="sub-sec-limit">Secondary Quota Limit</label>
            <input
              id="sub-sec-limit"
              class="forge-input forge-mono"
              type="number"
              min="0.01"
              step="any"
              bind:value={secondaryQuotaLimit}
              required
            />
          </div>

          <div class="forge-form-field">
            <label for="sub-sec-override">Secondary Used Override (optional)</label>
            <input
              id="sub-sec-override"
              class="forge-input forge-mono"
              type="number"
              min="0"
              step="any"
              placeholder="Auto-sum if blank"
              bind:value={secondaryOverrideUsed}
            />
          </div>

          <div class="forge-form-field full">
            <label for="sub-sec-reset">Secondary Reset At (optional)</label>
            <input
              id="sub-sec-reset"
              class="forge-input forge-mono"
              type="datetime-local"
              bind:value={secondaryResetAtLocal}
            />
          </div>
        {/if}

        <div class="forge-form-field full">
          <button type="submit" class="forge-btn primary" disabled={creating}>
            {creating ? 'Adding…' : 'Add Subscription'}
          </button>
        </div>
      </form>
    {/if}
  </section>

  <section class="forge-settings-card">
    <div class="forge-settings-card-head">
      <div>
        <h2 class="forge-settings-card-title">Configured Plans ({subscriptionsData.subscriptions.length})</h2>
        <p class="forge-settings-card-desc">
          {subscriptionsData.summary.totalActive} enabled · {formatUsd(
            subscriptionsData.summary.totalMonthlyCostUsd,
          )}/mo total · API equivalent {formatUsd(subscriptionsData.summary.totalApiEquivalentUsd)}
        </p>
      </div>
    </div>

    {#if listError}
      <p class="forge-alert error" role="alert">{listError}</p>
    {/if}
    {#if listSuccess}
      <p class="forge-alert success" role="status">{listSuccess}</p>
    {/if}

    {#if subscriptionsData.subscriptions.length === 0}
      <div class="forge-empty-panel" style="border-style: dashed;">
        <div class="forge-list-title" style="margin-bottom: 4px;">No subscription plans configured yet</div>
        <p class="forge-muted">
          Choose a provider preset above or fill in the form to start tracking your current subscription usage.
        </p>
      </div>
    {:else}
      <div class="forge-list">
        {#each subscriptionsData.subscriptions as sub (sub.id)}
          {@const accentColor = providerSeriesColor(sub.provider, sub.harness)}
          <div class="forge-sub-card" style={`--sub-color: ${accentColor}`}>
            <div class="forge-panel-head">
              <div class="forge-sub-title-block">
                <div class="forge-inline-actions">
                  <span class="forge-sub-plan">{sub.planName}</span>
                  <StatusBadge status={worstSubscriptionStatus(sub)} dot />
                  {#if !sub.enabled}
                    <StatusBadge status="neutral" label="disabled" />
                  {/if}
                  {#if sub.valueRatio !== null}
                    <span class="forge-pill accent">{sub.valueRatio.toFixed(1)}x value</span>
                  {/if}
                </div>
                <div class="forge-sub-provider">
                  {sub.provider} · {sub.harness}{#if sub.accountLabel}{' · '}{sub.accountLabel}{/if} · {CYCLE_LABELS[
                    sub.billingCycle
                  ]} · {formatUsd(sub.monthlyPriceUsd)}/mo
                </div>
              </div>

              {#if canOperate}
                <div class="forge-inline-actions">
                  <button
                    type="button"
                    class="forge-btn compact"
                    disabled={busyId === sub.id}
                    onclick={() => startEdit(sub)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    class="forge-btn compact"
                    disabled={busyId === sub.id}
                    onclick={() => void toggleEnabled(sub)}
                  >
                    {sub.enabled ? 'Disable' : 'Enable'}
                  </button>
                  {#if confirmDeleteId === sub.id}
                    <button
                      type="button"
                      class="forge-btn compact danger"
                      disabled={busyId === sub.id}
                      onclick={() => void handleDelete(sub)}
                    >
                      Confirm delete
                    </button>
                    <button
                      type="button"
                      class="forge-btn compact"
                      onclick={() => {
                        confirmDeleteId = null;
                      }}
                    >
                      Cancel
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="forge-btn compact danger"
                      disabled={busyId === sub.id}
                      onclick={() => {
                        confirmDeleteId = sub.id;
                      }}
                    >
                      Delete
                    </button>
                  {/if}
                </div>
              {/if}
            </div>

            <div class="forge-sub-window">
              <MeterBar
                percent={sub.primaryWindow.percentUsed}
                label={sub.primaryWindow.label}
                valueText={`${formatPercent(sub.primaryWindow.percentUsed, 1)} used`}
                tone={sub.primaryWindow.status}
                size="sm"
              />
              <div class="forge-sub-window-meta">
                <span class="forge-mono">
                  {formatQuotaValue(sub.primaryWindow.used, sub.quotaUnit)} / {formatQuotaValue(
                    sub.primaryWindow.limit,
                    sub.quotaUnit,
                  )} ({formatPercent(sub.primaryWindow.percentRemaining, 0)} left)
                </span>
                <span>
                  Resets in <strong class="forge-mono">{formatResetCountdown(sub.primaryWindow.resetAt, nowMs)}</strong>
                  · {sub.primaryWindow.source === 'override' ? 'Live snapshot' : 'Token events'}
                </span>
              </div>
            </div>

            {#if sub.secondaryWindow}
              <div class="forge-sub-window">
                <MeterBar
                  percent={sub.secondaryWindow.percentUsed}
                  label={sub.secondaryWindow.label}
                  valueText={`${formatPercent(sub.secondaryWindow.percentUsed, 1)} used`}
                  tone={sub.secondaryWindow.status}
                  size="sm"
                />
                <div class="forge-sub-window-meta">
                  <span class="forge-mono">
                    {formatQuotaValue(sub.secondaryWindow.used, sub.quotaUnit)} / {formatQuotaValue(
                      sub.secondaryWindow.limit,
                      sub.quotaUnit,
                    )}
                  </span>
                  <span>
                    Resets in <strong class="forge-mono"
                      >{formatResetCountdown(sub.secondaryWindow.resetAt, nowMs)}</strong
                    >
                  </span>
                </div>
              </div>
            {/if}

            {#if editingId === sub.id && canOperate}
              <form
                class="forge-form-grid"
                style="padding-top: 12px; border-top: 1px solid var(--border);"
                novalidate
                onsubmit={saveEdit}
              >
                {#if editError}
                  <p class="forge-alert error full" role="alert">{editError}</p>
                {/if}

                <div class="forge-form-field">
                  <label for={`edit-provider-${sub.id}`}>Provider</label>
                  <input
                    id={`edit-provider-${sub.id}`}
                    class="forge-input forge-mono"
                    type="text"
                    bind:value={editProvider}
                    required
                  />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-plan-${sub.id}`}>Plan Name</label>
                  <input
                    id={`edit-plan-${sub.id}`}
                    class="forge-input"
                    type="text"
                    bind:value={editPlanName}
                    required
                  />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-harness-${sub.id}`}>Harness</label>
                  <select id={`edit-harness-${sub.id}`} class="forge-select" bind:value={editHarness}>
                    {#each FORGE_HARNESSES as h (h)}
                      <option value={h}>{h}</option>
                    {/each}
                    {#if editHarness && !(FORGE_HARNESSES as readonly string[]).includes(editHarness)}
                      <option value={editHarness}>{editHarness}</option>
                    {/if}
                  </select>
                </div>

                <div class="forge-form-field">
                  <label for={`edit-account-${sub.id}`}>Account Label</label>
                  <input id={`edit-account-${sub.id}`} class="forge-input" type="text" bind:value={editAccountLabel} />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-cycle-${sub.id}`}>Billing Cycle</label>
                  <select id={`edit-cycle-${sub.id}`} class="forge-select" bind:value={editBillingCycle}>
                    {#each SUBSCRIPTION_BILLING_CYCLES as c (c)}
                      <option value={c}>{CYCLE_LABELS[c]}</option>
                    {/each}
                  </select>
                </div>

                {#if editBillingCycle === 'custom'}
                  <div class="forge-form-field">
                    <label for={`edit-win-${sub.id}`}>Window Seconds</label>
                    <input
                      id={`edit-win-${sub.id}`}
                      class="forge-input forge-mono"
                      type="number"
                      min="1"
                      step="1"
                      bind:value={editWindowSeconds}
                    />
                  </div>
                {/if}

                <div class="forge-form-field">
                  <label for={`edit-unit-${sub.id}`}>Quota Unit</label>
                  <select id={`edit-unit-${sub.id}`} class="forge-select" bind:value={editQuotaUnit}>
                    {#each SUBSCRIPTION_QUOTA_UNITS as u (u)}
                      <option value={u}>{u}</option>
                    {/each}
                  </select>
                </div>

                <div class="forge-form-field">
                  <label for={`edit-limit-${sub.id}`}>Primary Limit</label>
                  <input
                    id={`edit-limit-${sub.id}`}
                    class="forge-input forge-mono"
                    type="number"
                    min="0.01"
                    step="any"
                    bind:value={editQuotaLimit}
                  />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-price-${sub.id}`}>Monthly Price (USD)</label>
                  <input
                    id={`edit-price-${sub.id}`}
                    class="forge-input forge-mono"
                    type="number"
                    min="0"
                    step="any"
                    bind:value={editMonthlyPriceUsd}
                  />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-override-${sub.id}`}>Used Override (blank = live events)</label>
                  <input
                    id={`edit-override-${sub.id}`}
                    class="forge-input forge-mono"
                    type="number"
                    min="0"
                    step="any"
                    bind:value={editOverrideUsed}
                  />
                </div>

                <div class="forge-form-field">
                  <label for={`edit-reset-${sub.id}`}>Next Reset At</label>
                  <input
                    id={`edit-reset-${sub.id}`}
                    class="forge-input forge-mono"
                    type="datetime-local"
                    bind:value={editResetAtLocal}
                  />
                </div>

                <div class="forge-form-field full">
                  <label class="forge-inline-actions" style="cursor: pointer;">
                    <input type="checkbox" bind:checked={editHasSecondary} />
                    <span>Include secondary window</span>
                  </label>
                </div>

                {#if editHasSecondary}
                  <div class="forge-form-field">
                    <label for={`edit-sec-label-${sub.id}`}>Secondary Label</label>
                    <input
                      id={`edit-sec-label-${sub.id}`}
                      class="forge-input"
                      type="text"
                      bind:value={editSecondaryLabel}
                    />
                  </div>
                  <div class="forge-form-field">
                    <label for={`edit-sec-win-${sub.id}`}>Secondary Window (s)</label>
                    <input
                      id={`edit-sec-win-${sub.id}`}
                      class="forge-input forge-mono"
                      type="number"
                      min="1"
                      step="1"
                      bind:value={editSecondaryWindowSeconds}
                    />
                  </div>
                  <div class="forge-form-field">
                    <label for={`edit-sec-limit-${sub.id}`}>Secondary Limit</label>
                    <input
                      id={`edit-sec-limit-${sub.id}`}
                      class="forge-input forge-mono"
                      type="number"
                      min="0.01"
                      step="any"
                      bind:value={editSecondaryQuotaLimit}
                    />
                  </div>
                  <div class="forge-form-field">
                    <label for={`edit-sec-override-${sub.id}`}>Secondary Used Override</label>
                    <input
                      id={`edit-sec-override-${sub.id}`}
                      class="forge-input forge-mono"
                      type="number"
                      min="0"
                      step="any"
                      bind:value={editSecondaryOverrideUsed}
                    />
                  </div>
                  <div class="forge-form-field full">
                    <label for={`edit-sec-reset-${sub.id}`}>Secondary Reset At</label>
                    <input
                      id={`edit-sec-reset-${sub.id}`}
                      class="forge-input forge-mono"
                      type="datetime-local"
                      bind:value={editSecondaryResetAtLocal}
                    />
                  </div>
                {/if}

                <div class="forge-form-field full">
                  <div class="forge-inline-actions">
                    <button type="submit" class="forge-btn compact primary" disabled={savingEdit}>
                      {savingEdit ? 'Saving…' : 'Save Changes'}
                    </button>
                    <button
                      type="button"
                      class="forge-btn compact"
                      onclick={() => {
                        editingId = null;
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </form>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>
</div>
