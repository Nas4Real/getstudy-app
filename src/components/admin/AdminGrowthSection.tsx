'use client';

import { useMemo } from 'react';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';

interface AdminGrowthSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly timeframe: '7d' | '30d' | '90d';
  readonly onChangeTimeframe: (next: '7d' | '30d' | '90d') => void;
}

const DATA = {
  '7d': {
    dau: '142',
    questions: '418',
    flashcards: '1,920',
    tasks: '684',
    bars: [
      { label: 'Mon', pct: 62 },
      { label: 'Tue', pct: 74 },
      { label: 'Wed', pct: 68 },
      { label: 'Thu', pct: 86 },
      { label: 'Fri', pct: 92 },
      { label: 'Sat', pct: 78 },
      { label: 'Sun', pct: 100 },
    ],
  },
  '30d': {
    dau: '384',
    questions: '1,640',
    flashcards: '8,410',
    tasks: '2,950',
    bars: [
      { label: 'Week 1', pct: 52 },
      { label: 'Week 2', pct: 66 },
      { label: 'Week 3', pct: 81 },
      { label: 'Week 4', pct: 100 },
    ],
  },
  '90d': {
    dau: '612',
    questions: '5,290',
    flashcards: '24,800',
    tasks: '9,140',
    bars: [
      { label: 'Oct', pct: 46 },
      { label: 'Nov', pct: 74 },
      { label: 'Dec', pct: 100 },
    ],
  },
} as const;

const ADOPTION = [
  { name: 'AI Tutor & STEM Solver', share: 84, status: 'Primary' },
  { name: 'Course PDFs & OCR Search', share: 76, status: 'Growing' },
  { name: 'Flashcards', share: 62, status: 'Steady' },
  { name: 'Tasks & Exam Planner', share: 58, status: 'Steady' },
  { name: 'Study Calendar', share: 41, status: 'Optional' },
] as const;

export function AdminGrowthSection({ variant, timeframe, onChangeTimeframe }: AdminGrowthSectionProps) {
  const d = useMemo(() => DATA[timeframe], [timeframe]);

  const kpiItems: readonly AdminMetricItem[] = [
    { label: 'Active Students', value: d.dau, tone: 'green' },
    { label: 'AI Questions', value: d.questions },
    { label: 'Flashcards Reviewed', value: d.flashcards },
    { label: 'Tasks Completed', value: d.tasks },
  ];

  const cardCls =
    variant === 'editorial'
      ? 'border-t border-white/[0.12] pt-6 space-y-5'
      : 'rounded-2xl border border-white/[0.12] bg-[#050507] p-7 space-y-5';

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="text-[22px] font-bold text-white">Student Activity &amp; Feature Usage</h2>
        <div className="inline-flex rounded-full border border-white/[0.14] bg-[#050507] p-1 gap-1">
          {(['7d', '30d', '90d'] as const).map(tf => (
            <button
              key={tf}
              type="button"
              onClick={() => onChangeTimeframe(tf)}
              className={`rounded-full px-4 py-2 text-[14.5px] font-bold cursor-pointer ${
                timeframe === tf ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              {tf === '7d' ? '7 Days' : tf === '30d' ? '30 Days' : '90 Days'}
            </button>
          ))}
        </div>
      </div>

      <AdminMetricStrip variant={variant} items={kpiItems} />

      <div className={variant === 'editorial' ? 'space-y-10' : 'grid grid-cols-1 xl:grid-cols-12 gap-7 items-start'}>
        <section className={variant === 'editorial' ? cardCls : `xl:col-span-7 ${cardCls}`}>
          <h3 className="text-[20px] font-bold text-white">Activity Trend</h3>
          <div className="flex items-end justify-around gap-5 h-[220px] pt-6 border-t border-white/[0.08]">
            {d.bars.map(b => (
              <div key={b.label} className="flex-1 h-full flex flex-col items-center justify-end gap-3">
                <div className="w-full max-w-[64px] flex-1 flex items-end">
                  <div style={{ height: `${b.pct}%` }} className="w-full rounded-t-xl bg-white" />
                </div>
                <span className="text-[14.5px] font-semibold text-zinc-300">{b.label}</span>
              </div>
            ))}
          </div>
        </section>

        <section className={variant === 'editorial' ? cardCls : `xl:col-span-5 ${cardCls}`}>
          <h3 className="text-[20px] font-bold text-white">Feature Adoption</h3>
          <div className="overflow-x-auto border-y border-white/[0.10]">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] text-[14px] font-semibold text-zinc-400">
                  <th className="py-3.5 pr-3">Feature</th>
                  <th className="py-3.5 px-3 text-right">Active Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.08] text-[15.5px]">
                {ADOPTION.map(f => (
                  <tr key={f.name}>
                    <td className="py-3.5 pr-3 font-semibold text-zinc-100">{f.name}</td>
                    <td className="py-3.5 px-3 text-right font-bold text-white tabular-nums">{f.share}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="pt-3 grid grid-cols-2 gap-4">
            <div>
              <div className="text-[14.5px] text-zinc-400">Verified First-Pass</div>
              <div className="text-[28px] font-bold text-emerald-400 tabular-nums mt-1">91.4%</div>
            </div>
            <div>
              <div className="text-[14.5px] text-zinc-400">Auto-Repaired</div>
              <div className="text-[28px] font-bold text-white tabular-nums mt-1">8.6%</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
