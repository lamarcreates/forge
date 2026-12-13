<script lang="ts">
  import type { Snippet } from 'svelte';
  import './login.css';

  let {
    eyebrow,
    title,
    subtitle,
    children,
  }: {
    eyebrow: string;
    title: string;
    subtitle: string;
    children: Snippet;
  } = $props();
</script>

<main class="forge-auth">
  <section class="forge-auth-card" aria-labelledby="forge-auth-heading">
    <header class="forge-auth-head">
      <div class="forge-auth-brand">
        <svg class="forge-auth-mark" viewBox="0 0 40 40" aria-hidden="true">
          <rect width="40" height="40" rx="10" fill="#101215" />
          <path
            d="M8 14h24v4c0 3.2-2.6 5.5-6 5.5h-2.5v3.5h5.5V31H11v-4h5.5v-3.5H14c-3.4 0-6-2.3-6-5.5v-4zm9.5-5h5l-1.5 3.5h-2L17.5 9z"
            fill="currentColor"
          />
        </svg>
        <span class="forge-auth-brand-name">Forge<span class="forge-auth-brand-dot">.</span></span>
      </div>
      <p class="forge-auth-eyebrow">{eyebrow}</p>
      <h1 id="forge-auth-heading" class="forge-auth-title">{title}</h1>
      <p class="forge-auth-subtitle">{subtitle}</p>
    </header>

    {@render children()}
  </section>
</main>
