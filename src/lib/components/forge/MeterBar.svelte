<script lang="ts">
  import { clampPercent } from '#lib/client/forge-format';

  interface Props {
    readonly percent: number;
    readonly label?: string | undefined;
    readonly valueText?: string | undefined;
    readonly tone?: 'accent' | 'healthy' | 'busy' | 'warning' | 'critical' | 'exhausted' | undefined;
    readonly size?: 'sm' | 'md' | 'lg' | undefined;
    readonly ariaLabel?: string | undefined;
  }

  let { percent, label, valueText, tone = 'accent', size = 'md', ariaLabel }: Props = $props();

  const clamped = $derived(clampPercent(percent));
  const trackClass = $derived(
    size === 'sm' ? 'forge-meter-track sm' : size === 'lg' ? 'forge-meter-track lg' : 'forge-meter-track',
  );
  const fillClass = $derived(tone === 'accent' ? 'forge-meter-fill' : `forge-meter-fill ${tone}`);
</script>

<div class="forge-meter">
  {#if label || valueText}
    <div class="forge-meter-row">
      {#if label}
        <span class="forge-meter-label">{label}</span>
      {/if}
      {#if valueText}
        <span class="forge-meter-val">{valueText}</span>
      {/if}
    </div>
  {/if}
  <div
    class={trackClass}
    role="progressbar"
    aria-label={ariaLabel ?? label ?? 'Usage meter'}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={Math.round(clamped)}
  >
    <div class={fillClass} style:width={`${clamped.toFixed(1)}%`}></div>
  </div>
</div>
