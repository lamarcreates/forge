<script lang="ts">
  import { buildMachineHistoryModel } from '#lib/client/forge-charts';
  import { formatBytes, formatPercent, formatTimestamp } from '#lib/client/forge-format';
  import type { MachineHistoryWindow, MachineMetricsSample } from '#lib/shared/forge';

  interface Props {
    readonly samples: readonly MachineMetricsSample[];
    readonly window: MachineHistoryWindow;
    readonly machineName: string;
  }

  let { samples, window, machineName }: Props = $props();

  let wrapEl: HTMLDivElement | undefined = $state();
  let width = $state(640);
  let hoveredIdx = $state<number | null>(null);

  $effect(() => {
    if (!wrapEl || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      if (!wrapEl) return;
      const rect = wrapEl.getBoundingClientRect();
      if (rect.width > 0) {
        width = Math.max(280, Math.round(rect.width));
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(wrapEl);
    return () => observer.disconnect();
  });

  const model = $derived(buildMachineHistoryModel(samples, window, width, 220));
  const hoveredPoint = $derived(hoveredIdx !== null ? (model.points[hoveredIdx] ?? null) : null);

  const handlePointerMove = (event: PointerEvent) => {
    if (model.points.length === 0) return;
    const svg = event.currentTarget as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const relX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * model.width - model.margin.left;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (const point of model.points) {
      const dist = Math.abs(point.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = point.index;
      }
    }
    hoveredIdx = bestIdx;
  };

  const handlePointerLeave = () => {
    hoveredIdx = null;
  };

  const tooltipLeftPct = $derived.by(() => {
    if (!hoveredPoint) return 50;
    const absX = model.margin.left + hoveredPoint.x;
    const ratio = (absX / model.width) * 100;
    return ratio > 58 ? Math.max(4, ratio - 38) : Math.min(60, ratio + 3);
  });
</script>

<div class="forge-chart-wrap" bind:this={wrapEl}>
  <svg
    class="forge-chart-svg"
    viewBox={`0 0 ${model.width} ${model.height}`}
    role="img"
    aria-label={`CPU and memory utilization for ${machineName} over ${window}`}
    onpointermove={handlePointerMove}
    onpointerleave={handlePointerLeave}
  >
    <title>CPU and memory utilization for {machineName} ({window})</title>

    <g transform={`translate(${model.margin.left},${model.margin.top})`}>
      {#each model.yTicks as tick (tick.label)}
        <line
          x1="0"
          x2={model.innerWidth}
          y1={tick.pos}
          y2={tick.pos}
          stroke="var(--border)"
          stroke-dasharray="3 4"
          stroke-width="1"
        ></line>
        <text
          x="-8"
          y={tick.pos}
          dy="0.35em"
          text-anchor="end"
          fill="var(--muted)"
          font-size="11"
          font-family="var(--font-mono)"
        >
          {tick.label}
        </text>
      {/each}

      {#if model.memAreaPath}
        <path d={model.memAreaPath} fill="var(--series-violet)" fill-opacity="0.10"></path>
      {/if}
      {#if model.cpuAreaPath}
        <path d={model.cpuAreaPath} fill="var(--accent)" fill-opacity="0.14"></path>
      {/if}

      {#if model.memLinePath}
        <path
          d={model.memLinePath}
          fill="none"
          stroke="var(--series-violet)"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        ></path>
      {/if}
      {#if model.cpuLinePath}
        <path
          d={model.cpuLinePath}
          fill="none"
          stroke="var(--accent)"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        ></path>
      {/if}

      {#if model.points.length === 1}
        {@const solo = model.points[0]!}
        <circle cx={solo.x} cy={solo.memY} r="4.5" fill="var(--series-violet)" stroke="var(--raised)" stroke-width="1.5"
        ></circle>
        <circle cx={solo.x} cy={solo.cpuY} r="4.5" fill="var(--accent)" stroke="var(--raised)" stroke-width="1.5"
        ></circle>
      {/if}

      {#if hoveredPoint}
        <line
          x1={hoveredPoint.x}
          x2={hoveredPoint.x}
          y1="0"
          y2={model.innerHeight}
          stroke="var(--muted)"
          stroke-dasharray="2 3"
          stroke-width="1"
        ></line>
        <circle
          cx={hoveredPoint.x}
          cy={hoveredPoint.memY}
          r="4"
          fill="var(--series-violet)"
          stroke="var(--raised)"
          stroke-width="1.5"
        ></circle>
        <circle
          cx={hoveredPoint.x}
          cy={hoveredPoint.cpuY}
          r="4"
          fill="var(--accent)"
          stroke="var(--raised)"
          stroke-width="1.5"
        ></circle>
      {/if}

      {#each model.xTicks as tick, idx (idx)}
        <text
          x={tick.pos}
          y={model.innerHeight + 18}
          text-anchor="middle"
          fill="var(--muted)"
          font-size="11"
          font-family="var(--font-mono)"
        >
          {tick.label}
        </text>
      {/each}
    </g>
  </svg>

  {#if model.points.length === 0}
    <div class="forge-chart-empty">No metric samples recorded in this window.</div>
  {/if}

  {#if hoveredPoint}
    <div class="forge-chart-tooltip" role="status" style:left={`${tooltipLeftPct}%`}>
      <div class="forge-chart-tooltip-title">{formatTimestamp(hoveredPoint.sample.recordedAt)}</div>
      <div class="forge-chart-tooltip-row">
        <span>CPU</span>
        <strong class="forge-mono">{formatPercent(hoveredPoint.cpuPercent, 1)}</strong>
      </div>
      <div class="forge-chart-tooltip-row">
        <span>Memory</span>
        <strong class="forge-mono">
          {formatPercent(hoveredPoint.memPercent, 1)} ({formatBytes(hoveredPoint.sample.memoryUsedBytes)})
        </strong>
      </div>
      <div class="forge-chart-tooltip-row">
        <span>Load 1m</span>
        <strong class="forge-mono">{hoveredPoint.sample.loadAvg1m.toFixed(2)}</strong>
      </div>
      <div class="forge-chart-tooltip-row">
        <span>Workloads / Slots</span>
        <strong class="forge-mono">
          {hoveredPoint.sample.activeWorkloads} / {hoveredPoint.sample.activeSlots}
        </strong>
      </div>
    </div>
  {/if}
</div>

<div class="forge-chart-legend" aria-label="Chart legend">
  <span class="forge-legend-item">
    <span class="forge-legend-swatch" style:background="var(--accent)"></span>
    CPU %
  </span>
  <span class="forge-legend-item">
    <span class="forge-legend-swatch" style:background="var(--series-violet)"></span>
    Memory %
  </span>
</div>
