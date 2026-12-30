'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, Copy, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import { AdminDropdown } from './AdminDropdown';
import { formatLatencyMs, formatMicroUsdBigInt } from './aiStudioV83Helpers';

interface LiveTraceStage {
  readonly stage?: string;
  readonly ms?: number | null;
  readonly ok?: boolean;
  readonly executed?: boolean;
}

interface LiveTraceAttempt {
  readonly role?: string;
  readonly endpointId?: string;
  readonly provider?: string;
  readonly modelRevision?: string;
  readonly status?: string;
  readonly httpStatus?: number | null;
  readonly finishReason?: string | null;
  readonly generationId?: string | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly settledMicroUsd?: number;
  readonly reason?: string | null;
  readonly timings?: Record<string, unknown> | null;
}

interface LiveCanaryTrace {
  readonly id: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly correlationId: string;
  readonly ownerId: string;
  readonly ownerName: string | null;
  readonly conversationId: string | null;
  readonly environment: string;
  readonly releasePosture: string;
  readonly routeEvent: string;
  readonly routeIntent: string | null;
  readonly outcome: 'ok' | 'fallback' | 'denied' | 'error';
  readonly failureCode: string | null;
  readonly routeTier: 'local' | 'affordable' | 'premium' | null;
  readonly activeProfile: string | null;
  readonly endpointId: string | null;
  readonly modelRevision: string | null;
  readonly providerName: string | null;
  readonly schemaVersion: string | null;
  readonly activeSkill: string | null;
  readonly detectedLanguage: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly cachedInputTokens: number;
  readonly settledMicroUsd: number;
  readonly totalMs: number;
  readonly promptText: string | null;
  readonly inputContext: Record<string, unknown> | null;
  readonly systemPromptMeta: Record<string, unknown> | null;
  readonly rawModelOutput: string | null;
  readonly responsePayload: unknown;
  readonly stages: readonly LiveTraceStage[];
  readonly attempts: readonly LiveTraceAttempt[];
}

interface LiveTracesApiResponse {
  readonly traces: readonly LiveCanaryTrace[];
  readonly totalCount: number;
  readonly productionPosture: string;
  readonly captureActiveInProduction: boolean;
}

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

function formatTraceTime(iso: string): string {
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat('en-GB', {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return iso;
  }
}

function prettyJson(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value ?? null, null, 2);
  } catch {
    return String(value ?? '');
  }
}

function outcomeBadgeClass(outcome: LiveCanaryTrace['outcome']): string {
  if (outcome === 'ok') return 'border-emerald-400/35 bg-emerald-400/10 text-emerald-300';
  if (outcome === 'fallback') return 'border-amber-400/35 bg-amber-400/10 text-amber-300';
  return 'border-rose-400/35 bg-rose-400/10 text-rose-300';
}

function tierBadgeClass(tier: LiveCanaryTrace['routeTier']): string {
  if (tier === 'premium') return 'border-violet-400/35 bg-violet-400/10 text-violet-300';
  if (tier === 'affordable') return 'border-sky-400/35 bg-sky-400/10 text-sky-300';
  return 'border-white/15 bg-white/[0.04] text-zinc-300';
}

interface AdminAiTracesSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly hideHeader?: boolean;
}

export function AdminAiTracesSection({ variant, hideHeader = false }: AdminAiTracesSectionProps) {
  const [traces, setTraces] = useState<readonly LiveCanaryTrace[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [productionPosture, setProductionPosture] = useState<string>('CANARY');
  const [captureActive, setCaptureActive] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [traceSearch, setTraceSearch] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'ok' | 'fallback' | 'denied' | 'error'>('all');
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadTraces = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (outcomeFilter !== 'all') params.set('outcome', outcomeFilter);
      if (traceSearch.trim().length > 0) params.set('search', traceSearch.trim().slice(0, 120));
      const res = await fetch(`/api/admin/ai/traces?${params.toString()}`, {
        method: 'GET',
        cache: 'no-store',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as LiveTracesApiResponse;
      setTraces(Array.isArray(data.traces) ? data.traces : []);
      setTotalCount(typeof data.totalCount === 'number' ? data.totalCount : 0);
      setProductionPosture(typeof data.productionPosture === 'string' ? data.productionPosture : 'UNKNOWN');
      setCaptureActive(Boolean(data.captureActiveInProduction));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load traces');
    } finally {
      setLoading(false);
    }
  }, [outcomeFilter, traceSearch]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadTraces();
    }, 180);
    return () => clearTimeout(timer);
  }, [loadTraces]);

  const handleClearTraces = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setClearing(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/ai/traces', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Owner cleared canary debug traces from /admin/ai/traces' }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      setConfirmClear(false);
      setSelectedTraceId(null);
      await loadTraces();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to clear traces');
    } finally {
      setClearing(false);
    }
  };

  const copyText = (key: string, text: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1800);
    });
  };

  const selectedTrace = selectedTraceId ? (traces.find(t => t.id === selectedTraceId) ?? null) : null;

  useEffect(() => {
    if (!selectedTrace) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedTraceId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedTrace]);

  const stats = useMemo(() => {
    let okCount = 0;
    let fallbackOrErrorCount = 0;
    let totalMicroUsd = 0n;
    let totalLatency = 0;
    const failureMap = new Map<string, number>();

    for (const tr of traces) {
      if (tr.outcome === 'ok') okCount += 1;
      else fallbackOrErrorCount += 1;
      totalMicroUsd += BigInt(Math.max(0, Math.round(tr.settledMicroUsd || 0)));
      totalLatency += tr.totalMs || 0;
      if (tr.failureCode) {
        failureMap.set(tr.failureCode, (failureMap.get(tr.failureCode) ?? 0) + 1);
      }
    }

    const failureClusters = [...failureMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    return {
      okCount,
      fallbackOrErrorCount,
      totalMicroUsd,
      avgMs: traces.length > 0 ? Math.round(totalLatency / traces.length) : 0,
      failureClusters,
    };
  }, [traces]);

  const metrics: AdminMetricItem[] = [
    {
      label: 'Captured Traces',
      value: String(totalCount),
      note: captureActive ? `CANARY capture active (${traces.length} loaded)` : `Posture: ${productionPosture}`,
    },
    {
      label: 'OK / Verified',
      value: String(stats.okCount),
      note: traces.length > 0 ? `${Math.round((stats.okCount / traces.length) * 100)}% of loaded` : 'No traces yet',
    },
    {
      label: 'Fallbacks & Errors',
      value: String(stats.fallbackOrErrorCount),
      note: stats.failureClusters[0] ? `Top: ${stats.failureClusters[0][0]}` : 'Zero failures in window',
    },
    {
      label: 'Total Spend (Loaded)',
      value: formatMicroUsdBigInt(stats.totalMicroUsd),
      note: `Avg latency: ${formatLatencyMs(stats.avgMs)}`,
    },
  ];

  return (
    <div className="space-y-8">
      {!hideHeader && (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.04] px-3 py-1 text-[12px] font-semibold tracking-wide text-zinc-200">
              <span
                className={`h-2 w-2 rounded-full ${captureActive ? 'bg-emerald-400' : 'bg-amber-400'}`}
              />
              {captureActive
                ? 'CANARY · Live Full Request & Model Trace Capture Active (Auto-shuts off on GO)'
                : `Production Posture: ${productionPosture} · Full Prompt/Output Capture Paused`}
            </div>
            <h1 className="text-[36px] font-extrabold tracking-[-0.03em] text-white leading-tight">
              Live AI Request Traces
            </h1>
            <p className="text-[15.5px] text-zinc-400 max-w-3xl">
              Inspect every CANARY test request end-to-end: exact student prompt, routing &amp; TurnPlan,
              retrieved PDF pages, model/provider, tokens, cost, raw OpenRouter output, final student response,
              and stage latencies. Auto-expires after 14 days and hard-disables on GO.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void loadTraces()}
              disabled={loading}
              className="h-10 px-4 rounded-xl border border-white/15 bg-white/[0.05] hover:bg-white/[0.1] text-[14px] font-semibold text-white inline-flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => void handleClearTraces()}
              onBlur={() => setConfirmClear(false)}
              disabled={clearing || totalCount === 0}
              className={`h-10 px-4 rounded-xl border text-[14px] font-semibold inline-flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-40 ${
                confirmClear
                  ? 'border-rose-400/60 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
                  : 'border-white/15 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.08] hover:text-white'
              }`}
            >
              <Trash2 className="w-4 h-4" />
              <span>{clearing ? 'Clearing…' : confirmClear ? 'Click again to clear all' : 'Clear Traces'}</span>
            </button>
          </div>
        </div>
      )}

      <AdminMetricStrip variant={variant} items={metrics} />

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-5 py-3.5 text-[14.5px] text-rose-200">
          Could not load live traces: {errorMsg}
        </div>
      )}

      {stats.failureClusters.length > 0 && (
        <div className={CARD_CLS}>
          <div className="px-6 py-4 border-b border-white/[0.08] flex items-center justify-between">
            <h2 className="text-[17px] font-bold text-white">Failure Code Breakdown (Loaded Traces)</h2>
            <span className="text-[13px] text-zinc-400">Click any code to filter</span>
          </div>
          <div className="p-5 flex flex-wrap gap-2.5">
            {stats.failureClusters.map(([code, count]) => (
              <button
                key={code}
                type="button"
                onClick={() => setTraceSearch(code)}
                className="px-3.5 py-2 rounded-xl border border-rose-400/30 bg-rose-500/10 hover:bg-rose-500/20 text-[13.5px] font-mono text-rose-200 inline-flex items-center gap-2 transition-colors cursor-pointer"
              >
                <span>{code}</span>
                <span className="px-1.5 py-0.5 rounded bg-rose-400/20 text-[12px] font-bold">{count}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={CARD_CLS}>
        <div className="px-6 py-5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className={SECTION_HEADING_CLS}>Captured Requests</h2>
            <p className="text-[14px] text-zinc-400 mt-1">
              Click any row to inspect full prompt, raw model JSON, response payload, and stage timings.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={traceSearch}
                onChange={e => setTraceSearch(e.target.value)}
                placeholder="Search prompt, model, route, failure, correlationId…"
                className="h-10 w-72 sm:w-80 rounded-xl border border-white/15 bg-black pl-10 pr-3.5 text-[14px] text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
              />
            </div>
            <AdminDropdown
              ariaLabel="Filter traces by outcome"
              value={outcomeFilter}
              onChange={val => setOutcomeFilter(val as typeof outcomeFilter)}
              options={[
                { value: 'all', label: 'All outcomes' },
                { value: 'ok', label: 'OK / Verified' },
                { value: 'fallback', label: 'Fallback' },
                { value: 'denied', label: 'Denied' },
                { value: 'error', label: 'Error' },
              ]}
            />
          </div>
        </div>

        {loading && traces.length === 0 ? (
          <div className="p-10 text-center text-[15px] text-zinc-400">Loading live CANARY traces…</div>
        ) : traces.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-[16px] font-semibold text-zinc-200">No traces captured yet</p>
            <p className="text-[14px] text-zinc-400">
              Send a message in the AI Assistant while Production is in CANARY and hit Refresh to see every
              request, prompt, model, token count, raw output, and response here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] text-[12px] font-bold uppercase tracking-[0.08em] text-zinc-400 bg-black/40">
                  <th className="py-3.5 px-5">Time</th>
                  <th className="py-3.5 px-4">Prompt &amp; Route</th>
                  <th className="py-3.5 px-4">Model / Tier</th>
                  <th className="py-3.5 px-4">Tokens</th>
                  <th className="py-3.5 px-4">Cost</th>
                  <th className="py-3.5 px-4">Latency</th>
                  <th className="py-3.5 px-5 text-right">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.07] text-[14px]">
                {traces.map(tr => (
                  <tr
                    key={tr.id}
                    onClick={() => setSelectedTraceId(tr.id)}
                    className="hover:bg-white/[0.04] transition-colors cursor-pointer"
                  >
                    <td className="py-3.5 px-5 whitespace-nowrap font-mono text-[12.5px] text-zinc-400">
                      <div>{formatTraceTime(tr.createdAt)}</div>
                      <div className="text-[11px] text-zinc-500">{tr.correlationId.slice(0, 8)}</div>
                    </td>
                    <td className="py-3.5 px-4 max-w-[340px]">
                      <div className="font-semibold text-white truncate">
                        {tr.promptText || '(no prompt text)'}
                      </div>
                      <div className="text-[12.5px] text-zinc-400 mt-0.5 flex items-center gap-2 truncate">
                        <span className="font-mono text-zinc-300">{tr.routeEvent}</span>
                        {tr.routeIntent && <span className="text-zinc-500">· {tr.routeIntent}</span>}
                        {tr.detectedLanguage && (
                          <span className="uppercase text-[11px] text-zinc-500">· {tr.detectedLanguage}</span>
                        )}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <div className="font-mono text-[13px] text-zinc-200">
                        {tr.modelRevision ?? (tr.routeTier === 'local' ? 'local ($0)' : '—')}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5">
                        {tr.routeTier && (
                          <span
                            className={`px-2 py-0.5 rounded-full border text-[11px] font-bold uppercase ${tierBadgeClass(tr.routeTier)}`}
                          >
                            {tr.routeTier}
                          </span>
                        )}
                        {tr.providerName && (
                          <span className="text-[11.5px] text-zinc-400">{tr.providerName}</span>
                        )}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap font-mono text-[13px] text-zinc-300">
                      {tr.inputTokens > 0 || tr.outputTokens > 0 ? (
                        <div>
                          <span>{tr.inputTokens.toLocaleString()}</span>
                          <span className="text-zinc-500"> / </span>
                          <span className="text-white font-semibold">{tr.outputTokens.toLocaleString()}</span>
                          {tr.cachedInputTokens > 0 && (
                            <div className="text-[11px] text-emerald-400">
                              cached: {tr.cachedInputTokens.toLocaleString()}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="text-zinc-500">0 / 0</span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap font-mono text-[13px] text-zinc-200">
                      {formatMicroUsdBigInt(BigInt(Math.max(0, Math.round(tr.settledMicroUsd || 0))))}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap font-mono text-[13px] text-zinc-300">
                      {formatLatencyMs(tr.totalMs)}
                    </td>
                    <td className="py-3.5 px-5 whitespace-nowrap text-right">
                      <div className="inline-flex flex-col items-end gap-1">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[12px] font-bold uppercase ${outcomeBadgeClass(tr.outcome)}`}
                        >
                          {tr.outcome}
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </span>
                        {tr.failureCode && (
                          <span className="text-[11.5px] font-mono text-rose-300">{tr.failureCode}</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedTrace &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex justify-end"
            onClick={() => setSelectedTraceId(null)}
          >
            <div
              className="w-full max-w-4xl h-full bg-[#07070A] border-l border-white/[0.14] overflow-y-auto p-6 sm:p-8 space-y-6"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4 border-b border-white/[0.1] pb-5">
                <div className="space-y-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-2.5 py-0.5 rounded-full border text-[12px] font-bold uppercase ${outcomeBadgeClass(selectedTrace.outcome)}`}
                    >
                      {selectedTrace.outcome}
                    </span>
                    {selectedTrace.failureCode && (
                      <span className="px-2.5 py-0.5 rounded-full border border-rose-400/35 bg-rose-500/15 text-[12px] font-mono text-rose-200">
                        {selectedTrace.failureCode}
                      </span>
                    )}
                    {selectedTrace.routeTier && (
                      <span
                        className={`px-2.5 py-0.5 rounded-full border text-[12px] font-bold uppercase ${tierBadgeClass(selectedTrace.routeTier)}`}
                      >
                        {selectedTrace.routeTier}
                      </span>
                    )}
                    <span className="text-[13px] font-mono text-zinc-400">
                      {formatTraceTime(selectedTrace.createdAt)}
                    </span>
                  </div>
                  <h3 className="text-[22px] font-extrabold text-white break-words">
                    {selectedTrace.routeEvent}
                    {selectedTrace.routeIntent ? ` · ${selectedTrace.routeIntent}` : ''}
                  </h3>
                  <div className="text-[12.5px] font-mono text-zinc-400 flex flex-wrap gap-x-4 gap-y-1">
                    <span>correlationId: {selectedTrace.correlationId}</span>
                    {selectedTrace.conversationId && <span>conv: {selectedTrace.conversationId}</span>}
                    <span>env: {selectedTrace.environment} ({selectedTrace.releasePosture})</span>
                    {selectedTrace.ownerName && <span>user: {selectedTrace.ownerName}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => copyText('full', prettyJson(selectedTrace))}
                    className="h-9 px-3.5 rounded-lg border border-white/15 bg-white/[0.06] hover:bg-white/[0.12] text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedKey === 'full' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                    <span>{copiedKey === 'full' ? 'Copied' : 'Copy Full JSON'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedTraceId(null)}
                    className="h-9 w-9 rounded-lg border border-white/15 bg-white/[0.04] hover:bg-white/[0.1] text-zinc-300 hover:text-white inline-flex items-center justify-center cursor-pointer"
                    aria-label="Close trace inspector"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Key telemetry strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border border-white/[0.1] bg-black p-3.5">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Model &amp; Provider</div>
                  <div className="text-[13.5px] font-mono font-semibold text-white mt-1 break-all">
                    {selectedTrace.modelRevision ?? 'local ($0)'}
                  </div>
                  <div className="text-[12px] text-zinc-400 mt-0.5">
                    {selectedTrace.providerName ?? '—'} · {selectedTrace.activeProfile ?? '—'}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.1] bg-black p-3.5">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Tokens (In / Out)</div>
                  <div className="text-[15px] font-mono font-bold text-white mt-1">
                    {selectedTrace.inputTokens.toLocaleString()} / {selectedTrace.outputTokens.toLocaleString()}
                  </div>
                  <div className="text-[12px] text-zinc-400 mt-0.5">
                    cached: {selectedTrace.cachedInputTokens} · reason: {selectedTrace.reasoningOutputTokens}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.1] bg-black p-3.5">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Settled Cost</div>
                  <div className="text-[15px] font-mono font-bold text-white mt-1">
                    {formatMicroUsdBigInt(BigInt(Math.max(0, Math.round(selectedTrace.settledMicroUsd || 0))))}
                  </div>
                  <div className="text-[12px] text-zinc-400 mt-0.5">
                    schema: {selectedTrace.schemaVersion ?? '—'} · skill: {selectedTrace.activeSkill ?? '—'}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.1] bg-black p-3.5">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Total Latency</div>
                  <div className="text-[15px] font-mono font-bold text-white mt-1">
                    {formatLatencyMs(selectedTrace.totalMs)}
                  </div>
                  <div className="text-[12px] text-zinc-400 mt-0.5">
                    lang: {selectedTrace.detectedLanguage ?? '—'} · endpoint: {selectedTrace.endpointId ?? 'local'}
                  </div>
                </div>
              </div>

              {/* Student Prompt */}
              <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">Student Prompt (Input)</h4>
                  <button
                    type="button"
                    onClick={() => copyText('prompt', selectedTrace.promptText ?? '')}
                    className="text-[12px] text-zinc-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedKey === 'prompt' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>Copy</span>
                  </button>
                </div>
                <pre className="text-[14px] text-white whitespace-pre-wrap break-words font-sans leading-relaxed">
                  {selectedTrace.promptText || '(empty)'}
                </pre>
              </div>

              {/* Raw Model Output */}
              {selectedTrace.rawModelOutput !== null && selectedTrace.rawModelOutput !== undefined && (
                <div className="rounded-xl border border-amber-400/25 bg-black p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[13px] font-bold uppercase tracking-wider text-amber-300">
                      Raw Model Output (Verbatim from OpenRouter)
                    </h4>
                    <button
                      type="button"
                      onClick={() => copyText('raw', selectedTrace.rawModelOutput ?? '')}
                      className="text-[12px] text-zinc-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      {copiedKey === 'raw' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>Copy</span>
                    </button>
                  </div>
                  <pre className="text-[12.5px] font-mono text-zinc-200 whitespace-pre-wrap break-words max-h-80 overflow-y-auto bg-[#050507] rounded-lg p-3 border border-white/[0.08]">
                    {prettyJson(selectedTrace.rawModelOutput)}
                  </pre>
                </div>
              )}

              {/* Final Student Response Payload */}
              <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">
                    Final Student Response Payload
                  </h4>
                  <button
                    type="button"
                    onClick={() => copyText('resp', prettyJson(selectedTrace.responsePayload))}
                    className="text-[12px] text-zinc-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedKey === 'resp' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>Copy</span>
                  </button>
                </div>
                <pre className="text-[12.5px] font-mono text-zinc-200 whitespace-pre-wrap break-words max-h-80 overflow-y-auto bg-[#050507] rounded-lg p-3 border border-white/[0.08]">
                  {prettyJson(selectedTrace.responsePayload)}
                </pre>
              </div>

              {/* Input Context, Routing & Retrieved Passages */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-2">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">
                    Routing, Scope &amp; Retrieved Passages
                  </h4>
                  <pre className="text-[12px] font-mono text-zinc-300 whitespace-pre-wrap break-words max-h-64 overflow-y-auto bg-[#050507] rounded-lg p-3 border border-white/[0.08]">
                    {prettyJson(selectedTrace.inputContext)}
                  </pre>
                </div>
                <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-2">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">
                    Prompt &amp; Generation Config
                  </h4>
                  <pre className="text-[12px] font-mono text-zinc-300 whitespace-pre-wrap break-words max-h-64 overflow-y-auto bg-[#050507] rounded-lg p-3 border border-white/[0.08]">
                    {prettyJson(selectedTrace.systemPromptMeta)}
                  </pre>
                </div>
              </div>

              {/* Stage Waterfall */}
              {Array.isArray(selectedTrace.stages) && selectedTrace.stages.length > 0 && (
                <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-3">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">
                    Pipeline Stage Waterfall
                  </h4>
                  <div className="space-y-2">
                    {selectedTrace.stages.map((st, idx) => {
                      const ms = typeof st.ms === 'number' ? st.ms : 0;
                      const pct =
                        selectedTrace.totalMs > 0
                          ? Math.min(100, Math.max(2, Math.round((ms / selectedTrace.totalMs) * 100)))
                          : 0;
                      return (
                        <div key={`${st.stage ?? 'stage'}-${idx}`} className="flex items-center gap-3 text-[13px]">
                          <span className="w-28 font-mono text-zinc-300 truncate">{st.stage ?? 'stage'}</span>
                          <div className="flex-1 h-2 rounded-full bg-white/[0.06] overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                st.executed === false
                                  ? 'bg-zinc-600'
                                  : st.ok === false
                                    ? 'bg-rose-400'
                                    : 'bg-sky-400'
                              }`}
                              style={{ width: `${st.executed === false ? 0 : pct}%` }}
                            />
                          </div>
                          <span className="w-20 text-right font-mono text-zinc-300">
                            {st.executed === false ? 'skipped' : `${Math.round(ms)}ms`}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Provider Attempts */}
              {Array.isArray(selectedTrace.attempts) && selectedTrace.attempts.length > 0 && (
                <div className="rounded-xl border border-white/[0.1] bg-black p-4 space-y-2">
                  <h4 className="text-[13px] font-bold uppercase tracking-wider text-zinc-300">
                    Provider Attempts ({selectedTrace.attempts.length})
                  </h4>
                  <pre className="text-[12px] font-mono text-zinc-300 whitespace-pre-wrap break-words max-h-60 overflow-y-auto bg-[#050507] rounded-lg p-3 border border-white/[0.08]">
                    {prettyJson(selectedTrace.attempts)}
                  </pre>
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
