<script lang="ts">
  import { enhance } from '$app/forms';
  import AuthCard from '#lib/ui/login/AuthCard.svelte';
  import type { PageProps } from './$types';

  let { form }: PageProps = $props();
  let submitting = $state(false);
  let clientError = $state('');
  let username = $derived(form?.username ?? '');
  let email = $derived(form?.email ?? '');
  let displayName = $derived(form?.displayName ?? '');

  const errorMessage = $derived(clientError || form?.message || '');
</script>

<svelte:head>
  <title>Initial setup · Forge</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<AuthCard
  eyebrow="First-run bootstrap"
  title="Create admin account"
  subtitle="Set up the first administrator for this Forge instance. Setup locks permanently once an account exists."
>
  <form
    method="POST"
    class="forge-auth-form"
    novalidate
    use:enhance={({ formData, cancel }) => {
      const username = String(formData.get('username') ?? '').trim();
      const email = String(formData.get('email') ?? '').trim();
      const pw = String(formData.get('password') ?? '');
      const confirm = String(formData.get('confirmPassword') ?? '');
      if (!username) {
        clientError = 'Username is required.';
        cancel();
        return;
      }
      if (!email) {
        clientError = 'Email is required.';
        cancel();
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        clientError = 'Enter a valid email address.';
        cancel();
        return;
      }
      if (pw.length < 8) {
        clientError = 'Password must be at least 8 characters.';
        cancel();
        return;
      }
      if (pw !== confirm) {
        clientError = 'Passwords do not match.';
        cancel();
        return;
      }
      clientError = '';
      submitting = true;
      return async ({ result, update }) => {
        submitting = false;
        if (result.type === 'error') {
          clientError = 'Network error. Please try again.';
          return;
        }
        await update();
      };
    }}
  >
    <div class="forge-auth-field">
      <label for="setup-username">Username</label>
      <input
        id="setup-username"
        name="username"
        type="text"
        autocomplete="username"
        required
        minlength="3"
        maxlength="64"
        bind:value={username}
        placeholder="admin"
      />
      <span class="forge-auth-hint">3–64 characters: letters, numbers, dots, underscores, hyphens.</span>
    </div>

    <div class="forge-auth-field">
      <label for="setup-email">Email</label>
      <input
        id="setup-email"
        name="email"
        type="email"
        autocomplete="email"
        required
        maxlength="254"
        bind:value={email}
        placeholder="admin@example.com"
      />
    </div>

    <div class="forge-auth-field">
      <label for="setup-display-name">Display name (optional)</label>
      <input
        id="setup-display-name"
        name="displayName"
        type="text"
        autocomplete="name"
        maxlength="100"
        bind:value={displayName}
        placeholder="Fleet Admin"
      />
    </div>

    <div class="forge-auth-field">
      <label for="setup-password">Password</label>
      <input
        id="setup-password"
        name="password"
        type="password"
        autocomplete="new-password"
        required
        minlength="8"
        maxlength="1024"
      />
      <span class="forge-auth-hint">Minimum 8 characters.</span>
    </div>

    <div class="forge-auth-field">
      <label for="setup-confirm-password">Confirm password</label>
      <input
        id="setup-confirm-password"
        name="confirmPassword"
        type="password"
        autocomplete="new-password"
        required
        minlength="8"
        maxlength="1024"
      />
    </div>

    {#if errorMessage}
      <p class="forge-auth-error" role="alert">{errorMessage}</p>
    {/if}

    <button class="forge-auth-submit" type="submit" disabled={submitting}>
      {submitting ? 'Creating account…' : 'Create admin account'}
    </button>
  </form>
</AuthCard>
