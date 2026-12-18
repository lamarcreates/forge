<script lang="ts">
  import { buildSparklinePath } from '#lib/client/forge-charts';

  interface Props {
    readonly values: readonly number[];
    readonly stroke?: string | undefined;
    readonly label?: string | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  }

  let { values, stroke = 'var(--accent)', label = 'Metric trend', width = 120, height = 30 }: Props = $props();

  const geom = $derived(buildSparklinePath(values, width, height));
</script>

<svg
  class="forge-sparkline"
  viewBox={`0 0 ${width} ${height}`}
  preserveAspectRatio="none"
  role="img"
  aria-label={label}
>
  {#if geom.areaPath}
    <path d={geom.areaPath} fill={stroke} fill-opacity="0.14"></path>
  {/if}
  {#if geom.linePath}
    <path d={geom.linePath} fill="none" {stroke} stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"
    ></path>
  {:else}
    <line
      x1="2"
      y1={height / 2}
      x2={width - 2}
      y2={height / 2}
      stroke="var(--border)"
      stroke-dasharray="3 3"
      stroke-width="1"
    ></line>
  {/if}
  {#if geom.lastPoint}
    <circle cx={geom.lastPoint.x} cy={geom.lastPoint.y} r="2.2" fill={stroke}></circle>
  {/if}
</svg>
