<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import type { ForgeAuthUser, ForgeUserRole } from '../../../app';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  let displayName = $derived(data.account.displayName);
  let profileSaving = $state(false);
  let profileError = $state('');
  let profileSuccess = $state('');

  let currentPassword = $state('');
  let newPassword = $state('');
  let confirmNewPassword = $state('');
  let passwordSaving = $state(false);
  let passwordError = $state('');
  let passwordSuccess = $state('');

  let sessions = $derived(data.sessions);
  let sessionBusyId = $state<string | null>(null);
  let sessionError = $state('');

  let users = $derived(data.users);
  let showAddUser = $state(false);
  let newUsername = $state('');
  let newEmail = $state('');
  let newDisplayName = $state('');
  let newUserPassword = $state('');
  let newUserRole = $state<ForgeUserRole>('operator');
  let userBusy = $state(false);
  let userActionId = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);
  let usersError = $state('');
  let usersSuccess = $state('');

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

  const saveProfile = async (event: SubmitEvent) => {
    event.preventDefault();
    if (profileSaving) return;
    profileError = '';
    profileSuccess = '';
    if (!displayName.trim()) {
      profileError = 'Display name is required.';
      return;
    }
    profileSaving = true;
    try {
      const response = await fetch('/api/auth/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName }),
      });
      if (!response.ok) {
        profileError = await readErrorMessage(response, 'Could not update profile.');
        return;
      }
      profileSuccess = 'Profile updated.';
      await invalidateAll();
    } catch {
      profileError = 'Could not update profile.';
    } finally {
      profileSaving = false;
    }
  };

  const changePassword = async (event: SubmitEvent) => {
    event.preventDefault();
    if (passwordSaving) return;
    passwordError = '';
    passwordSuccess = '';
    if (!currentPassword) {
      passwordError = 'Current password is required.';
      return;
    }
    if (newPassword.length < 8) {
      passwordError = 'New password must be at least 8 characters.';
      return;
    }
    if (newPassword !== confirmNewPassword) {
      passwordError = 'New passwords do not match.';
      return;
    }
    passwordSaving = true;
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!response.ok) {
        passwordError = await readErrorMessage(response, 'Could not update password.');
        return;
      }
      const payload = (await response.json()) as { revokedSessions?: number };
      const revoked = payload.revokedSessions ?? 0;
      currentPassword = '';
      newPassword = '';
      confirmNewPassword = '';
      passwordSuccess =
        revoked > 0
          ? `Password updated. Signed out ${revoked} other active ${revoked === 1 ? 'session' : 'sessions'}.`
          : 'Password updated.';
      await invalidateAll();
    } catch {
      passwordError = 'Could not update password.';
    } finally {
      passwordSaving = false;
    }
  };

  const revokeSession = async (sessionId: string) => {
    if (sessionBusyId) return;
    sessionError = '';
    sessionBusyId = sessionId;
    try {
      const response = await fetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      });
      if (!response.ok) {
        sessionError = await readErrorMessage(response, 'Could not revoke session.');
        return;
      }
      sessions = sessions.filter((item) => item.id !== sessionId);
      await invalidateAll();
    } catch {
      sessionError = 'Could not revoke session.';
    } finally {
      sessionBusyId = null;
    }
  };

  const createUser = async (event: SubmitEvent) => {
    event.preventDefault();
    if (userBusy) return;
    usersError = '';
    usersSuccess = '';
    if (!newUsername.trim()) {
      usersError = 'Username is required.';
      return;
    }
    if (!newEmail.trim()) {
      usersError = 'Email is required.';
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim())) {
      usersError = 'Enter a valid email address.';
      return;
    }
    if (newUserPassword.length < 8) {
      usersError = 'Password must be at least 8 characters.';
      return;
    }
    userBusy = true;
    try {
      const response = await fetch('/api/auth/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: newUsername,
          email: newEmail,
          displayName: newDisplayName || undefined,
          password: newUserPassword,
          role: newUserRole,
        }),
      });
      if (!response.ok) {
        usersError = await readErrorMessage(response, 'Could not create user.');
        return;
      }
      const payload = (await response.json()) as { user: ForgeAuthUser };
      users = [...users, payload.user];
      newUsername = '';
      newEmail = '';
      newDisplayName = '';
      newUserPassword = '';
      newUserRole = 'operator';
      showAddUser = false;
      usersSuccess = `Created user @${payload.user.username}.`;
      await invalidateAll();
    } catch {
      usersError = 'Could not create user.';
    } finally {
      userBusy = false;
    }
  };

  const updateUser = async (
    userId: string,
    patch: { role?: ForgeUserRole; disabled?: boolean },
    rollback?: () => void,
  ) => {
    if (userActionId) return;
    usersError = '';
    usersSuccess = '';
    userActionId = userId;
    try {
      const response = await fetch(`/api/auth/users/${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        rollback?.();
        usersError = await readErrorMessage(response, 'Could not update user.');
        await invalidateAll();
        return;
      }
      const payload = (await response.json()) as { user: ForgeAuthUser };
      users = users.map((item) => (item.id === userId ? payload.user : item));
      usersSuccess = `Updated @${payload.user.username}.`;
      await invalidateAll();
    } catch {
      rollback?.();
      usersError = 'Could not update user.';
    } finally {
      userActionId = null;
    }
  };

  const deleteUser = async (userId: string) => {
    if (userActionId) return;
    usersError = '';
    usersSuccess = '';
    userActionId = userId;
    try {
      const response = await fetch(`/api/auth/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      });
      if (!response.ok) {
        usersError = await readErrorMessage(response, 'Could not delete user.');
        confirmDeleteId = null;
        return;
      }
      users = users.filter((item) => item.id !== userId);
      confirmDeleteId = null;
      usersSuccess = 'User deleted.';
      await invalidateAll();
    } catch {
      usersError = 'Could not delete user.';
    } finally {
      userActionId = null;
    }
  };
</script>

<div class="forge-settings-stack">
  <div>
    <h1 class="settings-title">Account</h1>
  </div>

  <section class="forge-settings-card" aria-labelledby="profile-heading">
    <div class="forge-settings-card-head">
      <div>
        <h2 id="profile-heading" class="forge-settings-card-title">Profile</h2>
        <p class="forge-settings-card-desc">Your Forge account identity and role permissions.</p>
      </div>
      <span class="forge-pill accent">{data.account.role}</span>
    </div>

    <div class="forge-kv-grid">
      <div class="forge-kv-item">
        <span class="forge-kv-label">Username</span>
        <span class="forge-kv-value forge-mono">@{data.account.username}</span>
      </div>
      <div class="forge-kv-item">
        <span class="forge-kv-label">Email</span>
        <span class="forge-kv-value">{data.account.email}</span>
      </div>
      <div class="forge-kv-item">
        <span class="forge-kv-label">Created</span>
        <span class="forge-kv-value">{formatDate(data.account.createdAt)}</span>
      </div>
    </div>

    <form class="forge-form-grid" novalidate onsubmit={saveProfile}>
      <div class="forge-form-field full">
        <label for="profile-display-name">Display name</label>
        <input
          id="profile-display-name"
          name="displayName"
          type="text"
          maxlength="100"
          bind:value={displayName}
          required
        />
      </div>

      {#if profileError}
        <p class="forge-alert error full" role="alert">{profileError}</p>
      {/if}
      {#if profileSuccess}
        <p class="forge-alert success full" role="status">{profileSuccess}</p>
      {/if}

      <div class="forge-inline-actions full">
        <button class="forge-btn primary" type="submit" disabled={profileSaving}>
          {profileSaving ? 'Saving…' : 'Save profile'}
        </button>
      </div>
    </form>
  </section>

  <section class="forge-settings-card" aria-labelledby="password-heading">
    <div>
      <h2 id="password-heading" class="forge-settings-card-title">Change password</h2>
      <p class="forge-settings-card-desc">Updating your password signs out all other active sessions automatically.</p>
    </div>

    <form class="forge-form-grid" novalidate onsubmit={changePassword}>
      <div class="forge-form-field full">
        <label for="current-password">Current password</label>
        <input
          id="current-password"
          name="currentPassword"
          type="password"
          autocomplete="current-password"
          required
          maxlength="1024"
          bind:value={currentPassword}
        />
      </div>

      <div class="forge-form-field">
        <label for="new-password">New password</label>
        <input
          id="new-password"
          name="newPassword"
          type="password"
          autocomplete="new-password"
          required
          minlength="8"
          maxlength="1024"
          bind:value={newPassword}
        />
      </div>

      <div class="forge-form-field">
        <label for="confirm-new-password">Confirm new password</label>
        <input
          id="confirm-new-password"
          name="confirmNewPassword"
          type="password"
          autocomplete="new-password"
          required
          minlength="8"
          maxlength="1024"
          bind:value={confirmNewPassword}
        />
      </div>

      {#if passwordError}
        <p class="forge-alert error full" role="alert">{passwordError}</p>
      {/if}
      {#if passwordSuccess}
        <p class="forge-alert success full" role="status">{passwordSuccess}</p>
      {/if}

      <div class="forge-inline-actions full">
        <button class="forge-btn primary" type="submit" disabled={passwordSaving}>
          {passwordSaving ? 'Updating…' : 'Update password'}
        </button>
      </div>
    </form>
  </section>

  <section class="forge-settings-card" aria-labelledby="sessions-heading">
    <div>
      <h2 id="sessions-heading" class="forge-settings-card-title">Active sessions</h2>
      <p class="forge-settings-card-desc">Browser sessions currently signed in to your account.</p>
    </div>

    {#if sessionError}
      <p class="forge-alert error" role="alert">{sessionError}</p>
    {/if}

    {#if sessions.length === 0}
      <p class="settings-empty">No active sessions found.</p>
    {:else}
      <div class="forge-list">
        {#each sessions as item (item.id)}
          {@const isCurrent = item.id === data.currentSessionId}
          <div class="forge-list-item">
            <div class="forge-list-main">
              <div class="forge-list-title-row">
                <span class="forge-list-title forge-mono">{item.ipAddress || 'Unknown IP'}</span>
                {#if isCurrent}
                  <span class="forge-pill active">Current</span>
                {/if}
              </div>
              <span class="forge-muted">{item.userAgent || 'Browser session'}</span>
              <span class="forge-muted">
                Last seen {formatDate(item.lastSeenAt)} · Expires {formatDate(item.expiresAt)}
              </span>
            </div>

            <div class="forge-inline-actions">
              {#if isCurrent}
                <form method="POST" action="/logout">
                  <button class="forge-btn compact" type="submit">Sign out</button>
                </form>
              {:else}
                <button
                  class="forge-btn compact danger"
                  type="button"
                  disabled={sessionBusyId === item.id}
                  onclick={() => revokeSession(item.id)}
                >
                  {sessionBusyId === item.id ? 'Revoking…' : 'Revoke'}
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  {#if data.account.role === 'admin'}
    <section class="forge-settings-card" aria-labelledby="users-heading">
      <div class="forge-settings-card-head">
        <div>
          <h2 id="users-heading" class="forge-settings-card-title">Users &amp; roles</h2>
          <p class="forge-settings-card-desc">
            Manage dashboard accounts and permissions. At least one active admin is always protected.
          </p>
        </div>
        <button
          class="forge-btn primary compact"
          type="button"
          onclick={() => {
            showAddUser = !showAddUser;
            usersError = '';
            usersSuccess = '';
          }}
        >
          {showAddUser ? 'Close form' : 'Add user'}
        </button>
      </div>

      {#if showAddUser}
        <form class="forge-form-grid" novalidate onsubmit={createUser}>
          <div class="forge-form-field">
            <label for="new-user-username">Username</label>
            <input
              id="new-user-username"
              type="text"
              required
              minlength="3"
              maxlength="64"
              bind:value={newUsername}
              placeholder="operator1"
            />
          </div>
          <div class="forge-form-field">
            <label for="new-user-email">Email</label>
            <input
              id="new-user-email"
              type="email"
              required
              maxlength="254"
              bind:value={newEmail}
              placeholder="operator@example.com"
            />
          </div>
          <div class="forge-form-field">
            <label for="new-user-display-name">Display name (optional)</label>
            <input
              id="new-user-display-name"
              type="text"
              maxlength="100"
              bind:value={newDisplayName}
              placeholder="Fleet Operator"
            />
          </div>
          <div class="forge-form-field">
            <label for="new-user-role">Role</label>
            <select id="new-user-role" bind:value={newUserRole}>
              <option value="admin">admin</option>
              <option value="operator">operator</option>
              <option value="viewer">viewer</option>
            </select>
          </div>
          <div class="forge-form-field full">
            <label for="new-user-password">Password</label>
            <input
              id="new-user-password"
              type="password"
              autocomplete="new-password"
              required
              minlength="8"
              maxlength="1024"
              bind:value={newUserPassword}
            />
          </div>
          <div class="forge-inline-actions full">
            <button class="forge-btn primary" type="submit" disabled={userBusy}>
              {userBusy ? 'Creating…' : 'Create user'}
            </button>
          </div>
        </form>
      {/if}

      {#if usersError}
        <p class="forge-alert error" role="alert">{usersError}</p>
      {/if}
      {#if usersSuccess}
        <p class="forge-alert success" role="status">{usersSuccess}</p>
      {/if}

      <div class="forge-list">
        {#each users as item (item.id)}
          {@const isDisabled = item.disabledAt !== null}
          <div class="forge-list-item">
            <div class="forge-list-main">
              <div class="forge-list-title-row">
                <span class="forge-list-title">{item.displayName}</span>
                <span class="forge-muted forge-mono">@{item.username}</span>
                {#if item.id === data.account.id}
                  <span class="forge-pill accent">You</span>
                {/if}
                <span class="forge-pill {isDisabled ? 'danger' : 'active'}">
                  {isDisabled ? 'Disabled' : 'Active'}
                </span>
              </div>
              <span class="forge-muted">{item.email} · Created {formatDate(item.createdAt)}</span>
            </div>

            <div class="forge-inline-actions">
              <select
                class="forge-role-select"
                aria-label="Role for {item.username}"
                value={item.role}
                disabled={userActionId === item.id}
                onchange={(event) => {
                  const selectEl = event.currentTarget;
                  const previousRole = item.role;
                  const nextRole = selectEl.value as ForgeUserRole;
                  void updateUser(item.id, { role: nextRole }, () => {
                    selectEl.value = previousRole;
                  });
                }}
              >
                <option value="admin">admin</option>
                <option value="operator">operator</option>
                <option value="viewer">viewer</option>
              </select>

              <button
                class="forge-btn compact"
                type="button"
                disabled={userActionId === item.id}
                onclick={() => updateUser(item.id, { disabled: !isDisabled })}
              >
                {isDisabled ? 'Enable' : 'Disable'}
              </button>

              {#if confirmDeleteId === item.id}
                <button
                  class="forge-btn compact danger"
                  type="button"
                  disabled={userActionId === item.id}
                  onclick={() => deleteUser(item.id)}
                >
                  Confirm delete
                </button>
                <button class="forge-btn compact" type="button" onclick={() => (confirmDeleteId = null)}>
                  Cancel
                </button>
              {:else}
                <button
                  class="forge-btn compact danger"
                  type="button"
                  disabled={userActionId === item.id}
                  onclick={() => (confirmDeleteId = item.id)}
                >
                  Delete
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}
</div>
