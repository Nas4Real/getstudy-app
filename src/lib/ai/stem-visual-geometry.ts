/**
 * Pure, zero-dependency deterministic geometry & layout helpers for declarative
 * STEM visual blocks (`variation_table_block`, `plot_block`).
 *
 * Strictly zero HTML generation, zero `eval`, and finite-number guarded so both
 * browser SVG renderers and Node offline tests share identical layout math.
 */

import type {
  PlotSeries,
  ValidatedPlotBlock,
  ValidatedVariationTableBlock,
  VariationTrend,
  VariationVerticalAlign,
} from './tutor-types.ts';

export interface PlotViewportMetrics {
  readonly width: number;
  readonly height: number;
  readonly padLeft: number;
  readonly padRight: number;
  readonly padTop: number;
  readonly padBottom: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
}

export const DEFAULT_PLOT_VIEWPORT: PlotViewportMetrics = Object.freeze({
  width: 560,
  height: 320,
  padLeft: 56,
  padRight: 24,
  padTop: 22,
  padBottom: 44,
  innerWidth: 560 - 56 - 24,
  innerHeight: 320 - 22 - 44,
});

export interface ResolvedVariationPointLayout {
  readonly singleAlign: VariationVerticalAlign;
  readonly leftAlign: VariationVerticalAlign;
  readonly rightAlign: VariationVerticalAlign;
}

function alignFromIncoming(trend: VariationTrend | undefined): VariationVerticalAlign | null {
  if (trend === 'up') return 'top';
  if (trend === 'down') return 'bottom';
  if (trend === 'const') return 'middle';
  return null;
}

function alignFromOutgoing(trend: VariationTrend | undefined): VariationVerticalAlign | null {
  if (trend === 'up') return 'bottom';
  if (trend === 'down') return 'top';
  if (trend === 'const') return 'middle';
  return null;
}

/**
 * Resolves vertical placement (`top` | `middle` | `bottom`) for each point in a
 * French/Tunisian Bac variation table, honoring explicit `verticalAlign` hints
 * and deriving textbook-accurate defaults from adjacent interval trends.
 */
export function resolveVariationPointLayouts(
  block: Pick<ValidatedVariationTableBlock, 'points' | 'intervals'>,
): readonly ResolvedVariationPointLayout[] {
  return block.points.map((pt, idx) => {
    const incoming = idx > 0 ? block.intervals[idx - 1]?.trend : undefined;
    const outgoing = idx < block.intervals.length ? block.intervals[idx]?.trend : undefined;

    const derivedLeft = alignFromIncoming(incoming) ?? 'middle';
    const derivedRight = alignFromOutgoing(outgoing) ?? 'middle';

    let derivedSingle: VariationVerticalAlign = 'middle';
    if (pt.verticalAlign) {
      derivedSingle = pt.verticalAlign;
    } else if (incoming === 'up' && outgoing === 'down') {
      derivedSingle = 'top';
    } else if (incoming === 'down' && outgoing === 'up') {
      derivedSingle = 'bottom';
    } else if (incoming === undefined) {
      derivedSingle = derivedRight;
    } else if (outgoing === undefined) {
      derivedSingle = derivedLeft;
    } else if (incoming === outgoing) {
      derivedSingle = 'middle';
    } else {
      derivedSingle = alignFromIncoming(incoming) ?? alignFromOutgoing(outgoing) ?? 'middle';
    }

    return {
      singleAlign: derivedSingle,
      leftAlign: pt.verticalAlign ?? derivedLeft,
      rightAlign: pt.verticalAlign ?? derivedRight,
    };
  });
}

/**
 * Computes human-friendly numeric ticks for an axis domain `[min, max]`.
 */
export function computeNiceTicks(
  domain: readonly [number, number],
  targetCount = 5,
): readonly number[] {
  const [min, max] = domain;
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(min < max)) {
    return [];
  }
  const span = max - min;
  const clampedTarget = Math.max(2, Math.min(10, Math.trunc(targetCount)));
  const roughStep = span / (clampedTarget - 1);
  if (!Number.isFinite(roughStep) || roughStep <= 0) return [min, max];

  const exponent = Math.floor(Math.log10(roughStep));
  const magnitude = 10 ** exponent;
  const residual = roughStep / magnitude;
  const niceFactor = residual <= 1.5 ? 1 : residual <= 3 ? 2 : residual <= 7 ? 5 : 10;
  const step = niceFactor * magnitude;

  const start = Math.ceil(min / step - 1e-9) * step;
  const ticks: number[] = [];
  const maxSteps = 20;
  for (let i = 0; i <= maxSteps; i += 1) {
    const val = start + i * step;
    if (val > max + step * 1e-6) break;
    const cleaned = Math.abs(val) < step * 1e-9 ? 0 : Number(val.toPrecision(10));
    if (cleaned >= min - step * 1e-6 && cleaned <= max + step * 1e-6) {
      ticks.push(cleaned);
    }
  }
  if (ticks.length < 2) {
    return [min, max];
  }
  return ticks;
}

export function formatPlotNumber(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Object.is(value, -0) || Math.abs(value) < 1e-12) return '0';
  const abs = Math.abs(value);
  if (abs >= 10_000 || (abs > 0 && abs < 1e-3)) {
    return value.toExponential(1).replace(/\.0e/, 'e');
  }
  const rounded = Number(value.toPrecision(4));
  return String(rounded);
}

export function projectXToSvg(
  x: number,
  xDomain: readonly [number, number],
  viewport: PlotViewportMetrics = DEFAULT_PLOT_VIEWPORT,
): number {
  const span = xDomain[1] - xDomain[0];
  if (!Number.isFinite(x) || !Number.isFinite(span) || span <= 0) {
    return viewport.padLeft;
  }
  const ratio = (x - xDomain[0]) / span;
  const clamped = Math.max(-50, Math.min(51, ratio));
  return Number((viewport.padLeft + clamped * viewport.innerWidth).toFixed(2));
}

export function projectYToSvg(
  y: number,
  yDomain: readonly [number, number],
  viewport: PlotViewportMetrics = DEFAULT_PLOT_VIEWPORT,
): number {
  const span = yDomain[1] - yDomain[0];
  if (!Number.isFinite(y) || !Number.isFinite(span) || span <= 0) {
    return viewport.padTop + viewport.innerHeight;
  }
  const ratio = (y - yDomain[0]) / span;
  const clamped = Math.max(-50, Math.min(51, ratio));
  return Number((viewport.padTop + (1 - clamped) * viewport.innerHeight).toFixed(2));
}

/**
 * Splits a plot series on `null` breaks and converts each contiguous segment
 * into an SVG `<path d="...">` command string with finite projected coordinates.
 */
export function buildPlotSeriesPathCommands(
  series: Pick<PlotSeries, 'points'>,
  xDomain: readonly [number, number],
  yDomain: readonly [number, number],
  viewport: PlotViewportMetrics = DEFAULT_PLOT_VIEWPORT,
): readonly string[] {
  const commands: string[] = [];
  let segment: string[] = [];

  const flush = () => {
    if (segment.length >= 2) {
      commands.push(`M ${segment[0]} L ${segment.slice(1).join(' L ')}`);
    }
    segment = [];
  };

  for (const pt of series.points) {
    if (pt === null) {
      flush();
      continue;
    }
    const [x, y] = pt;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      flush();
      continue;
    }
    const sx = projectXToSvg(x, xDomain, viewport);
    const sy = projectYToSvg(y, yDomain, viewport);
    segment.push(`${sx} ${sy}`);
  }
  flush();

  return commands;
}

export function describePlotForScreenReader(block: ValidatedPlotBlock): string {
  const seriesDesc = block.series
    .map((s) => {
      const count = s.points.filter((p) => p !== null).length;
      return `${s.label} (${count} sampled points)`;
    })
    .join('; ');
  const annDesc =
    block.annotations && block.annotations.length > 0
      ? ` Annotations: ${block.annotations.map((a) => a.label).join(', ')}.`
      : '';
  return (
    `Cartesian plot with ${block.xLabel} from ${formatPlotNumber(block.xDomain[0])} to ${formatPlotNumber(block.xDomain[1])} ` +
    `and ${block.yLabel} from ${formatPlotNumber(block.yDomain[0])} to ${formatPlotNumber(block.yDomain[1])}. ` +
    `Series: ${seriesDesc}.${annDesc}`
  );
}
