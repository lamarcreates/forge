<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import type { ForgeApiKeyPrincipal } from '../../../app';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const SCOPE_DESCRIPTIONS: Record<string, string> = {
    'telemetry:write': 'Post machine heartbeats and live hardware metrics.',
    'workloads:write': 'Report and update active agent workloads.',
    'jobs:worker': 'Claim, heartbeat, complete, and fail queued Forge jobs.',
    'jobs:submit': 'Submit new jobs to the distributed Forge queue.',
    'storage:write': 'Report mounted filesystem and disk usage snapshots.',
    'tokens:sync': 'Push token usage and subscription quota snapshots.',
    admin: 'Full administrative access across all Forge APIs.',
  };

  interface RevealedKey {
    readonly id: string;
    readonly name: string;
    readonly keyPrefix: string;
    readonly secretKey: string;
    readonly scopes: readonly string[];
  }

  let keys = $derived(data.keys);
  let name = $state('');
  let machineId = $state('');
  let expiryChoice = $state<'never' | '30d' | '90d' | '365d'>('never');
  let selectedScopes = $state<string[]>(['telemetry:write', 'workloads:write', 'storage:write']);
  let creating = $state(false);
  let createError = $state('');
  let revealedKey = $state<RevealedKey | null>(null);
  let copied = $state(false);
  let confirmRevokeId = $state<string | null>(null);
  let revokingId = $state<string | null>(null);
  let listError = $state('');

  const canCreate = $derived(data.account.role === 'admin' || data.account.role === 'operator');
  const availableScopes = $derived(
    data.allScopes.filter((scope) => scope !== 'admin' || data.account.role === 'admin'),
  );

  const toggleScope = (scope: string) => {
    if (selectedScopes.includes(scope)) {
      selectedScopes = selectedScopes.filter((item) => item !== scope);
    } else {
      selectedScopes = [...selectedScopes, scope];
    }
  };

  const applyPreset = (scopes: readonly string[]) => {
    selectedScopes = [...scopes];
  };

  const computeExpiresAt = (): string | null => {
    if (expiryChoice === 'never') return null;
    const days = expiryChoice === '30d' ? 30 : expiryChoice === '90d' ? 90 : 365;
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  };

  const keyStatus = (key: ForgeApiKeyPrincipal): { label: string; tone: string } => {
    if (key.revokedAt) return { label: 'Revoked', tone: 'danger' };
    if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return { label: 'Expired', tone: 'warning' };
    return { label: 'Active', tone: 'active' };
  };

  const formatDate = (iso: string | null): string => {
    if (!iso) return 'Never';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    return new Date(ms).toLocaleString();
  };

  const readErrorMessage = async (response: Response, fallback: string): Promise<string> => {
    try {
      const payload = (await response.json()) as { error?: { message?: string } };
      if (typeof payload.error?.message === 'string' && payload.error.message) return payload.error.message;
    } catch {
      // Ignore non-JSON error responses.
    }
    return fallback;
  };

  const createKey = async (event: SubmitEvent) => {
    event.preventDefault();
    if (creating) return;
    createError = '';
    if (!name.trim()) {
      createError = 'Enter a name for this API key.';
      return;
    }
    if (selectedScopes.length === 0) {
      createError = 'Select at least one scope.';
      return;
    }
    creating = true;
    try {
      const response = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          scopes: selectedScopes,
          machineId: machineId.trim() || null,
          expiresAt: computeExpiresAt(),
        }),
      });
      if (!response.ok) {
        createError = await readErrorMessage(response, 'Could not create API key.');
        return;
      }
      const created = (await response.json()) as RevealedKey & {
        machineId: string | null;
        createdAt: string;
        expiresAt: string | null;
      };
      revealedKey = {
        id: created.id,
        name: created.name,
        keyPrefix: created.keyPrefix,
        secretKey: created.secretKey,
        scopes: created.scopes,
      };
      copied = false;
      name = '';
      machineId = '';
      expiryChoice = 'never';
      await invalidateAll();
    } catch {
      createError = 'Could not create API key.';
    } finally {
      creating = false;
    }
  };

  const copySecret = async () => {
    if (!revealedKey) return;
    try {
      await navigator.clipboard.writeText(revealedKey.secretKey);
      copied = true;
    } catch {
      copied = false;
    }
  };

  const revokeKey = async (id: string) => {
    if (revokingId) return;
    listError = '';
    revokingId = id;
    try {
      const response = await fetch(`/api/keys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      });
      if (!response.ok) {
        listError = await readErrorMessage(response, 'Could not revoke API key.');
        return;
      }
      confirmRevokeId = null;
      const nowIso = new Date().toISOString();
      keys = keys.map((item) => (item.id === id ? { ...item, revokedAt: nowIso } : item));
      await invalidateAll();
    } catch {
      listError = 'Could not revoke API key.';
    } finally {
      revokingId = null;
    }
  };
</script>

<div class="forge-settings-stack">
  <div>
    <h1 class="settings-title">API Keys</h1>
  </div>

  {#if revealedKey}
    <section class="forge-secret-banner" aria-label="New API key">
      <div class="forge-settings-card-head">
        <div>
          <h2 class="forge-settings-card-title">API key created: {revealedKey.name}</h2>
          <p class="forge-settings-card-desc">
            Copy your API key now. You will not be able to view it again after dismissing this banner.
          </p>
        </div>
      </div>

      <code class="forge-secret-code">{revealedKey.secretKey}</code>

      <div class="forge-inline-actions">
        <button class="forge-btn primary compact" type="button" onclick={copySecret}>
          {copied ? 'Copied' : 'Copy key'}
        </button>
        <button
          class="forge-btn compact"
          type="button"
          onclick={() => {
            revealedKey = null;
            copied = false;
          }}
        >
          Dismiss
        </button>
      </div>
    </section>
  {/if}

  <section class="forge-settings-card" aria-labelledby="create-key-heading">
    <div class="forge-settings-card-head">
      <div>
        <h2 id="create-key-heading" class="forge-settings-card-title">Create scoped API key</h2>
        <p class="forge-settings-card-desc">
          Issue Bearer credentials for Forge telemetry agents, distributed workers, and CLI automation.
        </p>
      </div>
    </div>

    {#if !canCreate}
      <p class="forge-alert">
        Your <span class="forge-mono">viewer</span> role has read-only access. Ask an admin or operator to issue API keys.
      </p>
    {:else}
      <form class="forge-form-grid" novalidate onsubmit={createKey}>
        <div class="forge-form-field">
          <label for="api-key-name">Key name</label>
          <input
            id="api-key-name"
            name="name"
            type="text"
            required
            maxlength="100"
            bind:value={name}
            placeholder="mac-studio-agent"
          />
        </div>

        <div class="forge-form-field">
          <label for="api-key-machine">Machine ID (optional)</label>
          <input
            id="api-key-machine"
            name="machineId"
            type="text"
            maxlength="128"
            bind:value={machineId}
            placeholder="mac-studio"
          />
        </div>

        <div class="forge-form-field full">
          <label for="api-key-expiry">Expiration</label>
          <select id="api-key-expiry" name="expiry" bind:value={expiryChoice}>
            <option value="never">Never expires</option>
            <option value="30d">30 days</option>
            <option value="90d">90 days</option>
            <option value="365d">1 year</option>
          </select>
        </div>

        <fieldset class="forge-form-fieldset full">
          <legend>Scopes</legend>
          <div class="forge-inline-actions">
            <button
              class="forge-btn compact"
              type="button"
              onclick={() => applyPreset(['telemetry:write', 'workloads:write', 'storage:write'])}
            >
              Preset: Agent
            </button>
            <button
              class="forge-btn compact"
              type="button"
              onclick={() => applyPreset(['jobs:worker', 'workloads:write'])}
            >
              Preset: Worker
            </button>
            <button class="forge-btn compact" type="button" onclick={() => applyPreset(['tokens:sync'])}>
              Preset: Token sync
            </button>
          </div>

          <div class="forge-scope-grid">
            {#each availableScopes as scope (scope)}
              <label class="forge-scope-option">
                <input
                  type="checkbox"
                  name="scopes"
                  value={scope}
                  checked={selectedScopes.includes(scope)}
                  onchange={() => toggleScope(scope)}
                />
                <span class="forge-scope-option-body">
                  <span class="forge-scope-option-name">{scope}</span>
                  <span class="forge-scope-option-desc">{SCOPE_DESCRIPTIONS[scope] ?? ''}</span>
                </span>
              </label>
            {/each}
          </div>
        </fieldset>

        {#if createError}
          <p class="forge-alert error full" role="alert">{createError}</p>
        {/if}

        <div class="forge-inline-actions full">
          <button class="forge-btn primary" type="submit" disabled={creating}>
            {creating ? 'Creating…' : 'Create API key'}
          </button>
        </div>
      </form>
    {/if}
  </section>

  <section class="forge-settings-card" aria-labelledby="keys-list-heading">
    <div>
      <h2 id="keys-list-heading" class="forge-settings-card-title">Issued keys</h2>
      <p class="forge-settings-card-desc">
        Only key prefixes are stored for display. Revocation takes effect immediately.
      </p>
    </div>

    {#if listError}
      <p class="forge-alert error" role="alert">{listError}</p>
    {/if}

    {#if keys.length === 0}
      <p class="settings-empty">No API keys have been created yet.</p>
    {:else}
      <div class="forge-list">
        {#each keys as item (item.id)}
          {@const status = keyStatus(item)}
          <div class="forge-list-item">
            <div class="forge-list-main">
              <div class="forge-list-title-row">
                <span class="forge-list-title">{item.name}</span>
                <code class="forge-mono forge-muted">{item.keyPrefix}…</code>
                <span class="forge-pill {status.tone}">{status.label}</span>
              </div>

              <div class="forge-chips">
                {#each item.scopes as scope (scope)}
                  <span class="forge-chip">{scope}</span>
                {/each}
              </div>

              <span class="forge-muted">
                {#if item.machineId}
                  Machine <span class="forge-mono">{item.machineId}</span> ·
                {/if}
                Created {formatDate(item.createdAt)} · Last used {formatDate(item.lastUsedAt)}
                {#if item.expiresAt}
                  · Expires {formatDate(item.expiresAt)}
                {/if}
              </span>
            </div>

            {#if canCreate && !item.revokedAt}
              <div class="forge-inline-actions">
                {#if confirmRevokeId === item.id}
                  <button
                    class="forge-btn compact danger"
                    type="button"
                    disabled={revokingId === item.id}
                    onclick={() => revokeKey(item.id)}
                  >
                    {revokingId === item.id ? 'Revoking…' : 'Confirm revoke'}
                  </button>
                  <button class="forge-btn compact" type="button" onclick={() => (confirmRevokeId = null)}>
                    Cancel
                  </button>
                {:else}
                  <button class="forge-btn compact danger" type="button" onclick={() => (confirmRevokeId = item.id)}>
                    Revoke
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>
</div>
