'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Play, Search, X } from 'lucide-react';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import { AdminDropdown } from './AdminDropdown';
import {
  AI_PROFILE_IDS,
  PROFILE_DEFINITIONS,
  computeProfileLatencyAndCost,
  formatLatencyMs,
  formatMicroUsdBigInt,
  type AiProfileId,
} from './aiStudioV83Helpers';

interface TraceStage {
  readonly stage: string;
  readonly ms: number;
  readonly tokens: number;
  readonly cost: string;
  readonly status: 'ok' | 'repaired' | 'failed';
}

interface SampleRunTrace {
  readonly runId: string;
  readonly student: string;
  readonly promptPreview: string;
  readonly profile: AiProfileId;
  readonly ttftMs: number;
  readonly totalMs: number;
  readonly tokPerSec: number;
  readonly outcome: 'Verified' | 'Repaired' | 'Failed';
  readonly cost: string;
  readonly stages: readonly TraceStage[];
}

const SAMPLE_TRACES: readonly SampleRunTrace[] = [
  {
    runId: 'run-8841',
    student: 'Lina Ben Ali',
    promptPreview: "Solve differential equation y'' + 4y = cos(2x) with y(0)=1",
    profile: 'affordable',
    ttftMs: 420,
    totalMs: 2890,
    tokPerSec: 68,
    outcome: 'Verified',
    cost: '$0.001420',
    stages: [
      { stage: 'Understand Request', ms: 210, tokens: 180, cost: '$0.000000', status: 'ok' },
      { stage: 'Read & Search Courses', ms: 460, tokens: 640, cost: '$0.000110', status: 'ok' },
      { stage: 'Solver (Qwen4 35B)', ms: 1120, tokens: 1450, cost: '$0.000840', status: 'ok' },
      { stage: 'Independent V2 Critic + SymPy', ms: 920, tokens: 780, cost: '$0.000470', status: 'ok' },
      { stage: 'Format & Citations', ms: 180, tokens: 0, cost: '$0.000000', status: 'ok' },
    ],
  },
  {
    runId: 'run-8839',
    student: 'Youssef Mansour',
    promptPreview: 'Explain Theorem 3.2 from Linear Algebra Ch3 PDF p.14',
    profile: 'lean',
    ttftMs: 180,
    totalMs: 690,
    tokPerSec: 0,
    outcome: 'Verified',
    cost: '$0.000000',
    stages: [
      { stage: 'Understand Request', ms: 160, tokens: 0, cost: '$0.000000', status: 'ok' },
      { stage: 'Local Hybrid Search', ms: 410, tokens: 0, cost: '$0.000000', status: 'ok' },
      { stage: 'Verified Excerpt Grounding', ms: 120, tokens: 0, cost: '$0.000000', status: 'ok' },
    ],
  },
  {
    runId: 'run-8834',
    student: 'Omar Trabelsi',
    promptPreview: 'Verify integral from handwritten scan page 9',
    profile: 'premium',
    ttftMs: 690,
    totalMs: 4120,
    tokPerSec: 52,
    outcome: 'Failed',
    cost: '$0.002100',
    stages: [
      { stage: 'Understand Request', ms: 240, tokens: 210, cost: '$0.000000', status: 'ok' },
      { stage: 'Vision OCR Read', ms: 1680, tokens: 1200, cost: '$0.000950', status: 'ok' },
      { stage: 'Context Fit Preflight', ms: 40, tokens: 0, cost: '$0.000000', status: 'failed' },
    ],
  },
];

const FAILURE_CLUSTERS: readonly {
  readonly code: string;
  readonly label: string;
  readonly count24h: number;
  readonly severity: 'red' | 'neutral';
}[] = [
  { code: 'checker_context_exceeded', label: 'Critic context preflight overflow', count24h: 3, severity: 'red' },
  { code: 'ocr_unreadable', label: 'Low-DPI handwritten scan unreadable', count24h: 2, severity: 'red' },
  { code: 'sandbox_timeout', label: 'Scientific sandbox >3s timeout', count24h: 1, severity: 'red' },
  { code: 'no_evidence', label: 'Course passage not found (safe refusal)', count24h: 4, severity: 'neutral' },
  { code: 'openrouter_429', label: 'OpenRouter rate-limited (fallback)', count24h: 0, severity: 'neutral' },
];

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

interface AdminAiTracesSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly hideHeader?: boolean;
}

export function AdminAiTracesSection({ hideHeader = false }: AdminAiTracesSectionProps) {
  const [speedProfile, setSpeedProfile] = useState<AiProfileId>('affordable');
  const [traceSearch, setTraceSearch] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'Verified' | 'Repaired' | 'Failed'>('all');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // Dry-run Policy & Prompt Playground ($0)
  const [testQuestion, setTestQuestion] = useState(
    'Solve the eigenvalues of matrix A from Ch2 TD3 and create a flashcard for the theorem.',
  );
  const [compareA, setCompareA] = useState<AiProfileId>('lean');
  const [compareB, setCompareB] = useState<AiProfileId>('affordable');
  const [simRunCount, setSimRunCount] = useState(1);

  const latencyBench = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[speedProfile].allowedFeatures)),
    [speedProfile],
  );
  const simA = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[compareA].allowedFeatures)),
    [compareA],
  );
  const simB = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[compareB].allowedFeatures)),
    [compareB],
  );

  const filteredTraces = useMemo(() => {
    const q = traceSearch.trim().toLowerCase();
    return SAMPLE_TRACES.filter(tr => {
      if (outcomeFilter !== 'all' && tr.outcome !== outcomeFilter) return false;
      if (!q) return true;
      return (
        tr.runId.toLowerCase().includes(q) ||
        tr.student.toLowerCase().includes(q) ||
        tr.promptPreview.toLowerCase().includes(q)
      );
    });
  }, [traceSearch, outcomeFilter]);

  const selectedTrace = selectedRunId
    ? (SAMPLE_TRACES.find(t => t.runId === selectedRunId) ?? null)
    : null;

  useEffect(() => {
    if (!selectedTrace) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedRunId(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [selectedTrace]);

  const slowestStageMs = Math.max(1, ...latencyBench.perStage.map(s => s.latencyMs));

  const kpiItems: readonly AdminMetricItem[] = [
    { label: 'Avg TTFT', value: '420ms', note: 'Time to first token', tone: 'green' },
    { label: 'Stream Speed', value: '68 tok/s', note: 'Affordable profile', tone: 'neutral' },
    {
      label: 'Avg Turn Speed',
      value: formatLatencyMs(latencyBench.totalLatencyMs),
      note: PROFILE_DEFINITIONS[speedProfile].label.replace(' (Local-First)', ''),
      tone: 'neutral',
    },
    { label: 'V2 Verify Pass', value: '94.2%', note: '3 preflight blocks', tone: 'green' },
  ];

  const body = (
    <div className="space-y-9">
      <AdminMetricStrip items={kpiItems} title="Trace Metrics" />

      {/* Row 1: Speed by AI Layer + Failure Clusters */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
        <section className="xl:col-span-7 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h2 className={SECTION_HEADING_CLS}>Speed &amp; Cost by Stage</h2>
            <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
              {(['lean', 'affordable', 'premium'] as const).map(pid => (
                <button
                  key={pid}
                  type="button"
                  onClick={() => setSpeedProfile(pid)}
                  className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold capitalize cursor-pointer transition-colors ${
                    speedProfile === pid ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  {pid}
                </button>
              ))}
            </div>
          </div>

          <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
            {latencyBench.perStage.map(st => {
              const pct =
                latencyBench.totalLatencyMs > 0
                  ? Math.max(6, Math.round((st.latencyMs / latencyBench.totalLatencyMs) * 100))
                  : 0;
              const isSlowest = st.latencyMs === slowestStageMs && st.latencyMs > 0;
              const p95 = Math.round(st.latencyMs * 1.45);
              return (
                <div key={st.stageId} className="px-7 py-5 space-y-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-3">
                    <span className="text-[18px] font-extrabold text-white">{st.title}</span>
                    <div className="flex items-baseline gap-3 font-num">
                      <span className={`text-[18px] font-extrabold ${isSlowest ? 'text-red-400' : 'text-white'}`}>
                        {formatLatencyMs(st.latencyMs)}
                      </span>
                      <span className="text-[14.5px] font-bold text-zinc-300">
                        P95 {formatLatencyMs(p95)}
                      </span>
                      <span className="text-[15px] font-extrabold text-emerald-400">
                        {st.microUsd === 0n ? '$0.00' : formatMicroUsdBigInt(st.microUsd)}
                      </span>
                    </div>
                  </div>
                  <div className="h-2 w-full rounded-full bg-white/[0.10] overflow-hidden">
                    <div
                      className={`h-full rounded-full ${isSlowest ? 'bg-red-400' : 'bg-white'}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="xl:col-span-5 space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className={SECTION_HEADING_CLS}>Failure Clusters (24h)</h2>
            <span className="text-[16.5px] font-extrabold font-num text-red-400">
              {FAILURE_CLUSTERS.filter(f => f.severity === 'red').reduce((s, f) => s + f.count24h, 0)} errors
            </span>
          </div>

          <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
            {FAILURE_CLUSTERS.map(fc => (
              <div key={fc.code} className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-white/[0.02]">
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[16.5px] font-extrabold text-white">{fc.label}</div>
                  <div className="font-num text-[14px] font-semibold text-zinc-400">{fc.code}</div>
                </div>
                <span
                  className={`font-num text-[22px] font-extrabold shrink-0 ${
                    fc.count24h > 0 && fc.severity === 'red' ? 'text-red-400' : 'text-zinc-300'
                  }`}
                >
                  {fc.count24h}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Row 2: Recent AI Run Traces */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <h2 className={SECTION_HEADING_CLS}>Recent Run Traces</h2>
            <span className="text-[18px] font-bold font-num text-zinc-300">{filteredTraces.length}</span>
          </div>
          <span className="text-[15.5px] font-semibold text-zinc-300">Click any run to open waterfall</span>
        </div>

        <div className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-visible">
          <div className="rounded-t-2xl border-b border-white/[0.08] bg-[#040406] flex flex-wrap lg:flex-nowrap items-stretch">
            <div className="flex-1 min-w-[260px] flex items-center px-6 py-4 gap-3.5">
              <Search className="w-5 h-5 text-white shrink-0 pointer-events-none" />
              <input
                type="text"
                value={traceSearch}
                onChange={e => setTraceSearch(e.target.value)}
                placeholder="Search run ID, student, or prompt..."
                aria-label="Search run traces"
                className="flex-1 bg-transparent text-[17.5px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none min-w-0"
              />
              {traceSearch && (
                <button
                  type="button"
                  onClick={() => setTraceSearch('')}
                  aria-label="Clear trace search"
                  className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            <div className="border-t lg:border-t-0 lg:border-l border-white/[0.08] px-6 py-3.5 flex items-center gap-3 shrink-0">
              <span className="text-[16.5px] font-extrabold text-white">Outcome</span>
              <AdminDropdown
                ariaLabel="Filter traces by outcome"
                value={outcomeFilter}
                onChange={v => setOutcomeFilter(v as typeof outcomeFilter)}
                roundedClass="rounded-xl"
                menuMinWidthClass="min-w-[170px]"
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'Verified', label: 'Verified' },
                  { value: 'Repaired', label: 'Repaired' },
                  { value: 'Failed', label: 'Failed' },
                ]}
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                  <th className="py-4 px-6">Run &amp; Student</th>
                  <th className="py-4 px-4 text-right whitespace-nowrap">TTFT / Total</th>
                  <th className="py-4 px-4 text-right whitespace-nowrap">Cost</th>
                  <th className="py-4 px-4 whitespace-nowrap">Outcome</th>
                  <th className="py-4 px-6 text-right whitespace-nowrap">Waterfall</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.08]">
                {filteredTraces.map(tr => (
                  <tr
                    key={tr.runId}
                    onClick={() => setSelectedRunId(tr.runId)}
                    className="group hover:bg-white/[0.03] transition-colors cursor-pointer"
                  >
                    <td className="py-5 px-6">
                      <div className="text-[17.5px] font-extrabold text-white">
                        <span className="font-num">{tr.runId}</span> · {tr.student}
                      </div>
                      <div className="text-[15px] font-medium text-zinc-200 truncate max-w-xl mt-0.5">
                        {tr.promptPreview}
                      </div>
                    </td>
                    <td className="py-5 px-4 text-right font-num whitespace-nowrap">
                      <div className="text-[17px] font-extrabold text-white">
                        {(tr.totalMs / 1000).toFixed(2)}s
                      </div>
                      <div className="text-[14.5px] font-semibold text-zinc-300">TTFT {tr.ttftMs}ms</div>
                    </td>
                    <td className="py-5 px-4 text-right font-num text-[17px] font-extrabold text-white whitespace-nowrap">
                      {tr.cost}
                    </td>
                    <td className="py-5 px-4 whitespace-nowrap">
                      <span
                        className={`text-[16px] font-extrabold ${
                          tr.outcome === 'Failed'
                            ? 'text-red-400'
                            : tr.outcome === 'Repaired'
                              ? 'text-amber-400'
                              : 'text-emerald-400'
                        }`}
                      >
                        {tr.outcome}
                      </span>
                    </td>
                    <td className="py-5 px-6 text-right whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5 text-[15.5px] font-bold text-zinc-200 group-hover:text-white">
                        <span>Inspect</span>
                        <ArrowUpRight className="w-4 h-4" />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Row 3: Zero-Spend Profile Dry-Run Lab */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className={SECTION_HEADING_CLS}>Dry-Run Profile Comparison</h2>
          <span className="text-[15.5px] font-extrabold font-num text-emerald-400">
            $0 Simulation · Run #{simRunCount}
          </span>
        </div>

        <div className={CARD_CLS}>
          <div className="p-7 space-y-6">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-end">
              <div className="lg:col-span-5 space-y-2">
                <label htmlFor="playground-question" className="block text-[16px] font-extrabold text-white">
                  Test Prompt
                </label>
                <input
                  id="playground-question"
                  type="text"
                  value={testQuestion}
                  onChange={e => setTestQuestion(e.target.value)}
                  className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16px] font-semibold text-white focus:border-white/55 focus:outline-none"
                />
              </div>
              <div className="lg:col-span-2.5 lg:col-span-3 space-y-2">
                <label htmlFor="playground-prof-a" className="block text-[16px] font-extrabold text-white">
                  Profile A
                </label>
                <AdminDropdown
                  id="playground-prof-a"
                  ariaLabel="Choose Profile A"
                  value={compareA}
                  onChange={v => setCompareA(v as AiProfileId)}
                  fullWidth
                  roundedClass="rounded-xl"
                  options={AI_PROFILE_IDS.map(id => ({
                    value: id,
                    label: PROFILE_DEFINITIONS[id].label.replace(' (Local-First)', ''),
                  }))}
                />
              </div>
              <div className="lg:col-span-2 space-y-2">
                <label htmlFor="playground-prof-b" className="block text-[16px] font-extrabold text-white">
                  Profile B
                </label>
                <AdminDropdown
                  id="playground-prof-b"
                  ariaLabel="Choose Profile B"
                  value={compareB}
                  onChange={v => setCompareB(v as AiProfileId)}
                  fullWidth
                  roundedClass="rounded-xl"
                  options={AI_PROFILE_IDS.map(id => ({
                    value: id,
                    label: PROFILE_DEFINITIONS[id].label.replace(' (Local-First)', ''),
                  }))}
                />
              </div>
              <div className="lg:col-span-2">
                <button
                  type="button"
                  onClick={() => setSimRunCount(c => c + 1)}
                  className="w-full h-[52px] inline-flex items-center justify-center gap-2 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer transition-colors"
                >
                  <Play className="w-4 h-4" />
                  <span>Compare</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {[
                { id: compareA, calc: simA },
                { id: compareB, calc: simB },
              ].map((entry, idx) => {
                const def = PROFILE_DEFINITIONS[entry.id];
                return (
                  <div
                    key={`${entry.id}-${idx}`}
                    className="rounded-xl border border-white/[0.12] bg-[#040406] p-6 space-y-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[20px] font-extrabold text-white">
                        {def.label.replace(' (Local-First)', '')}
                      </span>
                      <span
                        className={`text-[15px] font-extrabold ${
                          def.allowIndependentV2Critic ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {def.allowIndependentV2Critic ? 'V2 Verified' : 'Local Only'}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-4 pt-2 border-t border-white/[0.08]">
                      <div>
                        <div className="text-[14px] font-bold text-zinc-300">Speed</div>
                        <div className="text-[22px] font-extrabold font-num text-white mt-0.5">
                          {formatLatencyMs(entry.calc.totalLatencyMs)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[14px] font-bold text-zinc-300">Cost / Turn</div>
                        <div className="text-[22px] font-extrabold font-num text-emerald-400 mt-0.5">
                          {entry.calc.totalMicroUsd === 0n ? '$0.00' : formatMicroUsdBigInt(entry.calc.totalMicroUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[14px] font-bold text-zinc-300">Ops Active</div>
                        <div className="text-[22px] font-extrabold font-num text-white mt-0.5">
                          {def.allowedFeatures.length}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Portaled Run Trace Waterfall Modal */}
      {selectedTrace &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Trace waterfall for ${selectedTrace.runId}`}
            onClick={() => setSelectedRunId(null)}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[640px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="font-num text-[22px] font-extrabold text-white leading-none">
                      {selectedTrace.runId}
                    </h3>
                    <span
                      className={`rounded-lg border px-2.5 py-0.5 text-[13.5px] font-extrabold ${
                        selectedTrace.outcome === 'Failed'
                          ? 'border-red-400/35 bg-red-500/15 text-red-300'
                          : 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                      }`}
                    >
                      {selectedTrace.outcome}
                    </span>
                  </div>
                  <div className="text-[15px] font-bold text-zinc-300">
                    {selectedTrace.student} · {selectedTrace.profile}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedRunId(null)}
                  aria-label="Close trace waterfall"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-7 space-y-5">
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="px-5 py-4 space-y-1">
                    <div className="text-[14px] font-bold text-zinc-300">Student Question</div>
                    <div className="text-[16.5px] font-bold text-white leading-snug">
                      {selectedTrace.promptPreview}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 divide-x divide-white/[0.08] text-center">
                    <div className="px-4 py-4">
                      <div className="text-[13.5px] font-bold text-zinc-300">TTFT</div>
                      <div className="text-[20px] font-extrabold font-num text-white mt-0.5">
                        {selectedTrace.ttftMs}ms
                      </div>
                    </div>
                    <div className="px-4 py-4">
                      <div className="text-[13.5px] font-bold text-zinc-300">Total Speed</div>
                      <div className="text-[20px] font-extrabold font-num text-white mt-0.5">
                        {(selectedTrace.totalMs / 1000).toFixed(2)}s
                      </div>
                    </div>
                    <div className="px-4 py-4">
                      <div className="text-[13.5px] font-bold text-zinc-300">Run Cost</div>
                      <div className="text-[20px] font-extrabold font-num text-emerald-400 mt-0.5">
                        {selectedTrace.cost}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.10] bg-[#040406] p-5 space-y-3.5">
                  <div className="text-[15.5px] font-extrabold text-white">Stage Waterfall</div>
                  {selectedTrace.stages.map(st => {
                    const pct = Math.max(8, Math.round((st.ms / Math.max(1, selectedTrace.totalMs)) * 100));
                    return (
                      <div key={st.stage} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-3 text-[15px]">
                          <span className="font-bold text-white">{st.stage}</span>
                          <span className="font-num font-bold text-zinc-200">
                            {st.ms}ms{st.tokens > 0 ? ` · ${st.tokens} tok` : ''} · {st.cost}
                          </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-white/[0.10] overflow-hidden">
                          <div
                            className={`h-full rounded-full ${st.status === 'failed' ? 'bg-red-400' : 'bg-white'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex justify-end">
                <button
                  type="button"
                  onClick={() => setSelectedRunId(null)}
                  className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );

  if (hideHeader) return body;

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            AI Traces &amp; Lab
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Turn speed, failure clusters, run waterfalls, and profile comparisons.
          </p>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px]">{body}</div>
      </div>
    </div>
  );
}
