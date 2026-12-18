<script lang="ts">
  import { enhance } from '$app/forms';
  import AuthCard from '#lib/ui/login/AuthCard.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let submitting = $state(false);
  let clientError = $state('');

  const errorMessage = $derived(clientError || form?.message || '');
</script>

<svelte:head>
  <title>Sign in · Forge</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<AuthCard
  eyebrow="Fleet & workload command center"
  title="Sign in to Forge"
  subtitle={data.mode === 'passcode'
    ? 'Enter your dashboard passcode to continue.'
    : 'Sign in with your username or email address.'}
>
  <form
    method="POST"
    class="forge-auth-form"
    novalidate
    use:enhance={({ formData, cancel }) => {
      if (data.mode === 'passcode') {
        const passcode = String(formData.get('passcode') ?? '');
        if (!passcode) {
          clientError = 'Passcode is required.';
          cancel();
          return;
        }
      } else {
        const identifier = String(formData.get('identifier') ?? '').trim();
        const password = String(formData.get('password') ?? '');
        if (!identifier) {
          clientError = 'Enter your username or email.';
          cancel();
          return;
        }
        if (!password) {
          clientError = 'Enter your password.';
          cancel();
          return;
        }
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
    {#if data.mode === 'passcode'}
      <div class="forge-auth-field">
        <label for="passcode">Passcode</label>
        <input
          id="passcode"
          name="passcode"
          type="password"
          autocomplete="current-password"
          required
          maxlength="1024"
        />
      </div>
    {:else}
      <div class="forge-auth-field">
        <label for="login-identifier">Username or email</label>
        <input
          id="login-identifier"
          name="identifier"
          type="text"
          autocomplete="username"
          required
          maxlength="254"
          value={form && 'identifier' in form ? (form.identifier ?? '') : ''}
          placeholder="admin or admin@example.com"
        />
      </div>

      <div class="forge-auth-field">
        <label for="login-password">Password</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          maxlength="1024"
        />
      </div>
    {/if}

    {#if errorMessage}
      <p class="forge-auth-error" role="alert">{errorMessage}</p>
    {/if}

    <button class="forge-auth-submit" type="submit" disabled={submitting}>
      {submitting ? 'Signing in…' : 'Sign in'}
    </button>
  </form>
</AuthCard>
