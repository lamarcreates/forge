<script lang="ts">
  interface Props {
    readonly status: string;
    readonly label?: string | undefined;
    readonly dot?: boolean | undefined;
    readonly variant?: 'status' | 'priority' | undefined;
  }

  let { status, label, dot = false, variant = 'status' }: Props = $props();

  const normalized = $derived(status.trim().toLowerCase().replace(/_/g, '-'));
  const displayLabel = $derived(label ?? status.replace(/_/g, ' '));
  const pillClass = $derived(variant === 'priority' ? `forge-pill priority-${normalized}` : `forge-pill ${normalized}`);
</script>

<span class={pillClass}>
  {#if dot}
    <span class="forge-pill-dot" aria-hidden="true"></span>
  {/if}
  {displayLabel}
</span>
