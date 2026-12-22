'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Power } from 'lucide-react';
import { AdminDropdown } from './AdminDropdown';
import { AdminMetricStrip, type AdminMetricItem } from './AdminMetricStrip';
import {
  OPERATION_BLUEPRINTS,
  PROFILE_DEFINITIONS,
  computeProfileLatencyAndCost,
  formatLatencyMs,
  type AiProfileId,
} from './aiStudioV83Helpers';
import {
  formatExactDisplayUsd,
  type AdminOverviewPayload,
  type StudioRevisionItem,
  type StudioUncertainAttemptItem,
} from './aiStudioTypes';

interface AdminOverviewPageClientProps {
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
}

function formatCompactUsd(micro: bigint): string {
  if (micro <= 0n) return '$0.00';
  const val = Number(micro) / 1_000_000;
  return val >= 0.01 ? `$${val.toFixed(2)}` : `$${val.toFixed(4)}`;
}

export function AdminOverviewPageClient({
  overview,
  revisions,
  uncertainAttempts,
}: AdminOverviewPageClientProps) {
  const router = useRouter();
  const [chartProfile, setChartProfile] = useState<AiProfileId>('affordable');
  const [chartMetric, setChartMetric] = useState<'latency' | 'cost'>('latency');
  const [hoveredStageId, setHoveredStageId] = useState<string | null>(null);

  const externalBlocked = overview.emergencyControls.some(
    c => (c.controlKey === 'global_ai_disabled' || c.controlKey === 'external_inference_disabled') && c.disabled,
  );
  const ingestionBlocked = overview.emergencyControls.some(
    c => c.controlKey === 'ingestion_disabled' && c.disabled,
  );
  const approvedEndpoints = overview.endpoints.filter(e => e.approvalStatus === 'approved');
  const liveControlsCount = overview.emergencyControls.filter(c => !c.disabled).length;
  const powerState: 'live' | 'partial' | 'paused' = externalBlocked
    ? 'paused'
    : ingestionBlocked
      ? 'partial'
      : 'live';

  const chartMetrics = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[chartProfile].allowedFeatures)),
    [chartProfile],
  );

  const stageRows = useMemo(() => {
    const raw = chartMetrics.perStage.map(s => {
      const totalInStage = OPERATION_BLUEPRINTS.filter(op => op.stageId === s.stageId).length;
      const val = chartMetric === 'latency' ? s.latencyMs : Number(s.microUsd);
      return {
        id: s.stageId,
        title: s.title,
        activeCount: s.activeCount,
        totalCount: totalInStage || s.activeCount,
        val,
        latencyText: formatLatencyMs(s.latencyMs),
        costText: formatCompactUsd(s.microUsd),
        valueText: chartMetric === 'latency' ? formatLatencyMs(s.latencyMs) : formatCompactUsd(s.microUsd),
        secondaryValueText: chartMetric === 'latency' ? formatCompactUsd(s.microUsd) : formatLatencyMs(s.latencyMs),
      };
    });
    const totalVal = Math.max(1, raw.reduce((acc, r) => acc + r.val, 0));
    const maxVal = Math.max(0, ...raw.map(r => r.val));
    const bottleneckId = raw.find(r => r.val === maxVal && maxVal > 0)?.id ?? null;
    return raw.map((r, index) => ({
      ...r,
      stepNumber: index + 1,
      sharePct: Math.round((r.val / totalVal) * 100),
      isBottleneck: r.id === bottleneckId,
    }));
  }, [chartMetrics, chartMetric]);

  const spentDisplay = formatExactDisplayUsd(overview.budget.totalExposureMicroUsd);
  const capDisplay = overview.budget.policyConfigured
    ? formatExactDisplayUsd(overview.budget.globalCapMicroUsd)
    : '$0.00';

  const attentionItems = useMemo(() => {
    const items: {
      id: string;
      shortTitle: string;
      shortNote: string;
      severity: 'red' | 'yellow';
      href: string;
      cta: string;
    }[] = [];
    if (externalBlocked) {
      items.push({
        id: 'ai-off',
        shortTitle: 'External AI is off',
        shortNote: 'Free $0 local search only',
        severity: 'red',
        href: '/admin/safety',
        cta: 'Open Switches',
      });
    }
    if (uncertainAttempts.length > 0) {
      items.push({
        id: 'settlements',
        shortTitle: `${uncertainAttempts.length} pending settlement(s)`,
        shortNote: 'Holding monthly budget slots',
        severity: 'yellow',
        href: '/admin/business/spend',
        cta: 'Reconcile',
      });
    }
    items.push({
      id: 'worker-stale',
      shortTitle: 'Math worker offline (94s)',
      shortNote: 'Math checks paused',
      severity: 'red',
      href: '/admin/workers',
      cta: 'Inspect Workers',
    });
    items.push({
      id: 'exam-peak',
      shortTitle: 'Exam peak in 15–30 days (8.2×)',
      shortNote: '92 exams scheduled',
      severity: 'yellow',
      href: '/admin/analytics/forecast',
      cta: 'View Forecast',
    });
    if (approvedEndpoints.length === 0) {
      items.push({
        id: 'no-models',
        shortTitle: 'No AI models approved',
        shortNote: 'Approve a model to enable live AI',
        severity: 'yellow',
        href: '/admin/ai/models',
        cta: 'Add Model',
      });
    }
    return items;
  }, [externalBlocked, uncertainAttempts.length, approvedEndpoints.length]);

  const criticalItems = attentionItems.filter(i => i.severity === 'red');
  const warningItems = attentionItems.filter(i => i.severity !== 'red');

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'AI Power',
      value: powerState === 'paused' ? 'Off' : powerState === 'partial' ? 'Partial' : 'On',
      note: `${liveControlsCount} of ${overview.emergencyControls.length} switches on`,
      help: 'Shows whether students can currently use external AI models. When Off, GetStudy stays in free $0 local search mode.',
      tone: powerState === 'paused' ? 'red' : powerState === 'partial' ? 'yellow' : 'green',
      onClick: () => router.push('/admin/safety'),
    },
    {
      label: 'Workers Online',
      value: '4 / 5',
      note: '1 active · 1 offline',
      help: 'Background workers handling PDF indexing, OCR, and math verification right now. An offline worker means that check is paused.',
      tone: 'red',
      onClick: () => router.push('/admin/workers'),
    },
    {
      label: 'Monthly Spend',
      value: spentDisplay,
      note: `Monthly limit: ${capDisplay}`,
      help: 'Total AI model spend used this billing month compared against your hard monthly budget limit.',
      tone: 'neutral',
      onClick: () => router.push('/admin/business/spend'),
    },
    {
      label: 'Turn Speed',
      value: formatLatencyMs(chartMetrics.totalLatencyMs),
      note: '0.42s first token',
      help: 'Estimated full reply time per student question, plus how quickly the first words begin streaming.',
      tone: 'green',
      onClick: () => router.push('/admin/ai/traces'),
    },
    {
      label: 'Approved Models',
      value: String(approvedEndpoints.length),
      note: `${revisions.length} live releases`,
      help: 'External AI model endpoints reviewed and approved for live student routing, alongside your saved configuration releases.',
      tone: approvedEndpoints.length === 0 ? 'yellow' : 'green',
      onClick: () => router.push('/admin/ai/models'),
    },
  ];

  const examWindows = [
    { window: 'Next 7 Days', exams: 18, multiplier: '1.4×', level: 'Normal load', tone: 'green' as const },
    { window: 'Days 8 – 14', exams: 64, multiplier: '4.8×', level: 'High load', tone: 'yellow' as const },
    { window: 'Days 15 – 30', exams: 92, multiplier: '8.2×', level: 'Peak load', tone: 'red' as const },
  ];

  const blockCls =
    'rounded-2xl border border-white/[0.08] bg-[#060609] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

  const neutralBarShades = [
    'bg-white',
    'bg-zinc-300',
    'bg-zinc-400',
    'bg-zinc-500',
    'bg-zinc-600',
  ];

  const getSegmentColor = (idx: number, isBottleneck: boolean) =>
    isBottleneck ? 'bg-red-400' : neutralBarShades[idx % neutralBarShades.length];

  const toneText = (tone: 'green' | 'yellow' | 'red') =>
    tone === 'red' ? 'text-red-400' : tone === 'yellow' ? 'text-amber-400' : 'text-emerald-400';

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden" data-testid="ai-studio-v83-policy-panel">
      {/* Pinned Edge-to-Edge Top Header Bar */}
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Overview
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            System pulse, active blockers, AI pipeline speed, and exam traffic forecast.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Link
            href="/admin/workers"
            className="rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] px-5 py-2.5 text-[15px] font-bold text-white transition-colors"
          >
            Live Workers
          </Link>
          <Link
            href="/admin/safety"
            className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-[15px] font-bold text-black transition-colors"
          >
            <Power className="w-4 h-4" />
            <span>{powerState === 'paused' ? 'Turn On AI' : 'Power Controls'}</span>
          </Link>
        </div>
      </header>

      {/* Scrollable Overview Body */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px] space-y-10">
          {/* 1. LIVE SYSTEM PULSE (Locked Hairline Ledger) */}
          <AdminMetricStrip items={kpiItems} title="Live System Pulse" />

          {/* 2. NEEDS ATTENTION (Locked Split Variant) */}
          <section className="space-y-3.5">
            <div className="flex items-baseline gap-3">
              <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                Needs Attention
              </h2>
              <span className="text-[20px] font-bold text-zinc-300 tabular-nums">
                {attentionItems.length}
              </span>
            </div>

            <div className={blockCls}>
              {attentionItems.length === 0 ? (
                <div className="px-6 py-8 text-[16px] font-medium text-zinc-200">
                  All clear — no active blockers or warnings.
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-white/[0.08]">
                  {[
                    {
                      title: 'Critical',
                      items: criticalItems,
                      toneCls: 'text-red-400',
                      actionToneCls: 'text-red-400 group-hover:text-red-300',
                    },
                    {
                      title: 'Warnings',
                      items: warningItems,
                      toneCls: 'text-amber-400',
                      actionToneCls: 'text-amber-400 group-hover:text-amber-300',
                    },
                  ].map(col => (
                    <div key={col.title} className="flex flex-col">
                      <div className="px-6 py-4 border-b border-white/[0.08] bg-[#040406] flex items-center justify-between">
                        <span className={`text-[19px] font-extrabold tracking-[-0.015em] ${col.toneCls}`}>
                          {col.title}
                        </span>
                        <span className={`text-[18px] font-extrabold tabular-nums ${col.toneCls}`}>
                          {col.items.length}
                        </span>
                      </div>
                      <div className="divide-y divide-white/[0.07] flex-1">
                        {col.items.length === 0 ? (
                          <div className="px-6 py-6 text-[16px] font-medium text-zinc-200">
                            None right now.
                          </div>
                        ) : (
                          col.items.map(item => (
                            <Link
                              key={item.id}
                              href={item.href}
                              className="group px-6 py-5 flex items-center justify-between gap-4 hover:bg-white/[0.03] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40"
                            >
                              <div className="min-w-0">
                                <div className="text-[19.5px] font-extrabold text-white tracking-[-0.02em] leading-snug">
                                  {item.shortTitle}
                                </div>
                                <div className="text-[16px] font-medium text-zinc-100 mt-1.5 leading-snug">
                                  {item.shortNote}
                                </div>
                              </div>
                              <span
                                className={`inline-flex items-center gap-1.5 text-[16px] font-bold shrink-0 whitespace-nowrap transition-colors ${col.actionToneCls}`}
                              >
                                <span>{item.cta}</span>
                                <ArrowUpRight className="w-[18px] h-[18px] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                              </span>
                            </Link>
                          ))
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* 3. AI PIPELINE (Locked Dropdown Controls + Columns with Plain Step Numbers & Red Bottleneck) */}
          <section className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-baseline gap-x-5 gap-y-2">
                <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                  AI Pipeline
                </h2>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 tabular-nums">
                  <span className="text-[19px] font-extrabold text-emerald-400">
                    {formatLatencyMs(chartMetrics.totalLatencyMs)}
                  </span>
                  <span className="text-[16px] font-semibold text-zinc-200">avg reply</span>
                  <span className="text-white/30 font-bold" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-[19px] font-extrabold text-amber-400">
                    {formatCompactUsd(chartMetrics.totalMicroUsd)}
                  </span>
                  <span className="text-[16px] font-semibold text-zinc-200">per question</span>
                </div>
              </div>

              <Link
                href="/admin/ai"
                className="inline-flex items-center gap-1.5 text-[16px] font-bold text-white hover:text-zinc-200 transition-colors whitespace-nowrap"
              >
                <span>Configure stages</span>
                <ArrowUpRight className="w-[18px] h-[18px]" />
              </Link>
            </div>

            <div
              className="rounded-2xl border border-white/[0.08] bg-[#060609] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-visible"
              onMouseLeave={() => setHoveredStageId(null)}
            >
              {/* Locked Clean Labeled Dropdowns Controls Bar */}
              <div className="rounded-t-2xl px-6 py-4 border-b border-white/[0.08] bg-[#040406] flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-6">
                  <div className="flex items-center gap-3">
                    <span className="text-[17px] font-extrabold text-white tracking-[-0.015em]">
                      Metric
                    </span>
                    <AdminDropdown
                      ariaLabel="Select pipeline metric"
                      value={chartMetric}
                      onChange={v => setChartMetric(v === 'cost' ? 'cost' : 'latency')}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[200px]"
                      options={[
                        { value: 'latency', label: 'Speed', meta: 'ms' },
                        { value: 'cost', label: 'Cost', meta: 'USD' },
                      ]}
                    />
                  </div>

                  <div className="flex items-center gap-3">
                    <span className="text-[17px] font-extrabold text-white tracking-[-0.015em]">
                      Profile
                    </span>
                    <AdminDropdown
                      ariaLabel="Select AI profile"
                      value={chartProfile}
                      onChange={v => {
                        if (v === 'lean' || v === 'affordable' || v === 'premium') {
                          setChartProfile(v);
                        }
                      }}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[230px]"
                      options={[
                        { value: 'lean', label: 'Lean', meta: 'Fastest' },
                        { value: 'affordable', label: 'Affordable', meta: 'Balanced' },
                        { value: 'premium', label: 'Premium', meta: 'Deepest' },
                      ]}
                    />
                  </div>
                </div>

                <div className="flex items-baseline gap-2.5 tabular-nums">
                  <span className="text-[16px] font-semibold text-zinc-200">
                    Total {chartMetric === 'latency' ? 'reply time' : 'turn cost'}:
                  </span>
                  <span
                    className={`text-[21px] font-extrabold ${
                      chartMetric === 'latency' ? 'text-emerald-400' : 'text-amber-400'
                    }`}
                  >
                    {chartMetric === 'latency'
                      ? formatLatencyMs(chartMetrics.totalLatencyMs)
                      : formatCompactUsd(chartMetrics.totalMicroUsd)}
                  </span>
                </div>
              </div>

              {/* Proportional Split Bar */}
              <div className="px-6 py-5 border-b border-white/[0.07]">
                <div className="h-4 w-full rounded-full overflow-hidden flex gap-1 bg-white/[0.06]">
                  {stageRows.map((row, idx) => {
                    const isDimmed = hoveredStageId !== null && hoveredStageId !== row.id;
                    return (
                      <div
                        key={row.id}
                        onMouseEnter={() => setHoveredStageId(row.id)}
                        style={{ width: `${Math.max(4, row.sharePct)}%` }}
                        className={`h-full first:rounded-l-full last:rounded-r-full transition-opacity duration-150 ${getSegmentColor(idx, row.isBottleneck)} ${
                          isDimmed ? 'opacity-25' : 'opacity-100'
                        }`}
                        title={`Step ${row.stepNumber} · ${row.title}: ${row.valueText} (${row.sharePct}%)`}
                      />
                    );
                  })}
                </div>
              </div>

              {/* LOCKED COLUMNS BODY WITH PLAIN STEP NUMBERS (1. – 5.) & RED BOTTLENECK HIGHLIGHT */}
              <div className="hidden sm:grid sm:grid-cols-[minmax(0,1fr)_130px_90px_110px] items-center gap-4 px-6 py-3 border-b border-white/[0.07] bg-[#040406] text-[14px] font-bold text-zinc-300">
                <span>Step</span>
                <span className="text-right">Active</span>
                <span className="text-right">Share</span>
                <span className="text-right">{chartMetric === 'latency' ? 'Time' : 'Cost'}</span>
              </div>
              <div className="divide-y divide-white/[0.07]">
                {stageRows.map(row => {
                  const highlighted = hoveredStageId === row.id;
                  return (
                    <Link
                      key={row.id}
                      href="/admin/ai"
                      onMouseEnter={() => setHoveredStageId(row.id)}
                      className={`group px-6 py-5 last:rounded-b-2xl flex flex-wrap sm:grid sm:grid-cols-[minmax(0,1fr)_130px_90px_110px] items-center justify-between gap-4 transition-colors ${
                        highlighted ? 'bg-white/[0.045]' : 'hover:bg-white/[0.03]'
                      }`}
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <span
                          className={`w-6 text-[18px] font-extrabold tabular-nums shrink-0 ${
                            row.isBottleneck ? 'text-red-400' : 'text-zinc-400'
                          }`}
                        >
                          {row.stepNumber}.
                        </span>

                        <span className="text-[19px] font-extrabold text-white tracking-[-0.015em] truncate">
                          {row.title}
                        </span>
                      </div>

                      <span className="text-[16px] font-bold text-emerald-400 tabular-nums sm:text-right whitespace-nowrap">
                        {row.activeCount}/{row.totalCount} active
                      </span>
                      <span className="text-[16.5px] font-bold text-zinc-200 tabular-nums sm:text-right">
                        {row.sharePct}%
                      </span>
                      <span
                        className={`text-[20px] font-extrabold tabular-nums sm:text-right ${
                          row.isBottleneck ? 'text-red-400' : 'text-white'
                        }`}
                      >
                        {row.valueText}
                      </span>
                    </Link>
                  );
                })}
              </div>
            </div>
          </section>

          {/* 4. EXAM FORECAST (Locked Full-Width 3-Cell Ledger — Enlarged Elements & Typography) */}
          <section className="space-y-3.5">
            <div className="flex flex-wrap items-baseline justify-between gap-4">
              <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                Exam Forecast
              </h2>
              <Link
                href="/admin/analytics/forecast"
                className="inline-flex items-center gap-1.5 text-[16px] font-bold text-white hover:text-zinc-200 transition-colors"
              >
                <span>Full capacity forecast</span>
                <ArrowUpRight className="w-[18px] h-[18px]" />
              </Link>
            </div>

            <div className={blockCls}>
              <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                {examWindows.map(row => (
                  <Link
                    key={row.window}
                    href="/admin/analytics/forecast"
                    className="px-7 py-8 min-h-[192px] flex flex-col justify-between gap-4 hover:bg-white/[0.03] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40"
                  >
                    <div className="text-[20px] font-extrabold text-white tracking-[-0.02em] leading-snug">
                      {row.window}
                    </div>
                    <div
                      className={`text-[46px] sm:text-[50px] font-extrabold tracking-[-0.03em] tabular-nums leading-none ${toneText(row.tone)}`}
                    >
                      {row.multiplier}
                    </div>
                    <div className="text-[17px] font-semibold text-zinc-100 tabular-nums leading-snug">
                      {row.exams} exams · {row.level}
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
