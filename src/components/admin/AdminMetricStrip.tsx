'use client';

import { CircleAlert } from 'lucide-react';

export type AdminLayoutVariant = 'editorial' | 'split' | 'topnav';

export interface AdminMetricItem {
  readonly label: string;
  readonly value: string;
  readonly note?: string;
  readonly help?: string;
  readonly tone?: 'neutral' | 'green' | 'yellow' | 'red';
  readonly onClick?: () => void;
}

interface AdminMetricStripProps {
  readonly variant?: AdminLayoutVariant;
  readonly items: readonly AdminMetricItem[];
  readonly showVariantPicker?: boolean;
  readonly title?: string;
}

export function AdminMetricStrip({
  items,
  title,
}: AdminMetricStripProps) {
  const toneValueClass = (tone?: AdminMetricItem['tone']) => {
    if (tone === 'green') return 'text-emerald-400';
    if (tone === 'yellow') return 'text-amber-400';
    if (tone === 'red') return 'text-red-400';
    return 'text-white';
  };

  const gridColsClass =
    items.length === 3
      ? 'grid-cols-1 sm:grid-cols-3'
      : items.length === 5
        ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5'
        : items.length === 6
          ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
          : 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4';

  return (
    <div className="space-y-3.5">
      {title && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[26px] font-extrabold text-white tracking-[-0.025em] leading-tight">
            {title}
          </h2>
        </div>
      )}

      {/* Locked Unified Hairline Ledger */}
      <div
        className={`grid ${gridColsClass} rounded-2xl border border-white/[0.08] divide-y sm:divide-y-0 sm:divide-x divide-white/[0.07] bg-[#060609] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-visible`}
      >
        {items.map((item, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === items.length - 1;
          const tooltipText =
            item.help ??
            (item.note
              ? `${item.label} currently reads ${item.value} (${item.note}).`
              : `Current live reading for ${item.label}.`);
          const cellRadiusClass = isFirst
            ? 'rounded-t-2xl sm:rounded-tr-none xl:rounded-l-2xl'
            : isLast
              ? 'rounded-b-2xl sm:rounded-bl-none xl:rounded-r-2xl'
              : '';
          const tooltipAlignClass = isFirst ? 'left-0' : 'right-0';

          return (
            <div
              key={item.label}
              className={`relative hover:z-30 focus-within:z-30 px-4 2xl:px-6 py-7 sm:py-8 min-h-[178px] flex flex-col justify-between gap-4 transition-colors ${cellRadiusClass} ${
                item.onClick ? 'hover:bg-white/[0.04]' : ''
              }`}
            >
              {/* Full-cell click surface (keeps HTML valid without nesting buttons) */}
              {item.onClick && (
                <button
                  type="button"
                  onClick={item.onClick}
                  aria-label={`Open ${item.label}`}
                  className={`absolute inset-0 z-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40 ${cellRadiusClass}`}
                />
              )}

              {/* Top-Right Corner "!" Info Tooltip Trigger */}
              <div
                className="absolute top-6 right-2.5 z-20 group/tip"
                onClick={e => e.stopPropagation()}
              >
                <button
                  type="button"
                  aria-label={`About ${item.label}`}
                  className="w-6 h-6 rounded-full flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.10] focus-visible:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 transition-colors cursor-help"
                >
                  <CircleAlert className="w-[17px] h-[17px]" strokeWidth={2.1} />
                </button>

                {/* Hover / Focus Explanation Popover */}
                <div
                  role="tooltip"
                  className={`pointer-events-none invisible opacity-0 translate-y-1 group-hover/tip:visible group-hover/tip:opacity-100 group-hover/tip:translate-y-0 group-focus-within/tip:visible group-focus-within/tip:opacity-100 group-focus-within/tip:translate-y-0 transition-all duration-150 ease-out absolute top-full mt-2 ${tooltipAlignClass} z-50 w-[256px] rounded-xl border border-white/[0.16] bg-[#0b0b10] p-3.5 shadow-[0_20px_48px_rgba(0,0,0,0.95)]`}
                >
                  <div className="text-[14.5px] font-extrabold text-white leading-snug mb-1">
                    {item.label}
                  </div>
                  <p className="text-[14px] font-medium text-zinc-200 leading-relaxed">
                    {tooltipText}
                  </p>
                </div>
              </div>

              {/* Clear Larger Extra-Bold Single-Line Label */}
              <div className="relative z-10 pointer-events-none pr-6 text-[18px] font-extrabold text-white tracking-[-0.025em] leading-snug whitespace-nowrap">
                {item.label}
              </div>

              {/* Primary Display Metric Value */}
              <div
                className={`relative z-10 pointer-events-none text-[40px] sm:text-[44px] font-extrabold tracking-[-0.03em] tabular-nums leading-[1.05] ${toneValueClass(item.tone)}`}
              >
                {item.value}
              </div>

              {/* High-Contrast Plain-Language Sub-Label */}
              {item.note && (
                <div className="relative z-10 pointer-events-none text-[15.5px] font-semibold text-zinc-100 leading-snug">
                  {item.note}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
