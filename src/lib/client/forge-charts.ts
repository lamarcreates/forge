import { area, curveMonotoneX, line, max, scaleBand, scaleLinear, scaleTime } from 'd3';
import type {
  MachineHistoryWindow,
  MachineMetricsSample,
  QueueStatsWindow,
  QueueThroughputBucket,
} from '#lib/shared/forge';

export interface ChartMargin {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface ThroughputBarGeometry {
  readonly index: number;
  readonly x: number;
  readonly centerX: number;
  readonly width: number;
  readonly completedY: number;
  readonly completedHeight: number;
  readonly failedY: number;
  readonly failedHeight: number;
  readonly enqueuedY: number;
  readonly bucket: QueueThroughputBucket;
  readonly label: string;
}

export interface AxisTick {
  readonly pos: number;
  readonly label: string;
}

export interface QueueThroughputModel {
  readonly width: number;
  readonly height: number;
  readonly margin: ChartMargin;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly peak: number;
  readonly bars: readonly ThroughputBarGeometry[];
  readonly enqueuedLinePath: string;
  readonly enqueuedAreaPath: string;
  readonly yTicks: readonly AxisTick[];
  readonly xTicks: readonly AxisTick[];
}

const formatBucketTick = (iso: string, window: QueueStatsWindow): string => {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  if (window === '7d') {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
};

export const buildQueueThroughputModel = (
  buckets: readonly QueueThroughputBucket[],
  window: QueueStatsWindow,
  rawWidth: number,
  rawHeight = 220,
): QueueThroughputModel => {
  const width = Math.max(280, Math.round(rawWidth));
  const height = Math.max(160, Math.round(rawHeight));
  const margin: ChartMargin = { top: 14, right: 16, bottom: 28, left: 38 };
  const innerWidth = Math.max(120, width - margin.left - margin.right);
  const innerHeight = Math.max(80, height - margin.top - margin.bottom);

  const peak = max(buckets, (b) => Math.max(b.completed + b.failed, b.enqueued)) ?? 0;
  const xScale = scaleBand<number>()
    .domain(buckets.map((_, i) => i))
    .range([0, innerWidth])
    .paddingInner(0.28)
    .paddingOuter(0.12);

  const yScale = scaleLinear()
    .domain([0, Math.max(4, peak)])
    .nice()
    .range([innerHeight, 0]);

  const rawYTicks = yScale.ticks(4).filter((v) => Number.isInteger(v) && v >= 0);
  const yTicks: AxisTick[] = (rawYTicks.length > 0 ? rawYTicks : [0, Math.max(4, peak)]).map((value) => ({
    pos: yScale(value),
    label: String(value),
  }));

  const bandwidth = Math.max(2, xScale.bandwidth());
  const bars: ThroughputBarGeometry[] = buckets.map((bucket, index) => {
    const x = xScale(index) ?? 0;
    const centerX = x + bandwidth / 2;
    const completedTop = yScale(bucket.completed);
    const completedHeight = Math.max(0, innerHeight - completedTop);
    const stackedTop = yScale(bucket.completed + bucket.failed);
    const failedHeight = Math.max(0, completedTop - stackedTop);
    return {
      index,
      x,
      centerX,
      width: bandwidth,
      completedY: completedTop,
      completedHeight,
      failedY: stackedTop,
      failedHeight,
      enqueuedY: yScale(bucket.enqueued),
      bucket,
      label: formatBucketTick(bucket.bucket, window),
    };
  });

  const desiredXTicks = width < 460 ? 4 : Math.min(7, buckets.length);
  const xTicks: AxisTick[] = [];
  if (bars.length > 0) {
    if (bars.length <= desiredXTicks) {
      for (const bar of bars) xTicks.push({ pos: bar.centerX, label: bar.label });
    } else {
      const step = (bars.length - 1) / Math.max(1, desiredXTicks - 1);
      const seen = new Set<number>();
      for (let i = 0; i < desiredXTicks; i += 1) {
        const idx = Math.min(bars.length - 1, Math.round(i * step));
        if (seen.has(idx)) continue;
        seen.add(idx);
        const bar = bars[idx];
        if (bar) xTicks.push({ pos: bar.centerX, label: bar.label });
      }
    }
  }

  let enqueuedLinePath = '';
  let enqueuedAreaPath = '';
  if (bars.length > 0) {
    const lineBuilder = line<ThroughputBarGeometry>()
      .x((b) => b.centerX)
      .y((b) => b.enqueuedY)
      .curve(curveMonotoneX);
    const areaBuilder = area<ThroughputBarGeometry>()
      .x((b) => b.centerX)
      .y0(innerHeight)
      .y1((b) => b.enqueuedY)
      .curve(curveMonotoneX);
    enqueuedLinePath = lineBuilder(bars) ?? '';
    enqueuedAreaPath = areaBuilder(bars) ?? '';
  }

  return {
    width,
    height,
    margin,
    innerWidth,
    innerHeight,
    peak,
    bars,
    enqueuedLinePath,
    enqueuedAreaPath,
    yTicks,
    xTicks,
  };
};

export interface MachineHistoryPoint {
  readonly index: number;
  readonly x: number;
  readonly cpuY: number;
  readonly memY: number;
  readonly cpuPercent: number;
  readonly memPercent: number;
  readonly timestampMs: number;
  readonly sample: MachineMetricsSample;
}

export interface MachineHistoryModel {
  readonly width: number;
  readonly height: number;
  readonly margin: ChartMargin;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly points: readonly MachineHistoryPoint[];
  readonly cpuLinePath: string;
  readonly cpuAreaPath: string;
  readonly memLinePath: string;
  readonly memAreaPath: string;
  readonly yTicks: readonly AxisTick[];
  readonly xTicks: readonly AxisTick[];
}

const formatTimeTick = (date: Date, window: MachineHistoryWindow): string => {
  if (window === '24h') {
    return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
};

export const buildMachineHistoryModel = (
  samples: readonly MachineMetricsSample[],
  window: MachineHistoryWindow,
  rawWidth: number,
  rawHeight = 220,
): MachineHistoryModel => {
  const width = Math.max(280, Math.round(rawWidth));
  const height = Math.max(160, Math.round(rawHeight));
  const margin: ChartMargin = { top: 14, right: 16, bottom: 28, left: 42 };
  const innerWidth = Math.max(120, width - margin.left - margin.right);
  const innerHeight = Math.max(80, height - margin.top - margin.bottom);

  const yScale = scaleLinear().domain([0, 100]).range([innerHeight, 0]);
  const yTicks: AxisTick[] = [0, 25, 50, 75, 100].map((v) => ({
    pos: yScale(v),
    label: `${v}%`,
  }));

  const parsed = samples
    .map((sample) => ({ sample, ts: Date.parse(sample.recordedAt) }))
    .filter((entry) => Number.isFinite(entry.ts))
    .sort((a, b) => a.ts - b.ts);

  if (parsed.length === 0) {
    return {
      width,
      height,
      margin,
      innerWidth,
      innerHeight,
      points: [],
      cpuLinePath: '',
      cpuAreaPath: '',
      memLinePath: '',
      memAreaPath: '',
      yTicks,
      xTicks: [],
    };
  }

  let minMs = parsed[0]!.ts;
  let maxMs = parsed[parsed.length - 1]!.ts;
  if (minMs === maxMs) {
    minMs -= 30_000;
    maxMs += 30_000;
  }

  const xScale = scaleTime()
    .domain([new Date(minMs), new Date(maxMs)])
    .range([0, innerWidth]);

  const points: MachineHistoryPoint[] = parsed.map(({ sample, ts }, index) => {
    const cpuPercent = Math.min(100, Math.max(0, sample.cpuPercent));
    const memPercent =
      sample.memoryTotalBytes > 0
        ? Math.min(100, Math.max(0, (sample.memoryUsedBytes / sample.memoryTotalBytes) * 100))
        : 0;
    return {
      index,
      x: xScale(new Date(ts)),
      cpuY: yScale(cpuPercent),
      memY: yScale(memPercent),
      cpuPercent,
      memPercent,
      timestampMs: ts,
      sample,
    };
  });

  const tickCount = width < 460 ? 4 : 6;
  const xTicks: AxisTick[] = xScale.ticks(tickCount).map((date) => ({
    pos: xScale(date),
    label: formatTimeTick(date, window),
  }));

  const cpuLine = line<MachineHistoryPoint>()
    .x((p) => p.x)
    .y((p) => p.cpuY)
    .curve(curveMonotoneX);
  const cpuArea = area<MachineHistoryPoint>()
    .x((p) => p.x)
    .y0(innerHeight)
    .y1((p) => p.cpuY)
    .curve(curveMonotoneX);
  const memLine = line<MachineHistoryPoint>()
    .x((p) => p.x)
    .y((p) => p.memY)
    .curve(curveMonotoneX);
  const memArea = area<MachineHistoryPoint>()
    .x((p) => p.x)
    .y0(innerHeight)
    .y1((p) => p.memY)
    .curve(curveMonotoneX);

  return {
    width,
    height,
    margin,
    innerWidth,
    innerHeight,
    points,
    cpuLinePath: points.length >= 2 ? (cpuLine(points) ?? '') : '',
    cpuAreaPath: points.length >= 2 ? (cpuArea(points) ?? '') : '',
    memLinePath: points.length >= 2 ? (memLine(points) ?? '') : '',
    memAreaPath: points.length >= 2 ? (memArea(points) ?? '') : '',
    yTicks,
    xTicks,
  };
};

export interface SparklineGeometry {
  readonly linePath: string;
  readonly areaPath: string;
  readonly lastPoint: { readonly x: number; readonly y: number } | null;
}

export const buildSparklinePath = (values: readonly number[], width = 120, height = 30): SparklineGeometry => {
  const clean = values.filter((v) => Number.isFinite(v)).map((v) => Math.min(100, Math.max(0, v)));
  if (clean.length === 0) {
    return { linePath: '', areaPath: '', lastPoint: null };
  }
  const padX = 2;
  const padY = 3;
  const innerW = Math.max(10, width - padX * 2);
  const innerH = Math.max(8, height - padY * 2);

  if (clean.length === 1) {
    const y = padY + innerH * (1 - clean[0]! / 100);
    const x = padX + innerW / 2;
    return {
      linePath: `M${padX},${y.toFixed(1)}L${(padX + innerW).toFixed(1)},${y.toFixed(1)}`,
      areaPath: `M${padX},${(padY + innerH).toFixed(1)}L${padX},${y.toFixed(1)}L${(padX + innerW).toFixed(1)},${y.toFixed(1)}L${(padX + innerW).toFixed(1)},${(padY + innerH).toFixed(1)}Z`,
      lastPoint: { x, y },
    };
  }

  const xScale = scaleLinear()
    .domain([0, clean.length - 1])
    .range([padX, padX + innerW]);
  const yScale = scaleLinear()
    .domain([0, 100])
    .range([padY + innerH, padY]);

  const l = line<number>()
    .x((_, i) => xScale(i))
    .y((v) => yScale(v))
    .curve(curveMonotoneX);
  const a = area<number>()
    .x((_, i) => xScale(i))
    .y0(padY + innerH)
    .y1((v) => yScale(v))
    .curve(curveMonotoneX);

  const lastIdx = clean.length - 1;
  return {
    linePath: l(clean) ?? '',
    areaPath: a(clean) ?? '',
    lastPoint: { x: xScale(lastIdx), y: yScale(clean[lastIdx]!) },
  };
};
