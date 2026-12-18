<script lang="ts">
  import { buildQueueThroughputModel } from '#lib/client/forge-charts';
  import { formatTimestamp } from '#lib/client/forge-format';
  import type { QueueStatsWindow, QueueThroughputBucket } from '#lib/shared/forge';

  interface Props {
    readonly buckets: readonly QueueThroughputBucket[];
    readonly window: QueueStatsWindow;
  }

  let { buckets, window }: Props = $props();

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

  const model = $derived(buildQueueThroughputModel(buckets, window, width, 220));
  const hoveredBar = $derived(hoveredIdx !== null ? (model.bars[hoveredIdx] ?? null) : null);

  const handlePointerMove = (event: PointerEvent) => {
    if (model.bars.length === 0) return;
    const svg = event.currentTarget as SVGSVGElement;
    const rect = svg.getBoundingClientRect();
    const relX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * model.width - model.margin.left;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (const bar of model.bars) {
      const dist = Math.abs(bar.centerX - relX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = bar.index;
      }
    }
    hoveredIdx = bestIdx;
  };

  const handlePointerLeave = () => {
    hoveredIdx = null;
  };

  const tooltipLeftPct = $derived.by(() => {
    if (!hoveredBar) return 50;
    const absX = model.margin.left + hoveredBar.centerX;
    const ratio = (absX / model.width) * 100;
    return ratio > 62 ? Math.max(4, ratio - 32) : Math.min(68, ratio + 3);
  });
</script>

<div class="forge-chart-wrap" bind:this={wrapEl}>
  <svg
    class="forge-chart-svg"
    viewBox={`0 0 ${model.width} ${model.height}`}
    role="img"
    aria-label={`Job queue throughput over ${window}`}
    onpointermove={handlePointerMove}
    onpointerleave={handlePointerLeave}
  >
    <title>Job queue throughput over {window}</title>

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

      {#if hoveredBar}
        <rect
          x={Math.max(0, hoveredBar.x - 2)}
          y="0"
          width={hoveredBar.width + 4}
          height={model.innerHeight}
          rx="3"
          fill="var(--ink)"
          fill-opacity="0.06"
        ></rect>
      {/if}

      {#if model.enqueuedAreaPath}
        <path d={model.enqueuedAreaPath} fill="var(--accent)" fill-opacity="0.10"></path>
      {/if}

      {#each model.bars as bar (bar.index)}
        {#if bar.completedHeight > 0}
          <rect
            x={bar.x}
            y={bar.completedY}
            width={bar.width}
            height={bar.completedHeight}
            rx="2"
            fill="var(--status-online)"
            fill-opacity={hoveredIdx === bar.index ? 0.95 : 0.78}
          ></rect>
        {/if}
        {#if bar.failedHeight > 0}
          <rect
            x={bar.x}
            y={bar.failedY}
            width={bar.width}
            height={bar.failedHeight}
            rx="2"
            fill="var(--status-offline)"
            fill-opacity={hoveredIdx === bar.index ? 0.98 : 0.85}
          ></rect>
        {/if}
      {/each}

      {#if model.enqueuedLinePath}
        <path
          d={model.enqueuedLinePath}
          fill="none"
          stroke="var(--accent)"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        ></path>
      {/if}

      {#if hoveredBar}
        <circle
          cx={hoveredBar.centerX}
          cy={hoveredBar.enqueuedY}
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

  {#if model.peak === 0}
    <div class="forge-chart-empty">No job throughput recorded in this window yet.</div>
  {/if}

  {#if hoveredBar}
    <div class="forge-chart-tooltip" role="status" style:left={`${tooltipLeftPct}%`}>
      <div class="forge-chart-tooltip-title">{formatTimestamp(hoveredBar.bucket.bucket)}</div>
      <div class="forge-chart-tooltip-row">
        <span>Enqueued</span>
        <strong class="forge-mono">{hoveredBar.bucket.enqueued}</strong>
      </div>
      <div class="forge-chart-tooltip-row">
        <span>Completed</span>
        <strong class="forge-mono">{hoveredBar.bucket.completed}</strong>
      </div>
      <div class="forge-chart-tooltip-row">
        <span>Failed</span>
        <strong class="forge-mono">{hoveredBar.bucket.failed}</strong>
      </div>
    </div>
  {/if}
</div>

<div class="forge-chart-legend" aria-label="Chart legend">
  <span class="forge-legend-item">
    <span class="forge-legend-swatch" style:background="var(--accent)"></span>
    Enqueued
  </span>
  <span class="forge-legend-item">
    <span class="forge-legend-swatch" style:background="var(--status-online)"></span>
    Completed
  </span>
  <span class="forge-legend-item">
    <span class="forge-legend-swatch" style:background="var(--status-offline)"></span>
    Failed
  </span>
</div>
