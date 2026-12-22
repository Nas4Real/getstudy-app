'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import { AdminMetricStrip, type AdminMetricItem } from './AdminMetricStrip';

export type AnalyticsRouteView = 'growth' | 'learning' | 'forecast';

interface AdminAnalyticsPagesClientProps {
  readonly view: AnalyticsRouteView;
}

const GROWTH_DATA = {
  '7d': {
    signups: '48',
    dau: '142',
    questions: '418',
    retention: '78%',
    bars: [
      { label: 'Mon', value: 52, pct: 62 },
      { label: 'Tue', value: 64, pct: 74 },
      { label: 'Wed', value: 58, pct: 68 },
      { label: 'Thu', value: 74, pct: 86 },
      { label: 'Fri', value: 81, pct: 92 },
      { label: 'Sat', value: 68, pct: 78 },
      { label: 'Sun', value: 88, pct: 100 },
    ],
  },
  '30d': {
    signups: '194',
    dau: '384',
    questions: '1,640',
    retention: '74%',
    bars: [
      { label: 'Week 1', value: 210, pct: 52 },
      { label: 'Week 2', value: 280, pct: 66 },
      { label: 'Week 3', value: 340, pct: 81 },
      { label: 'Week 4', value: 420, pct: 100 },
    ],
  },
  '90d': {
    signups: '542',
    dau: '612',
    questions: '5,290',
    retention: '71%',
    bars: [
      { label: 'Oct', value: 310, pct: 46 },
      { label: 'Nov', value: 495, pct: 74 },
      { label: 'Dec', value: 670, pct: 100 },
    ],
  },
} as const;

const FUNNEL_STEPS = [
  { step: 'Signed Up', count: 194, pct: 100 },
  { step: 'Completed Onboarding', count: 163, pct: 84 },
  { step: 'Uploaded 1st Course PDF', count: 132, pct: 68 },
  { step: 'Asked 1st AI Question', count: 114, pct: 59 },
  { step: 'Upgraded to Paid Plan', count: 29, pct: 15 },
] as const;

const AT_RISK_SUBSCRIBERS = [
  { id: 'usr-3', name: 'Omar Trabelsi', plan: 'Pro ($16)', inactiveDays: 19, reason: 'No sessions since midterms' },
  { id: 'usr-4', name: 'Sarra Haddad', plan: 'Starter ($9)', inactiveDays: 15, reason: 'Uploaded 1 PDF, 0 AI chats' },
] as const;

const MODULE_ADOPTION = [
  { name: 'AI Study Assistant', share: 84, totals: '1,640 turns / 30d', tone: 'green' as const },
  { name: 'Documents & PDF OCR', share: 76, totals: '412 indexed PDFs', tone: 'green' as const },
  { name: 'Flashcards & SRS', share: 62, totals: '8,410 cards reviewed', tone: 'green' as const },
  { name: 'Tasks & Exam Planner', share: 58, totals: '2,950 tasks done', tone: 'yellow' as const },
  { name: 'Study Calendar', share: 41, totals: '174 upcoming exams', tone: 'yellow' as const },
  { name: 'AI Workspace Actions', share: 28, totals: '74% confirmed · 26% canceled', tone: 'yellow' as const },
] as const;

const EXAM_FORECAST = [
  { window: 'Next 7 Days', exams: 18, multiplier: '1.4x', projectedTurns: '620', workersNeeded: '2 PDF · 1 AI', status: 'Normal', tone: 'green' as const },
  { window: 'Days 8 – 14', exams: 64, multiplier: '4.8x', projectedTurns: '2,150', workersNeeded: '4 PDF · 2 AI', status: 'High Load', tone: 'yellow' as const },
  { window: 'Days 15 – 30', exams: 92, multiplier: '8.2x', projectedTurns: '4,800', workersNeeded: '6 PDF · 3 AI', status: 'Peak Alert', tone: 'red' as const },
] as const;

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

interface LiveAnalyticsSnapshot {
  readonly live: boolean;
  readonly growth?: { readonly totalUsers: number; readonly newSignups: number };
  readonly learning?: {
    readonly documentsTotal: number;
    readonly flashcardsTotal: number;
    readonly reviewsInWindow: number;
    readonly tasksCompleted: number;
    readonly proposalsConfirmed: number;
    readonly proposalsCancelled: number;
  };
  readonly examForecast?: {
    readonly next7Days: number;
    readonly days8To14: number;
    readonly days15To30: number;
    readonly totalNext30Days: number;
  };
}

export function AdminAnalyticsPagesClient({ view }: AdminAnalyticsPagesClientProps) {
  const [timeframe, setTimeframe] = useState<'7d' | '30d' | '90d'>('30d');
  const [liveSnapshot, setLiveSnapshot] = useState<LiveAnalyticsSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const days = timeframe === '7d' ? 7 : timeframe === '90d' ? 90 : 30;
    fetch(`/api/admin/analytics?days=${days}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: LiveAnalyticsSnapshot | null) => {
        if (!active || !data || !data.live) return;
        setLiveSnapshot(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [timeframe]);

  // ==================== VIEW 1: GROWTH & RETENTION (/admin/analytics) ====================
  if (view === 'growth') {
    const d = GROWTH_DATA[timeframe];
    const kpis: readonly AdminMetricItem[] = [
      {
        label: 'New Signups',
        value: liveSnapshot?.growth ? String(liveSnapshot.growth.newSignups) : d.signups,
        note: liveSnapshot?.growth ? `${liveSnapshot.growth.totalUsers} total accounts` : `Last ${timeframe}`,
        tone: 'green',
      },
      { label: 'Active Students', value: d.dau, note: 'Unique sessions', tone: 'green' },
      { label: 'AI Questions', value: d.questions, note: 'Answered turns', tone: 'neutral' },
      { label: 'Week-4 Retention', value: d.retention, note: '2 paid users at risk', tone: 'yellow' },
    ];

    const width = 620;
    const height = 210;
    const padX = 38;
    const padTop = 34;
    const padBottom = 34;
    const usableW = width - padX * 2;
    const usableH = height - padTop - padBottom;
    const denom = Math.max(1, d.bars.length - 1);
    const pts = d.bars.map((b, i) => ({
      ...b,
      x: padX + (i / denom) * usableW,
      y: padTop + usableH - (b.pct / 100) * usableH,
    }));
    const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const areaPath = `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${(height - padBottom).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(height - padBottom).toFixed(1)} Z`;

    return (
      <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
        <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <div>
            <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
              Growth &amp; Retention
            </h1>
            <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
              Signups, onboarding conversion, retention, and at-risk accounts.
            </p>
          </div>
          <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#07070A] p-1 gap-1 shrink-0">
            {(['7d', '30d', '90d'] as const).map(tf => (
              <button
                key={tf}
                type="button"
                onClick={() => setTimeframe(tf)}
                className={`px-4 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer transition-colors ${
                  timeframe === tf ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                }`}
              >
                {tf === '7d' ? '7 Days' : tf === '30d' ? '30 Days' : '90 Days'}
              </button>
            ))}
          </div>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
          <div className="mx-auto w-full max-w-[1440px] space-y-9">
            <AdminMetricStrip items={kpis} title="Growth Summary" />

            <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
              <section className="xl:col-span-7 space-y-4">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>Student Activity Trend</h2>
                  <span className="text-[16px] font-bold font-num text-zinc-300">Last {timeframe}</span>
                </div>

                <div className={`${CARD_CLS} p-7`}>
                  <svg
                    viewBox={`0 0 ${width} ${height}`}
                    className="w-full h-[250px] overflow-visible"
                    role="img"
                    aria-label={`Student activity line chart for ${timeframe}`}
                  >
                    <defs>
                      <linearGradient id="gs-activity-fill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#34d399" stopOpacity="0.25" />
                        <stop offset="100%" stopColor="#34d399" stopOpacity="0.0" />
                      </linearGradient>
                    </defs>
                    {[0, 0.5, 1].map(t => {
                      const gy = padTop + usableH * (1 - t);
                      return (
                        <line
                          key={t}
                          x1={padX}
                          x2={width - padX}
                          y1={gy}
                          y2={gy}
                          stroke="rgba(255,255,255,0.10)"
                          strokeDasharray="4 4"
                        />
                      );
                    })}
                    <path d={areaPath} fill="url(#gs-activity-fill)" />
                    <path
                      d={linePath}
                      fill="none"
                      stroke="#34d399"
                      strokeWidth="3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {pts.map(p => (
                      <g key={p.label}>
                        <circle cx={p.x} cy={p.y} r="5.5" fill="#000000" stroke="#ffffff" strokeWidth="2.5" />
                        <text
                          x={p.x}
                          y={p.y - 13}
                          textAnchor="middle"
                          fill="#ffffff"
                          fontSize="14.5"
                          fontWeight="800"
                        >
                          {p.value}
                        </text>
                        <text
                          x={p.x}
                          y={height - 8}
                          textAnchor="middle"
                          fill="#d4d4d8"
                          fontSize="14"
                          fontWeight="700"
                        >
                          {p.label}
                        </text>
                      </g>
                    ))}
                  </svg>
                </div>
              </section>

              <section className="xl:col-span-5 space-y-4">
                <h2 className={SECTION_HEADING_CLS}>Onboarding Funnel</h2>

                <div className={`${CARD_CLS} p-7 space-y-5`}>
                  {FUNNEL_STEPS.map(f => (
                    <div key={f.step} className="space-y-2">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="text-[16.5px] font-extrabold text-white">{f.step}</span>
                        <span className="font-num text-[16px] font-extrabold text-zinc-200">
                          {f.count} <span className={f.pct <= 20 ? 'text-amber-400' : 'text-zinc-300'}>({f.pct}%)</span>
                        </span>
                      </div>
                      <div className="h-2.5 w-full rounded-full bg-white/[0.10] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${f.pct <= 20 ? 'bg-amber-400' : 'bg-white'}`}
                          style={{ width: `${f.pct}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </div>

            {/* At-Risk Paid Subscribers */}
            <section className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className={SECTION_HEADING_CLS}>At-Risk Paid Subscribers</h2>
                <span className="text-[16.5px] font-extrabold font-num text-amber-400">
                  {AT_RISK_SUBSCRIBERS.length} inactive 14d+
                </span>
              </div>

              <div className={CARD_CLS}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                        <th className="py-4 px-6">Student</th>
                        <th className="py-4 px-4">Plan</th>
                        <th className="py-4 px-4">Inactive</th>
                        <th className="py-4 px-4">Signal</th>
                        <th className="py-4 px-6 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.08]">
                      {AT_RISK_SUBSCRIBERS.map(r => (
                        <tr key={r.id} className="hover:bg-white/[0.03] transition-colors">
                          <td className="py-5 px-6 text-[17.5px] font-extrabold text-white">{r.name}</td>
                          <td className="py-5 px-4 text-[16px] font-bold text-zinc-200">{r.plan}</td>
                          <td className="py-5 px-4 font-num text-[16.5px] font-extrabold text-amber-400 whitespace-nowrap">
                            {r.inactiveDays} days
                          </td>
                          <td className="py-5 px-4 text-[15.5px] font-medium text-zinc-200">{r.reason}</td>
                          <td className="py-5 px-6 text-right whitespace-nowrap">
                            <Link
                              href="/admin/users"
                              className="inline-flex items-center gap-1.5 h-10 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-white transition-colors"
                            >
                              <span>Open User</span>
                              <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    );
  }

  // ==================== VIEW 2: LEARNING & USAGE (/admin/analytics/learning) ====================
  if (view === 'learning') {
    const liveLearning = liveSnapshot?.learning;
    const totalProposals = (liveLearning?.proposalsConfirmed ?? 0) + (liveLearning?.proposalsCancelled ?? 0);
    const confirmedPct =
      totalProposals > 0 ? Math.round(((liveLearning?.proposalsConfirmed ?? 0) / totalProposals) * 100) : null;
    const kpis: readonly AdminMetricItem[] = [
      {
        label: 'Indexed PDFs',
        value: liveLearning ? liveLearning.documentsTotal.toLocaleString() : '412',
        note: liveLearning ? 'Live library count' : '89% native · 11% OCR',
        tone: 'green',
      },
      {
        label: 'Flashcards Reviewed',
        value: liveLearning ? liveLearning.reviewsInWindow.toLocaleString() : '8,410',
        note: liveLearning ? `${liveLearning.flashcardsTotal.toLocaleString()} cards total` : 'Last 30 days',
        tone: 'green',
      },
      { label: 'Verified First-Pass', value: '91.4%', note: '8.6% auto-repaired', tone: 'green' },
      {
        label: 'AI Actions Confirmed',
        value: confirmedPct !== null ? `${confirmedPct}%` : '74%',
        note:
          confirmedPct !== null
            ? `${100 - confirmedPct}% canceled (${totalProposals} total)`
            : '26% canceled by user',
        tone: 'yellow',
      },
    ];

    return (
      <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
        <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Learning &amp; Usage
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Module adoption, document OCR volume, and flashcard engagement.
          </p>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
          <div className="mx-auto w-full max-w-[1440px] space-y-9">
            <AdminMetricStrip items={kpis} title="Study Activity Totals" />

            <section className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className={SECTION_HEADING_CLS}>Module Adoption &amp; Volume</h2>
                <span className="text-[15.5px] font-semibold text-zinc-300">Share of active students (30d)</span>
              </div>

              <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                {MODULE_ADOPTION.map(m => (
                  <div key={m.name} className="px-7 py-5 space-y-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-3">
                      <div className="flex flex-wrap items-baseline gap-3">
                        <span className="text-[18.5px] font-extrabold text-white">{m.name}</span>
                        <span className="font-num text-[15.5px] font-semibold text-zinc-300">{m.totals}</span>
                      </div>
                      <span
                        className={`font-num text-[22px] font-extrabold ${
                          m.tone === 'green' ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {m.share}%
                      </span>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-white/[0.10] overflow-hidden">
                      <div
                        className={`h-full rounded-full ${m.tone === 'green' ? 'bg-emerald-400' : 'bg-amber-400'}`}
                        style={{ width: `${m.share}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      </div>
    );
  }

  // ==================== VIEW 3: EXAM DEMAND & CAPACITY (/admin/analytics/forecast) ====================
  const liveExams = liveSnapshot?.examForecast;
  const forecastKpis: readonly AdminMetricItem[] = [
    {
      label: 'Exams (Next 30d)',
      value: liveExams ? String(liveExams.totalNext30Days) : '174',
      note: liveExams ? 'Live student calendars' : 'Student calendars',
      tone: 'yellow',
    },
    { label: 'Peak Multiplier', value: '8.2x', note: 'Expected Days 15–30', tone: 'red' },
    { label: 'Projected AI Turns', value: '7,570', note: 'Next 30 days', tone: 'neutral' },
    { label: 'Recommended Fleet', value: '6 PDF · 3 AI', note: 'Scale before Day 14', tone: 'yellow' },
  ];

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Exam Demand &amp; Capacity
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Upcoming exam clusters, projected load multipliers, and worker targets.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Link
            href="/admin/workers"
            className="inline-flex items-center h-11 rounded-xl border border-white/[0.16] bg-[#07070A] hover:bg-white/[0.08] px-5 text-[15px] font-extrabold text-white transition-colors"
          >
            Open Workers
          </Link>
          <Link
            href="/admin/business/spend"
            className="inline-flex items-center h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black transition-colors"
          >
            Adjust Budget Cap
          </Link>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px] space-y-9">
          <AdminMetricStrip items={forecastKpis} title="30-Day Capacity Headroom" />

          {/* 3-Column Exam Surge Ledger */}
          <section className="space-y-4">
            <h2 className={SECTION_HEADING_CLS}>Exam Traffic Windows</h2>

            <div className={`${CARD_CLS} grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-white/[0.08]`}>
              {EXAM_FORECAST.map(w => (
                <div key={w.window} className="p-7 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[18px] font-extrabold text-white">{w.window}</span>
                    <span
                      className={`text-[15px] font-extrabold ${
                        w.tone === 'red'
                          ? 'text-red-400'
                          : w.tone === 'yellow'
                            ? 'text-amber-400'
                            : 'text-emerald-400'
                      }`}
                    >
                      {w.status}
                    </span>
                  </div>
                  <div
                    className={`font-num text-[44px] font-extrabold leading-none ${
                      w.tone === 'red'
                        ? 'text-red-400'
                        : w.tone === 'yellow'
                          ? 'text-amber-400'
                          : 'text-emerald-400'
                    }`}
                  >
                    {w.multiplier}
                  </div>
                  <div className="pt-3 border-t border-white/[0.08] space-y-1 font-num">
                    <div className="text-[16px] font-bold text-white">
                      {w.exams} exams · {w.projectedTurns} turns
                    </div>
                    <div className="text-[15px] font-semibold text-zinc-300">
                      Target fleet: {w.workersNeeded}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Capacity Planning Breakdown Table */}
          <section className="space-y-4">
            <h2 className={SECTION_HEADING_CLS}>Scaling Schedule</h2>

            <div className={CARD_CLS}>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                      <th className="py-4 px-6">Window</th>
                      <th className="py-4 px-4 text-right">Exams</th>
                      <th className="py-4 px-4 text-right">Projected Turns</th>
                      <th className="py-4 px-4">Target Workers</th>
                      <th className="py-4 px-6 text-right">Load Level</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.08] font-num">
                    {EXAM_FORECAST.map(w => (
                      <tr key={w.window} className="hover:bg-white/[0.02] transition-colors">
                        <td className="py-5 px-6 font-jakarta text-[17.5px] font-extrabold text-white">{w.window}</td>
                        <td className="py-5 px-4 text-right text-[17px] font-extrabold text-white">{w.exams}</td>
                        <td className="py-5 px-4 text-right text-[17px] font-bold text-zinc-200">{w.projectedTurns}</td>
                        <td className="py-5 px-4 text-[16px] font-bold text-zinc-200">{w.workersNeeded}</td>
                        <td className="py-5 px-6 text-right whitespace-nowrap">
                          <span
                            className={`text-[16.5px] font-extrabold ${
                              w.tone === 'red'
                                ? 'text-red-400'
                                : w.tone === 'yellow'
                                  ? 'text-amber-400'
                                  : 'text-emerald-400'
                            }`}
                          >
                            {w.status} ({w.multiplier})
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
