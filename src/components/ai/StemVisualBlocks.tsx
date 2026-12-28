'use client';

import React, { useId } from 'react';
import { RichMathText } from '../common/LatexMath';
import type {
  PlotSeriesTone,
  TableColumnAlign,
  ValidatedPlotBlock,
  ValidatedTableBlock,
  ValidatedVariationTableBlock,
  VariationTrend,
  VariationVerticalAlign,
} from '@/lib/ai/tutor-types';
import {
  buildPlotSeriesPathCommands,
  computeNiceTicks,
  DEFAULT_PLOT_VIEWPORT,
  describePlotForScreenReader,
  formatPlotNumber,
  projectXToSvg,
  projectYToSvg,
  resolveVariationPointLayouts,
} from '@/lib/ai/stem-visual-geometry';

const ALIGN_CLASS: Readonly<Record<TableColumnAlign, string>> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

const VALIGN_CLASS: Readonly<Record<VariationVerticalAlign, string>> = {
  top: 'items-start pt-1.5',
  middle: 'items-center',
  bottom: 'items-end pb-1.5',
};

const SERIES_STROKE: Readonly<Record<PlotSeriesTone, string>> = {
  primary: '#34d399',
  secondary: '#38bdf8',
  accent: '#fbbf24',
  muted: '#a1a1aa',
};

const SERIES_DOT_CLASS: Readonly<Record<PlotSeriesTone, string>> = {
  primary: 'bg-emerald-400',
  secondary: 'bg-sky-400',
  accent: 'bg-amber-400',
  muted: 'bg-zinc-400',
};

const TREND_SR_LABEL: Readonly<Record<VariationTrend, string>> = {
  up: 'increasing',
  down: 'decreasing',
  const: 'constant',
  undef: 'undefined on this interval',
};

export function StemTableBlock({ block }: { readonly block: ValidatedTableBlock }) {
  const captionLabel = block.caption || 'Structured STEM table';
  return (
    <figure
      data-stem-block="table_block"
      className="rounded-xl border border-white/[0.12] bg-zinc-950/90 overflow-hidden"
    >
      {block.caption && (
        <figcaption className="border-b border-white/[0.08] bg-white/[0.02] px-4 py-2.5 text-[14px] font-semibold text-zinc-200">
          <RichMathText text={block.caption} />
        </figcaption>
      )}
      <div
        role="region"
        tabIndex={0}
        aria-label={captionLabel}
        className="w-full overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40"
      >
        <table className="w-full min-w-max border-collapse text-[15px] text-zinc-100">
          <thead>
            <tr className="border-b border-white/[0.12] bg-white/[0.03]">
              {block.headers.map((header, colIdx) => {
                const align = block.align?.[colIdx] ?? 'left';
                return (
                  <th
                    key={colIdx}
                    scope="col"
                    className={`px-4 py-2.5 font-semibold text-zinc-100 whitespace-nowrap ${ALIGN_CLASS[align]}`}
                  >
                    <RichMathText text={header} />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.07]">
            {block.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-white/[0.02] transition-colors">
                {row.map((cell, colIdx) => {
                  const align = block.align?.[colIdx] ?? 'left';
                  return (
                    <td
                      key={colIdx}
                      className={`px-4 py-2.5 text-zinc-200 align-top ${ALIGN_CLASS[align]}`}
                    >
                      {cell.trim().length > 0 ? (
                        <RichMathText text={cell} />
                      ) : (
                        <span className="text-zinc-500" aria-label="empty">
                          —
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

function VariationTrendGraphic({ trend }: { readonly trend: VariationTrend }) {
  if (trend === 'undef') {
    return (
      <div className="flex h-16 w-full items-center justify-center rounded bg-white/[0.04] border border-dashed border-white/[0.14]">
        <span className="text-[12px] font-mono text-zinc-400" aria-hidden="true">
          {'///'}
        </span>
        <span className="sr-only">{TREND_SR_LABEL.undef}</span>
      </div>
    );
  }
  const path =
    trend === 'up'
      ? 'M 10 46 L 62 12 M 52 12 L 62 12 L 60 22'
      : trend === 'down'
        ? 'M 10 12 L 62 46 M 60 36 L 62 46 L 52 46'
        : 'M 10 29 L 62 29 M 54 23 L 62 29 L 54 35';
  const strokeColor =
    trend === 'up' ? '#34d399' : trend === 'down' ? '#38bdf8' : '#a1a1aa';

  return (
    <div className="flex h-16 items-center justify-center px-1">
      <svg
        viewBox="0 0 72 58"
        className="h-14 w-16 shrink-0"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d={path}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span className="sr-only">{TREND_SR_LABEL[trend]}</span>
    </div>
  );
}

export function StemVariationTableBlock({
  block,
}: {
  readonly block: ValidatedVariationTableBlock;
}) {
  const layouts = resolveVariationPointLayouts(block);
  const showDerivativeRow = Boolean(
    block.derivativeLabel ||
      block.points.some((p) => p.derivativeMark && p.derivativeMark.length > 0) ||
      block.intervals.some((iv) => iv.derivativeSign !== undefined),
  );
  const derivativeHeading = block.derivativeLabel || `${block.functionLabel}'`;
  const titleLabel = block.title || `Variation table of ${block.functionLabel}`;

  return (
    <figure
      data-stem-block="variation_table_block"
      className="rounded-xl border border-white/[0.12] bg-zinc-950/90 overflow-hidden"
    >
      {block.title && (
        <figcaption className="border-b border-white/[0.08] bg-white/[0.02] px-4 py-2.5 text-[14px] font-semibold text-zinc-200">
          <RichMathText text={block.title} />
        </figcaption>
      )}
      <div
        role="region"
        tabIndex={0}
        aria-label={titleLabel}
        className="w-full overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40"
      >
        <table className="w-full min-w-max border-collapse text-[14.5px] text-zinc-100">
          <tbody>
            <tr className="border-b border-white/[0.12] bg-white/[0.03]">
              <th
                scope="row"
                className="border-r border-white/[0.12] px-4 py-2.5 text-left font-semibold text-zinc-100 whitespace-nowrap"
              >
                <RichMathText text={block.variable} />
              </th>
              {block.points.map((pt, idx) => (
                <React.Fragment key={`x-${idx}`}>
                  <td className="px-3 py-2.5 text-center font-medium text-zinc-100 whitespace-nowrap">
                    <RichMathText text={pt.x} />
                  </td>
                  {idx < block.intervals.length && (
                    <td className="px-2 py-2.5 text-center text-zinc-500" />
                  )}
                </React.Fragment>
              ))}
            </tr>

            {showDerivativeRow && (
              <tr className="border-b border-white/[0.12]">
                <th
                  scope="row"
                  className="border-r border-white/[0.12] px-4 py-2.5 text-left font-semibold text-zinc-200 whitespace-nowrap"
                >
                  <RichMathText text={derivativeHeading} />
                </th>
                {block.points.map((pt, idx) => {
                  const mark = pt.derivativeMark ?? '';
                  const interval = idx < block.intervals.length ? block.intervals[idx] : undefined;
                  return (
                    <React.Fragment key={`d-${idx}`}>
                      <td className="px-2 py-2.5 text-center font-mono text-[14px] text-zinc-200 whitespace-nowrap">
                        {mark === '||' ? (
                          <span
                            className="inline-flex h-6 items-center gap-[3px]"
                            aria-label="discontinuity"
                          >
                            <span className="h-5 w-[1.5px] bg-amber-400/90" aria-hidden="true" />
                            <span className="h-5 w-[1.5px] bg-amber-400/90" aria-hidden="true" />
                          </span>
                        ) : mark === 'undef' ? (
                          <span className="text-zinc-400 text-[12px]">undef</span>
                        ) : mark ? (
                          <span>{mark}</span>
                        ) : null}
                      </td>
                      {interval && (
                        <td className="px-3 py-2.5 text-center font-mono text-[15px] font-semibold">
                          {interval.derivativeSign === '+' ? (
                            <span className="text-emerald-400">+</span>
                          ) : interval.derivativeSign === '-' ? (
                            <span className="text-sky-400">-</span>
                          ) : interval.derivativeSign === '0' ? (
                            <span className="text-zinc-300">0</span>
                          ) : interval.derivativeSign === 'undef' ? (
                            <>
                              <span className="text-zinc-400 text-[12px]" aria-hidden="true">
                                {'///'}
                              </span>
                              <span className="sr-only">undefined</span>
                            </>
                          ) : null}
                        </td>
                      )}
                    </React.Fragment>
                  );
                })}
              </tr>
            )}

            <tr>
              <th
                scope="row"
                className="border-r border-white/[0.12] px-4 py-3 text-left font-semibold text-zinc-100 whitespace-nowrap align-middle"
              >
                <RichMathText text={block.functionLabel} />
              </th>
              {block.points.map((pt, idx) => {
                const layout = layouts[idx]!;
                const interval = idx < block.intervals.length ? block.intervals[idx] : undefined;
                return (
                  <React.Fragment key={`v-${idx}`}>
                    <td className="px-2.5 py-2 align-middle whitespace-nowrap">
                      {pt.discontinuous ? (
                        <div className="flex h-20 items-stretch justify-center gap-2">
                          {pt.leftValue && (
                            <div className={`flex ${VALIGN_CLASS[layout.leftAlign]} text-[13.5px] text-zinc-200`}>
                              <RichMathText text={pt.leftValue} />
                            </div>
                          )}
                          <div
                            className="flex items-stretch gap-[3px] py-1"
                            aria-label="discontinuity"
                          >
                            <span className="w-[1.5px] bg-amber-400/90" aria-hidden="true" />
                            <span className="w-[1.5px] bg-amber-400/90" aria-hidden="true" />
                          </div>
                          {pt.rightValue && (
                            <div className={`flex ${VALIGN_CLASS[layout.rightAlign]} text-[13.5px] text-zinc-200`}>
                              <RichMathText text={pt.rightValue} />
                            </div>
                          )}
                        </div>
                      ) : (
                        <div
                          className={`flex h-20 justify-center ${VALIGN_CLASS[layout.singleAlign]} text-[14px] text-zinc-100`}
                        >
                          {pt.value ? <RichMathText text={pt.value} /> : null}
                        </div>
                      )}
                    </td>
                    {interval && (
                      <td className="px-1 py-2 align-middle">
                        <VariationTrendGraphic trend={interval.trend} />
                      </td>
                    )}
                  </React.Fragment>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>
    </figure>
  );
}

export function StemPlotBlock({ block }: { readonly block: ValidatedPlotBlock }) {
  const rawId = useId();
  const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
  const clipId = `stem-plot-clip-${safeId}`;
  const titleId = `stem-plot-title-${safeId}`;
  const descId = `stem-plot-desc-${safeId}`;

  const vp = DEFAULT_PLOT_VIEWPORT;
  const xTicks = computeNiceTicks(block.xDomain, 5);
  const yTicks = computeNiceTicks(block.yDomain, 5);
  const hasZeroX = block.xDomain[0] <= 0 && block.xDomain[1] >= 0;
  const hasZeroY = block.yDomain[0] <= 0 && block.yDomain[1] >= 0;
  const zeroX = projectXToSvg(0, block.xDomain, vp);
  const zeroY = projectYToSvg(0, block.yDomain, vp);

  const plotTitle = block.title || `${block.yLabel} vs ${block.xLabel}`;
  const srDescription = describePlotForScreenReader(block);

  return (
    <figure
      data-stem-block="plot_block"
      className="rounded-xl border border-white/[0.12] bg-zinc-950/90 overflow-hidden"
    >
      {block.title && (
        <figcaption className="border-b border-white/[0.08] bg-white/[0.02] px-4 py-2.5 text-[14px] font-semibold text-zinc-200">
          <RichMathText text={block.title} />
        </figcaption>
      )}
      <div className="p-3 sm:p-4">
        <svg
          viewBox={`0 0 ${vp.width} ${vp.height}`}
          className="block w-full h-auto max-w-full"
          role="img"
          aria-labelledby={titleId}
          aria-describedby={descId}
        >
          <title id={titleId}>{plotTitle}</title>
          <desc id={descId}>{srDescription}</desc>
          <defs>
            <clipPath id={clipId}>
              <rect
                x={vp.padLeft}
                y={vp.padTop}
                width={vp.innerWidth}
                height={vp.innerHeight}
              />
            </clipPath>
          </defs>

          <rect
            x={vp.padLeft}
            y={vp.padTop}
            width={vp.innerWidth}
            height={vp.innerHeight}
            fill="#09090b"
            stroke="rgba(255,255,255,0.14)"
            strokeWidth="1"
          />

          {xTicks.map((tick, idx) => {
            const sx = projectXToSvg(tick, block.xDomain, vp);
            return (
              <g key={`xt-${idx}`}>
                <line
                  x1={sx}
                  y1={vp.padTop}
                  x2={sx}
                  y2={vp.padTop + vp.innerHeight}
                  stroke="rgba(255,255,255,0.08)"
                  strokeWidth="1"
                />
                <text
                  x={sx}
                  y={vp.padTop + vp.innerHeight + 16}
                  textAnchor="middle"
                  fill="#a1a1aa"
                  fontSize="11"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {formatPlotNumber(tick)}
                </text>
              </g>
            );
          })}

          {yTicks.map((tick, idx) => {
            const sy = projectYToSvg(tick, block.yDomain, vp);
            return (
              <g key={`yt-${idx}`}>
                <line
                  x1={vp.padLeft}
                  y1={sy}
                  x2={vp.padLeft + vp.innerWidth}
                  y2={sy}
                  stroke="rgba(255,255,255,0.08)"
                  strokeWidth="1"
                />
                <text
                  x={vp.padLeft - 8}
                  y={sy + 4}
                  textAnchor="end"
                  fill="#a1a1aa"
                  fontSize="11"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {formatPlotNumber(tick)}
                </text>
              </g>
            );
          })}

          {hasZeroX && (
            <line
              x1={zeroX}
              y1={vp.padTop}
              x2={zeroX}
              y2={vp.padTop + vp.innerHeight}
              stroke="rgba(255,255,255,0.34)"
              strokeWidth="1.25"
            />
          )}
          {hasZeroY && (
            <line
              x1={vp.padLeft}
              y1={zeroY}
              x2={vp.padLeft + vp.innerWidth}
              y2={zeroY}
              stroke="rgba(255,255,255,0.34)"
              strokeWidth="1.25"
            />
          )}

          <g clipPath={`url(#${clipId})`}>
            {block.annotations?.map((ann, idx) => {
              if (ann.kind === 'vertical_asymptote' && ann.x !== undefined) {
                if (ann.x < block.xDomain[0] || ann.x > block.xDomain[1]) return null;
                const sx = projectXToSvg(ann.x, block.xDomain, vp);
                const anchorEnd = sx > vp.padLeft + vp.innerWidth * 0.72;
                return (
                  <g key={`va-${idx}`}>
                    <line
                      x1={sx}
                      y1={vp.padTop}
                      x2={sx}
                      y2={vp.padTop + vp.innerHeight}
                      stroke="#f59e0b"
                      strokeWidth="1.4"
                      strokeDasharray="5 4"
                    />
                    <text
                      x={anchorEnd ? sx - 6 : sx + 6}
                      y={vp.padTop + 14}
                      textAnchor={anchorEnd ? 'end' : 'start'}
                      fill="#fcd34d"
                      fontSize="10.5"
                    >
                      {ann.label}
                    </text>
                  </g>
                );
              }
              if (ann.kind === 'horizontal_asymptote' && ann.y !== undefined) {
                if (ann.y < block.yDomain[0] || ann.y > block.yDomain[1]) return null;
                const sy = projectYToSvg(ann.y, block.yDomain, vp);
                return (
                  <g key={`ha-${idx}`}>
                    <line
                      x1={vp.padLeft}
                      y1={sy}
                      x2={vp.padLeft + vp.innerWidth}
                      y2={sy}
                      stroke="#f59e0b"
                      strokeWidth="1.4"
                      strokeDasharray="5 4"
                    />
                    <text
                      x={vp.padLeft + vp.innerWidth - 6}
                      y={Math.max(vp.padTop + 12, sy - 5)}
                      textAnchor="end"
                      fill="#fcd34d"
                      fontSize="10.5"
                    >
                      {ann.label}
                    </text>
                  </g>
                );
              }
              return null;
            })}

            {block.series.map((series, sIdx) => {
              const tone: PlotSeriesTone = series.tone ?? (sIdx === 0 ? 'primary' : sIdx === 1 ? 'secondary' : sIdx === 2 ? 'accent' : 'muted');
              const stroke = SERIES_STROKE[tone];
              const paths = buildPlotSeriesPathCommands(series, block.xDomain, block.yDomain, vp);
              return (
                <g key={`series-${sIdx}`}>
                  {paths.map((d, segIdx) => (
                    <path
                      key={segIdx}
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={series.style === 'dashed' ? '6 4' : undefined}
                    />
                  ))}
                </g>
              );
            })}

            {block.annotations?.map((ann, idx) => {
              if (ann.kind !== 'point' || ann.x === undefined || ann.y === undefined) return null;
              if (
                ann.x < block.xDomain[0] ||
                ann.x > block.xDomain[1] ||
                ann.y < block.yDomain[0] ||
                ann.y > block.yDomain[1]
              ) {
                return null;
              }
              const cx = projectXToSvg(ann.x, block.xDomain, vp);
              const cy = projectYToSvg(ann.y, block.yDomain, vp);
              const anchorEnd = cx > vp.padLeft + vp.innerWidth * 0.72;
              return (
                <g key={`pt-${idx}`}>
                  <circle cx={cx} cy={cy} r="4.2" fill="#f4f4f5" stroke="#09090b" strokeWidth="1.8" />
                  <text
                    x={anchorEnd ? cx - 8 : cx + 8}
                    y={Math.max(vp.padTop + 13, cy - 7)}
                    textAnchor={anchorEnd ? 'end' : 'start'}
                    fill="#f4f4f5"
                    fontSize="11"
                    fontWeight="600"
                  >
                    {ann.label}
                  </text>
                </g>
              );
            })}
          </g>

          <text
            x={vp.padLeft + vp.innerWidth / 2}
            y={vp.height - 8}
            textAnchor="middle"
            fill="#d4d4d8"
            fontSize="12"
            fontWeight="600"
          >
            {block.xLabel}
          </text>
          <text
            x={16}
            y={vp.padTop + vp.innerHeight / 2}
            textAnchor="middle"
            fill="#d4d4d8"
            fontSize="12"
            fontWeight="600"
            transform={`rotate(-90 16 ${vp.padTop + vp.innerHeight / 2})`}
          >
            {block.yLabel}
          </text>
        </svg>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-white/[0.08] pt-2.5 text-[13px] text-zinc-300">
          {block.series.map((series, sIdx) => {
            const tone: PlotSeriesTone =
              series.tone ?? (sIdx === 0 ? 'primary' : sIdx === 1 ? 'secondary' : sIdx === 2 ? 'accent' : 'muted');
            return (
              <div key={sIdx} className="inline-flex items-center gap-2">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-full ${SERIES_DOT_CLASS[tone]}`}
                  aria-hidden="true"
                />
                <span>
                  <RichMathText text={series.label} />
                </span>
                {series.style === 'dashed' && (
                  <span className="text-[11px] font-mono text-zinc-400">(dashed)</span>
                )}
              </div>
            );
          })}
        </div>

        <details className="mt-2.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[13px] text-zinc-300">
          <summary className="cursor-pointer select-none font-medium text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 rounded">
            View plotted coordinates &amp; key features
          </summary>
          <div className="mt-2 space-y-2 text-[12.5px]">
            <p className="text-zinc-400">
              Domain: {block.xLabel} ∈ [{formatPlotNumber(block.xDomain[0])}, {formatPlotNumber(block.xDomain[1])}] ·{' '}
              {block.yLabel} ∈ [{formatPlotNumber(block.yDomain[0])}, {formatPlotNumber(block.yDomain[1])}]
            </p>
            {block.annotations && block.annotations.length > 0 && (
              <ul className="list-disc pl-5 space-y-0.5 text-zinc-200">
                {block.annotations.map((ann, idx) => (
                  <li key={idx}>
                    {ann.label}
                    {ann.kind === 'point' && ann.x !== undefined && ann.y !== undefined
                      ? ` (${formatPlotNumber(ann.x)}, ${formatPlotNumber(ann.y)})`
                      : ann.kind === 'vertical_asymptote' && ann.x !== undefined
                        ? ` (x = ${formatPlotNumber(ann.x)})`
                        : ann.kind === 'horizontal_asymptote' && ann.y !== undefined
                          ? ` (y = ${formatPlotNumber(ann.y)})`
                          : ''}
                  </li>
                ))}
              </ul>
            )}
            <div className="space-y-1">
              {block.series.map((s, sIdx) => {
                const finitePts = s.points.filter((p): p is readonly [number, number] => p !== null);
                const sample =
                  finitePts.length <= 6
                    ? finitePts
                    : [
                        finitePts[0]!,
                        finitePts[Math.floor(finitePts.length * 0.25)]!,
                        finitePts[Math.floor(finitePts.length * 0.5)]!,
                        finitePts[Math.floor(finitePts.length * 0.75)]!,
                        finitePts[finitePts.length - 1]!,
                      ];
                return (
                  <p key={sIdx} className="font-mono text-[12px] text-zinc-300 break-words">
                    <span className="font-sans font-semibold text-zinc-100">{s.label}:</span>{' '}
                    {sample.map(([x, y]) => `(${formatPlotNumber(x)}, ${formatPlotNumber(y)})`).join(', ')}
                    {finitePts.length > 6 ? ` (${finitePts.length} total points)` : ''}
                  </p>
                );
              })}
            </div>
          </div>
        </details>
      </div>
    </figure>
  );
}
