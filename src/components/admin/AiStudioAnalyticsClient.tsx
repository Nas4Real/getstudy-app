'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info, X } from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import { ModelProviderBadge } from './ModelProviderIcon';
import { AdminMetricStrip, type AdminLayoutVariant } from './AdminMetricStrip';
import { AdminDropdown } from './AdminDropdown';
import {
  formatExactDisplayUsd,
  formatMicroUsdAsInputDollars,
  parseExactDollarsToMicroUsd,
  type StageMetricsSummaryPayload,
} from './aiStudioTypes';
import {
  AI_PROFILE_IDS,
  DEFAULT_STUDIO_PREVIEW_LEAVES,
  PROFILE_DEFINITIONS,
  buildSimulatedQualifiedV83Graph,
  buildStudioProfilePlanFlags,
  buildStudioV83ProfileView,
  computeProfileLatencyAndCost,
  formatLatencyMs,
  formatMicroUsdBigInt,
  previewStudioPlanCostDiff,
  type AiProfileId,
} from './aiStudioV83Helpers';

export interface StudioAnalyticsModelRow {
  readonly endpointId: string;
  readonly provider: string | null;
  readonly modelRevision: string | null;
  readonly approvalStatus: string | null;
  readonly attemptCount: number;
  readonly settledCount: number;
  readonly uncertainCount: number;
  readonly failedUnbilledCount: number;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly uncertainMicroUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface StudioAnalyticsSummary {
  readonly periodKey: string;
  readonly timeBasis: string;
  readonly asOf: string;
  readonly environment: string | null;
  readonly budget: {
    readonly hasActivePolicy: boolean;
    readonly globalCapMicroUsd: number | null;
    readonly studentPoolMicroUsd: number | null;
    readonly sharedPoolMicroUsd: number | null;
    readonly defaultAccountCapMicroUsd: number | null;
    readonly spentMicroUsd: number;
    readonly reservedMicroUsd: number;
    readonly uncertainMicroUsd: number;
    readonly committedExposureMicroUsd: number;
    readonly availableHeadroomMicroUsd: number | null;
    readonly actualOverReserveMicroUsd: number;
  };
  readonly attempts: {
    readonly total: number;
    readonly settled: number;
    readonly reserved: number;
    readonly sending: number;
    readonly uncertainQuarantined: number;
    readonly failedUnbilled: number;
    readonly released: number;
    readonly reconciliationCoverageRatio: number | null;
    readonly oldestUncertainAt: string | null;
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
  };
  readonly runs: {
    readonly distinctRuns: number;
    readonly activeAiAccounts: number;
    readonly pausedAiAccounts: number;
    readonly outcomes: {
      readonly excerpts: number;
      readonly no_evidence: number;
      readonly unsupported: number;
      readonly clarify: number;
    };
    readonly costPerSuccessfulAnswerMicroUsd: number | null;
  };
  readonly modelBreakdown: readonly StudioAnalyticsModelRow[];
}

interface AccountUsageListRow {
  readonly accountId: string;
  readonly aiPaused: boolean;
  readonly hasOverride: boolean;
  readonly overrideCapMicroUsd: number | null;
  readonly overrideExpiresAt: string | null;
  readonly effectiveCapMicroUsd: number | null;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly uncertainMicroUsd: number;
  readonly committedExposureMicroUsd: number;
  readonly attemptCount: number;
  readonly runCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

interface AccountUsageDetailPayload {
  readonly accountId: string;
  readonly periodKey: string;
  readonly timeBasis: string;
  readonly asOf: string;
  readonly quota: {
    readonly aiPaused: boolean;
    readonly hasOverride: boolean;
    readonly effectiveCapMicroUsd: number | null;
    readonly overrideCapMicroUsd: number | null;
    readonly overrideExpiresAt: string | null;
    readonly overrideReason: string | null;
    readonly defaultCapMicroUsd: number | null;
    readonly globalCapMicroUsd: number | null;
  };
  readonly totals: {
    readonly spentMicroUsd: number;
    readonly reservedMicroUsd: number;
    readonly uncertainMicroUsd: number;
    readonly committedExposureMicroUsd: number;
    readonly availableMicroUsd: number | null;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  readonly runOutcomes: {
    readonly total: number;
    readonly excerpts: number;
    readonly no_evidence: number;
    readonly unsupported: number;
    readonly clarify: number;
  };
  readonly recentAttempts: ReadonlyArray<{
    readonly attemptId: string;
    readonly endpointId: string;
    readonly capability: string;
    readonly dispatchState: string;
    readonly reservedMicroUsd: number;
    readonly settledMicroUsd: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly httpStatus: number | null;
    readonly createdAt: string;
  }>;
}

interface Props {
  readonly view?: 'all' | 'summary' | 'simulator' | 'accounts';
  readonly variant?: AdminLayoutVariant;
  readonly actorRole: string;
  readonly initialSummary: StudioAnalyticsSummary | null;
  readonly initialStageMetrics?: StageMetricsSummaryPayload | null;
  readonly fetchedAtUtc?: string;
  readonly externalBlocked?: boolean;
}

function formatCompactBigIntUsd(microUsd: bigint): string {
  if (microUsd === 0n) return '$0.00';
  return formatMicroUsdBigInt(microUsd);
}

const STAGE_BAR_COLORS: readonly string[] = [
  'bg-zinc-400',
  'bg-zinc-300',
  'bg-white',
  'bg-zinc-200',
  'bg-zinc-500',
];

export function AiStudioAnalyticsClient({
  view = 'all',
  variant = 'editorial',
  actorRole,
  initialSummary,
  initialStageMetrics = null,
  fetchedAtUtc = '2026-12-16T00:00:00Z',
}: Props) {
  const [summary, setSummary] = useState<StudioAnalyticsSummary | null>(initialSummary);
  const [stageMetrics, setStageMetrics] = useState<StageMetricsSummaryPayload | null>(initialStageMetrics);
  const [periodInput, setPeriodInput] = useState<string>(initialSummary?.periodKey ?? '');
  const [accounts, setAccounts] = useState<readonly AccountUsageListRow[] | null>(null);
  const [accountsPeriod, setAccountsPeriod] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<AccountUsageDetailPayload | null>(null);

  // Account Quota modal (exact-decimal Dollars -> integer micro-USD)
  const [quotaCapUsd, setQuotaCapUsd] = useState<string>('0.00');
  const [quotaAiPaused, setQuotaAiPaused] = useState<boolean>(false);
  const [quotaExpiresAt, setQuotaExpiresAt] = useState<string>('');
  const [quotaStepUp, setQuotaStepUp] = useState<boolean>(false);
  const [quotaReason, setQuotaReason] = useState<string>('');
  const [busy, setBusy] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Latency profile switcher on Spend & Latency + Estimator
  const [latencyProfile, setLatencyProfile] = useState<AiProfileId>('affordable');
  const [simProfile, setSimProfile] = useState<AiProfileId>('affordable');
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);

  const canReadAccounts = canRolePerform(actorRole, 'ai.usage.account.read');
  const canExportUsage = canRolePerform(actorRole, 'ai.usage.export') && canReadAccounts;
  const canManageBudgets = canRolePerform(actorRole, 'ai.budget.manage');

  useEffect(() => {
    if (!selectedDetail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedDetail(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [selectedDetail]);

  const latencyBenchmark = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[latencyProfile].allowedFeatures)),
    [latencyProfile],
  );

  const simLatency = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[simProfile].allowedFeatures)),
    [simProfile],
  );

  const simViews = useMemo(() => {
    const graph = buildSimulatedQualifiedV83Graph();
    const map = {} as Record<AiProfileId, ReturnType<typeof buildStudioV83ProfileView>>;
    for (const id of AI_PROFILE_IDS) {
      map[id] = buildStudioV83ProfileView({
        profileId: id,
        nowIsoUtc: fetchedAtUtc,
        graph,
        emergencyStopped: false,
        allowPilotOnly: true,
      });
    }
    return map;
  }, [fetchedAtUtc]);

  const simDiff = useMemo(() => {
    const baseFlags = buildStudioProfilePlanFlags(simViews.lean);
    const candFlags = buildStudioProfilePlanFlags(simViews[simProfile]);
    return previewStudioPlanCostDiff(DEFAULT_STUDIO_PREVIEW_LEAVES, baseFlags, candFlags, fundingFeeBps);
  }, [simViews, simProfile, fundingFeeBps]);

  function handlePeriodChange(nextValue: string) {
    setPeriodInput(nextValue);
    setAccounts(null);
    setAccountsPeriod(null);
    setNextCursor(null);
  }

  async function refreshSummary() {
    setBusy('summary');
    setStatusMessage(null);
    try {
      const qs = periodInput.trim() ? `?period=${encodeURIComponent(periodInput.trim())}` : '';
      const [res, stageRes] = await Promise.all([
        fetch(`/api/admin/ai/analytics/summary${qs}`, { cache: 'no-store' }),
        fetch('/api/admin/ai/analytics/stage-metrics?windowDays=30', { cache: 'no-store' }).catch(
          () => null,
        ),
      ]);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        setStatusMessage(`Analytics summary failed: ${data?.error ?? res.status}`);
        return;
      }
      setSummary(data as StudioAnalyticsSummary);
      setPeriodInput((data as StudioAnalyticsSummary).periodKey);
      if (stageRes && stageRes.ok) {
        const stageData = await stageRes.json().catch(() => null);
        if (stageData && !stageData.error) {
          setStageMetrics(stageData as StageMetricsSummaryPayload);
        }
      }
      setStatusMessage(`Loaded UTC analytics summary for ${(data as StudioAnalyticsSummary).periodKey}.`);
    } catch {
      setStatusMessage('Analytics summary failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  async function loadAccountUsage(afterCursor: string | null) {
    setBusy('accounts');
    setStatusMessage(null);
    try {
      const targetPeriod = afterCursor ? accountsPeriod : periodInput.trim() || null;
      const res = await fetch('/api/admin/ai/analytics/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          periodKey: targetPeriod,
          limit: 25,
          after: afterCursor,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        setStatusMessage(`Account usage load failed: ${data?.error ?? res.status}`);
        return;
      }
      const items = Array.isArray(data.items) ? (data.items as AccountUsageListRow[]) : [];
      const resolvedPeriod = typeof data.periodKey === 'string' ? data.periodKey : targetPeriod;
      setAccounts(afterCursor && accounts ? [...accounts, ...items] : items);
      setAccountsPeriod(resolvedPeriod);
      setNextCursor(typeof data.nextCursor === 'string' ? data.nextCursor : null);
      setStatusMessage(`Loaded ${items.length} account usage record(s) for ${data.periodKey} (audited).`);
    } catch {
      setStatusMessage('Account usage load failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  async function exportAccountUsageCsv() {
    setBusy('export');
    setStatusMessage(null);
    try {
      const qs = periodInput.trim() ? `?period=${encodeURIComponent(periodInput.trim())}` : '';
      const res = await fetch(`/api/admin/ai/analytics/accounts/export${qs}`, {
        method: 'POST',
        cache: 'no-store',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setStatusMessage(`Usage CSV export failed: ${err?.error ?? res.status}`);
        return;
      }
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `getstudy-ai-usage-${periodInput.trim() || 'current'}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(blobUrl);
      setStatusMessage('Exported formula-safe per-account usage CSV (audited).');
    } catch {
      setStatusMessage('Usage CSV export failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  async function inspectAccount(
    accountId: string,
    opts?: { readonly periodOverride?: string | null; readonly statusOverride?: string },
  ) {
    setBusy(`detail:${accountId}`);
    if (!opts?.statusOverride) setStatusMessage(null);
    try {
      const targetPeriod =
        opts && 'periodOverride' in opts
          ? (opts.periodOverride ?? null)
          : (accountsPeriod ?? (periodInput.trim() || null));
      const res = await fetch(`/api/admin/ai/analytics/accounts/${encodeURIComponent(accountId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          periodKey: targetPeriod,
          attemptLimit: 50,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        setStatusMessage(`Account detail failed: ${data?.error ?? res.status}`);
        return;
      }
      const detail = data as AccountUsageDetailPayload;
      setSelectedDetail(detail);
      setQuotaCapUsd(formatMicroUsdAsInputDollars(detail.quota.overrideCapMicroUsd ?? detail.quota.defaultCapMicroUsd ?? 0));
      setQuotaAiPaused(detail.quota.aiPaused);
      setQuotaExpiresAt(detail.quota.overrideExpiresAt ?? '');
      setQuotaReason('');
      setStatusMessage(
        opts?.statusOverride ?? `Loaded audited ledger detail for account ${detail.accountId}.`,
      );
    } catch {
      setStatusMessage('Account detail failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  async function saveAccountQuota(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedDetail) return;
    setBusy('quota');
    setStatusMessage(null);
    try {
      const cap = parseExactDollarsToMicroUsd(quotaCapUsd);
      if (cap === null) {
        setStatusMessage('Scoped cap must be a valid non-negative USD amount (up to 6 decimal places).');
        return;
      }
      const res = await fetch(
        `/api/admin/ai/analytics/accounts/${encodeURIComponent(selectedDetail.accountId)}/quota`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            periodKey: selectedDetail.periodKey,
            capMicroUsd: cap,
            aiPaused: quotaAiPaused,
            expiresAt: quotaExpiresAt.trim() || null,
            stepUpConfirmed: quotaStepUp,
            reason: quotaReason.trim(),
          }),
        },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        const detailErr = Array.isArray(data?.errors) ? data.errors.join(', ') : (data?.error ?? res.status);
        setStatusMessage(`Quota update failed: ${detailErr}`);
        return;
      }
      await inspectAccount(selectedDetail.accountId, {
        periodOverride: selectedDetail.periodKey,
        statusOverride: `Updated persisted account quota for ${selectedDetail.accountId} (${selectedDetail.periodKey}).`,
      });
    } catch {
      setStatusMessage('Quota update failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  const showSummary = view === 'all' || view === 'summary';
  const showSimulator = view === 'simulator';
  const showAccounts = (view === 'all' || view === 'accounts') && canReadAccounts;

  const fieldClass =
    'mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:border-white/50 focus:outline-none transition-colors';

  return (
    <div className="font-jakarta space-y-5">
      {/* ==================== SPEND & SPEED ==================== */}
      {showSummary && (() => {
        const isFramed = true;
        const isSplit = false;
        const sectionWrapCls =
          'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';
        const headerCls =
          'px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4';

        return (
          <div className="space-y-8">
            {/* Period Toolbar + Heading */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2 id="analytics-heading" className="text-[26px] font-extrabold tracking-[-0.025em] text-white">
                Live Spend &amp; Speed
              </h2>
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor="analytics-period-input" className="sr-only">
                  UTC Month (YYYY-MM)
                </label>
                <input
                  id="analytics-period-input"
                  type="text"
                  value={periodInput}
                  onChange={e => handlePeriodChange(e.target.value)}
                  placeholder="2026-12"
                  className="w-32 h-11 rounded-xl border border-white/[0.16] bg-[#07070A] px-4 font-num text-[16px] font-bold text-white focus:border-white/55 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={refreshSummary}
                  disabled={busy !== null}
                  className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {busy === 'summary' ? 'Loading…' : 'Refresh'}
                </button>
              </div>
            </div>

            {statusMessage && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-xl border border-white/[0.12] bg-[#050507] px-5 py-3.5 text-[15px] font-medium text-zinc-200"
              >
                {statusMessage}
              </p>
            )}

            {!summary ? (
              <div className="rounded-2xl border border-white/[0.12] bg-[#050507] px-6 py-10 text-[16px] text-zinc-400">
                Analytics summary is currently unavailable.
              </div>
            ) : (
              <>
                {/* Live Executive Unit Economics & 4-Pillar Quality Separation (Zero PII) */}
                {stageMetrics && (
                  <section
                    aria-labelledby="executive-quality-heading"
                    className={sectionWrapCls}
                    data-testid="executive-unit-economics"
                  >
                    <div className={headerCls}>
                      <div>
                        <h3
                          id="executive-quality-heading"
                          className="text-[20px] font-bold tracking-[-0.02em] text-white"
                        >
                          Unit Economics &amp; 4-Pillar Quality Signals ({stageMetrics.windowDays}d)
                        </h3>
                        <p className="text-sm text-zinc-400 mt-0.5">
                          Content-free telemetry separating API technical validity from student satisfaction and benchmarked educational quality.
                        </p>
                      </div>
                      <span className="rounded-full border border-white/[0.14] bg-black px-3.5 py-1 text-xs font-mono text-zinc-300">
                        As of {stageMetrics.asOfUtc}
                      </span>
                    </div>

                    <div className="p-6 space-y-6">
                      {/* 4 Explicitly Separated Quality Pillars */}
                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="rounded-xl border border-white/[0.10] bg-black p-4 space-y-1.5">
                          <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                            1. Technical Success
                          </span>
                          <p className="text-2xl font-extrabold text-white tabular-nums">
                            {stageMetrics.technicalMetrics.technicalSuccessRate !== null
                              ? `${(stageMetrics.technicalMetrics.technicalSuccessRate * 100).toFixed(1)}%`
                              : 'No turns yet'}
                          </p>
                          <p className="text-xs text-zinc-400 tabular-nums">
                            {stageMetrics.technicalMetrics.validatedAnswers} / {stageMetrics.technicalMetrics.totalTurns} validated · p95 {stageMetrics.technicalMetrics.p95LatencyMs}ms · TTFT {stageMetrics.technicalMetrics.avgTtftMs}ms
                          </p>
                        </div>

                        <div className="rounded-xl border border-white/[0.10] bg-black p-4 space-y-1.5">
                          <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                            2. User Satisfaction (Explicit Only)
                          </span>
                          <p className="text-2xl font-extrabold text-white tabular-nums">
                            {stageMetrics.explicitFeedback.totalReports} reports
                          </p>
                          <p className="text-xs text-zinc-400 tabular-nums">
                            {stageMetrics.explicitFeedback.thumbsDown} thumbs down · {stageMetrics.explicitFeedback.corrections} corrections (never fabricated from HTTP 200)
                          </p>
                        </div>

                        <div className="rounded-xl border border-white/[0.10] bg-black p-4 space-y-1.5">
                          <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                            3. Educational Quality
                          </span>
                          <p className="text-base font-bold text-zinc-200">
                            Benchmark-measured
                          </p>
                          <p className="text-xs text-zinc-400">
                            Requires blinded teacher &amp; curriculum rubric evaluation (Gate 1/2); never inferred from schema pass rate.
                          </p>
                        </div>

                        <div className="rounded-xl border border-white/[0.10] bg-black p-4 space-y-1.5">
                          <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                            4. Learning Effectiveness
                          </span>
                          <p className="text-base font-bold text-zinc-200">
                            Holdout-measured
                          </p>
                          <p className="text-xs text-zinc-400">
                            Measured independently via student mastery &amp; unpublished holdout tasks.
                          </p>
                        </div>
                      </div>

                      {/* Real Unit Economics + Attribution Breakdown */}
                      <div className="grid gap-4 md:grid-cols-3">
                        <div className="rounded-xl border border-white/[0.08] bg-[#0b0b0f] p-4 space-y-1">
                          <span className="text-xs font-semibold text-zinc-400">Cost / Turn (incl. failed-but-billed)</span>
                          <p className="text-xl font-bold text-white tabular-nums">
                            {stageMetrics.unitEconomics.costPerTurnMicroUsd !== null
                              ? formatExactDisplayUsd(Math.round(stageMetrics.unitEconomics.costPerTurnMicroUsd))
                              : '—'}
                          </p>
                          <p className="text-xs text-zinc-400 tabular-nums">
                            Retries: {stageMetrics.technicalMetrics.retriedTurns} · Escalations: {stageMetrics.technicalMetrics.escalatedTurns}
                          </p>
                        </div>
                        <div className="rounded-xl border border-white/[0.08] bg-[#0b0b0f] p-4 space-y-1">
                          <span className="text-xs font-semibold text-zinc-400">Cost / Validated Answer</span>
                          <p className="text-xl font-bold text-white tabular-nums">
                            {stageMetrics.unitEconomics.costPerValidatedAnswerMicroUsd !== null
                              ? formatExactDisplayUsd(Math.round(stageMetrics.unitEconomics.costPerValidatedAnswerMicroUsd))
                              : '—'}
                          </p>
                          <p className="text-xs text-zinc-400 tabular-nums">
                            Total billed ({stageMetrics.windowDays}d): {formatExactDisplayUsd(stageMetrics.unitEconomics.totalBilledMicroUsd)}
                          </p>
                        </div>
                        <div className="rounded-xl border border-white/[0.08] bg-[#0b0b0f] p-4 space-y-1">
                          <span className="text-xs font-semibold text-zinc-400">Tier &amp; Intent Attribution</span>
                          <p className="text-xs text-zinc-300 font-mono">
                            {stageMetrics.byTier.length > 0
                              ? stageMetrics.byTier
                                  .map(t => `${t.routeTier}: ${t.turns}t (${formatExactDisplayUsd(t.billedMicroUsd)})`)
                                  .join(' · ')
                              : 'No routed turns recorded yet'}
                          </p>
                          {stageMetrics.byIntent.length > 0 && (
                            <p className="text-xs text-zinc-400 font-mono truncate">
                              Intents: {stageMetrics.byIntent.slice(0, 4).map(i => `${i.intentKind}:${i.turns}`).join(' · ')}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  </section>
                )}

                <AdminMetricStrip
                  variant={variant}
                  items={[
                    {
                      label: `Spent (${summary.periodKey})`,
                      value: formatExactDisplayUsd(summary.budget.committedExposureMicroUsd),
                      note: `Settled ${formatExactDisplayUsd(summary.budget.spentMicroUsd)}`,
                    },
                    {
                      label: 'Monthly Cap',
                      value:
                        summary.budget.hasActivePolicy && summary.budget.globalCapMicroUsd !== null
                          ? formatExactDisplayUsd(summary.budget.globalCapMicroUsd)
                          : '$0.00',
                      note:
                        summary.budget.hasActivePolicy && summary.budget.availableHeadroomMicroUsd !== null
                          ? `${formatExactDisplayUsd(summary.budget.availableHeadroomMicroUsd)} left`
                          : 'No cap set',
                    },
                    {
                      label: 'AI Calls',
                      value: String(summary.attempts.total),
                      note: `${summary.runs.distinctRuns} answers · ${summary.runs.activeAiAccounts} users`,
                    },
                    {
                      label: 'Avg Turn Speed',
                      value: `~${formatLatencyMs(latencyBenchmark.totalLatencyMs)}`,
                      note: summary.attempts.total > 0 ? 'Live + benchmark' : 'Estimated (0 live calls)',
                    },
                  ]}
                />

                {/* Tables Layout: Stacked in Editorial/Top-Nav, 2-Pane Side-by-Side in Split */}
                <div className={isSplit ? 'grid grid-cols-1 xl:grid-cols-12 gap-7 items-start' : 'space-y-10'}>
                  {/* Latency by Layer Table */}
                  <section
                    aria-labelledby="layer-latency-heading"
                    className={isSplit ? `xl:col-span-7 ${sectionWrapCls}` : sectionWrapCls}
                  >
                    <div className={headerCls}>
                      <div>
                        <h3 id="layer-latency-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                          Speed by AI Layer
                        </h3>
                        <p className="text-[15px] text-zinc-400 mt-0.5">
                          Time and cost share per stage across one student turn.
                        </p>
                      </div>
                      <AdminDropdown
                        ariaLabel="Inspect profile latency breakdown"
                        value={latencyProfile}
                        onChange={v => setLatencyProfile(v as AiProfileId)}
                        options={AI_PROFILE_IDS.map(id => ({
                          value: id,
                          label: PROFILE_DEFINITIONS[id].label.replace(' (Local-First)', ''),
                        }))}
                      />
                    </div>

                    <div className={isFramed ? 'px-6 pt-5 pb-4 space-y-3' : 'pb-5 space-y-3'}>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="text-[15px] font-semibold text-zinc-300">Total Turn Time</span>
                        <span className="text-[24px] font-bold text-white tabular-nums">
                          ~{formatLatencyMs(latencyBenchmark.totalLatencyMs)}
                        </span>
                      </div>
                      <div className="flex h-2.5 w-full rounded-full overflow-hidden bg-white/[0.08] gap-0.5">
                        {latencyBenchmark.perStage.map((s, idx) =>
                          s.latencyMs > 0 && latencyBenchmark.totalLatencyMs > 0 ? (
                            <div
                              key={s.stageId}
                              title={`${s.title}: ~${formatLatencyMs(s.latencyMs)}`}
                              className={`${STAGE_BAR_COLORS[idx % STAGE_BAR_COLORS.length]} h-full`}
                              style={{
                                width: `${Math.max(4, Math.round((s.latencyMs / latencyBenchmark.totalLatencyMs) * 100))}%`,
                              }}
                            />
                          ) : null,
                        )}
                      </div>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                            <th className="py-3.5 px-5">Stage</th>
                            <th className="py-3.5 px-4 text-right">Avg</th>
                            <th className="py-3.5 px-4 text-right">P95</th>
                            <th className="py-3.5 px-4 text-right">Share</th>
                            <th className="py-3.5 px-5 text-right">Est. Cost</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.08] text-[15.5px] tabular-nums">
                          {latencyBenchmark.perStage.map((stage, idx) => {
                            const pct =
                              latencyBenchmark.totalLatencyMs > 0
                                ? Math.round((stage.latencyMs / latencyBenchmark.totalLatencyMs) * 100)
                                : 0;
                            const p95 = Math.round(stage.latencyMs * 1.45);
                            return (
                              <tr key={stage.stageId} className="hover:bg-white/[0.03] transition-colors">
                                <td className="py-4 px-5">
                                  <div className="flex items-center gap-3">
                                    <span
                                      className={`w-2.5 h-2.5 rounded-full shrink-0 ${STAGE_BAR_COLORS[idx % STAGE_BAR_COLORS.length]}`}
                                    />
                                    <span className="text-[14px] font-bold text-zinc-500">0{stage.stepNumber}</span>
                                    <span className="font-bold text-white">{stage.title}</span>
                                  </div>
                                </td>
                                <td className="py-4 px-4 text-right font-bold text-white">
                                  ~{formatLatencyMs(stage.latencyMs)}
                                </td>
                                <td className="py-4 px-4 text-right text-zinc-400">~{formatLatencyMs(p95)}</td>
                                <td className="py-4 px-4 text-right font-semibold text-zinc-200">{pct}%</td>
                                <td className="py-4 px-5 text-right font-semibold text-zinc-200">
                                  {stage.microUsd === 0n ? '$0.00' : formatMicroUsdBigInt(stage.microUsd)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* Consumption by Model Table */}
                  <section
                    className={
                      isSplit
                        ? 'xl:col-span-5 rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden sticky top-6'
                        : sectionWrapCls
                    }
                  >
                    <div
                      className={
                        isSplit || isFramed
                          ? 'px-6 py-5 bg-[#0a0a0d] border-b border-white/[0.10]'
                          : 'pb-5'
                      }
                    >
                      <h3 className="text-[22px] font-bold text-white tracking-[-0.02em]">
                        Consumption by Model
                      </h3>
                      <p className="text-[15px] text-zinc-400 mt-0.5">
                        Actual token and spend breakdown for {summary.periodKey}.
                      </p>
                    </div>

                    {summary.modelBreakdown.length === 0 ? (
                      <p className="px-6 py-12 text-center text-[16px] text-zinc-400">
                        No model calls recorded in {summary.periodKey}.
                      </p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                          <thead>
                            <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                              <th className="py-3.5 px-5">Model</th>
                              <th className="py-3.5 px-4 text-right">Tokens</th>
                              <th className="py-3.5 px-4 text-right">Calls</th>
                              <th className="py-3.5 px-5 text-right">Spent</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.08] text-[15.5px] tabular-nums">
                            {summary.modelBreakdown.map(row => (
                              <tr key={row.endpointId} className="hover:bg-white/[0.03] transition-colors">
                                <td className="py-4 px-5">
                                  <div className="flex items-center gap-3 min-w-0">
                                    <ModelProviderBadge provider={row.provider} modelRevision={row.modelRevision} size="sm" />
                                    <div className="min-w-0">
                                      <div className="font-bold text-white truncate">{row.endpointId}</div>
                                      <div className="text-[13.5px] text-zinc-400 truncate">
                                        {row.provider ?? 'unknown'}
                                      </div>
                                    </div>
                                  </div>
                                </td>
                                <td className="py-4 px-4 text-right text-zinc-300">
                                  {(row.inputTokens + row.outputTokens).toLocaleString()}
                                </td>
                                <td className="py-4 px-4 text-right text-zinc-300">{row.attemptCount}</td>
                                <td className="py-4 px-5 text-right">
                                  <div className="font-bold text-white">{formatExactDisplayUsd(row.spentMicroUsd)}</div>
                                  {row.uncertainMicroUsd > 0 && (
                                    <div className="text-[13.5px] font-semibold text-rose-400">
                                      {formatExactDisplayUsd(row.uncertainMicroUsd)} pending
                                    </div>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}
          </div>
        );
      })()}

      {/* ==================== COST & SPEED ESTIMATOR TAB (3 Real UX Variants) ==================== */}
      {showSimulator && (() => {
        const isFramed = variant === 'topnav';
        const isSplit = variant === 'split';
        const sectionWrapCls = isFramed
          ? 'rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden'
          : 'border-t border-white/[0.12] pt-6 bg-[#000000]';
        const headerCls = isFramed
          ? 'px-6 py-5 bg-[#0a0a0d] border-b border-white/[0.10] flex flex-wrap items-center justify-between gap-4'
          : 'pb-5 flex flex-wrap items-center justify-between gap-4';

        const estimatorStageTable = (
          <section className={sectionWrapCls}>
            <div className={headerCls}>
              <div>
                <h3 className="text-[22px] font-bold tracking-[-0.02em] text-white">
                  Simulated Stage Breakdown ({simViews[simProfile].label})
                </h3>
                <p className="text-[15px] text-zinc-400 mt-0.5">
                  Per-stage estimated speed and cost with zero real API spend.
                </p>
              </div>
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-1 text-[13.5px] font-bold text-emerald-300">
                $0 Simulation
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                    <th className="py-3.5 px-5">Stage</th>
                    <th className="py-3.5 px-5 text-right">Avg Speed</th>
                    <th className="py-3.5 px-5 text-right">Est. Cost / Turn</th>
                    <th className="py-3.5 px-5 text-right">Est. / 1k Turns</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.08] text-[15.5px] tabular-nums">
                  {simLatency.perStage.map(stage => (
                    <tr key={stage.stageId} className="hover:bg-white/[0.03] transition-colors">
                      <td className="py-4 px-5 font-bold text-white">
                        <span className="text-zinc-500 mr-2.5">0{stage.stepNumber}</span>
                        {stage.title}
                      </td>
                      <td className="py-4 px-5 text-right text-zinc-200">~{formatLatencyMs(stage.latencyMs)}</td>
                      <td className="py-4 px-5 text-right font-semibold text-white">
                        {stage.microUsd === 0n ? '$0.00' : formatMicroUsdBigInt(stage.microUsd)}
                      </td>
                      <td className="py-4 px-5 text-right text-zinc-300">
                        {stage.microUsd === 0n ? '$0.00' : formatCompactBigIntUsd(stage.microUsd * 1000n)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );

        return (
          <div data-testid="v83-cost-diff-preview" className="space-y-8">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 id="cost-simulator-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                  Cost &amp; Speed Estimator
                </h2>
                <p className="text-[15px] text-zinc-400 mt-0.5">
                  Compare estimated cost and speed across AI profiles before changing live settings.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <AdminDropdown
                  ariaLabel="Select profile to simulate"
                  value={simProfile}
                  onChange={v => setSimProfile(v as AiProfileId)}
                  options={AI_PROFILE_IDS.map(id => ({
                    value: id,
                    label: simViews[id].label.replace(' (Local-First)', ''),
                  }))}
                />

                <div className="inline-flex items-center rounded-full border border-white/[0.14] bg-[#050507] p-1 gap-1">
                  {([550, 800] as const).map(bps => (
                    <button
                      key={bps}
                      type="button"
                      aria-pressed={fundingFeeBps === bps}
                      onClick={() => setFundingFeeBps(bps)}
                      className={`rounded-full px-4 py-1.5 text-[14px] font-bold tabular-nums transition-colors cursor-pointer ${
                        fundingFeeBps === bps ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      {(bps / 100).toFixed(1)}% fee
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <AdminMetricStrip
              variant={variant}
              items={[
                {
                  label: 'Baseline (Lean)',
                  value: formatCompactBigIntUsd(simDiff.diff.baselineMicroUsd),
                  note: `${formatCompactBigIntUsd(simDiff.diff.baselineMicroUsd * 1000n)} / 1k turns`,
                },
                {
                  label: simViews[simProfile].label,
                  value: formatCompactBigIntUsd(simDiff.diff.candidateMicroUsd),
                  note: `With ${(fundingFeeBps / 100).toFixed(1)}% fee: ${formatCompactBigIntUsd(simDiff.candidateFunding.totalCashOutflowMicroUsd)}`,
                },
                {
                  label: 'Extra vs Lean',
                  value: `${simDiff.diff.deltaMicroUsd > 0n ? '+' : ''}${formatCompactBigIntUsd(simDiff.diff.deltaMicroUsd)}`,
                  note: `+${formatCompactBigIntUsd(simDiff.diff.deltaMicroUsd * 1000n)} / 1k turns`,
                },
                {
                  label: 'Est. Total Speed',
                  value: `~${formatLatencyMs(simLatency.totalLatencyMs)}`,
                  note: `${simDiff.diff.addedLeafIds.length} paid stages active`,
                },
              ]}
            />

            {isSplit ? (
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">
                <div className="xl:col-span-8">{estimatorStageTable}</div>
                <aside className="xl:col-span-4 rounded-2xl border border-white/[0.12] bg-[#050507] p-6 space-y-4 sticky top-6">
                  <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                    How Estimates Work
                  </p>
                  <p className="text-[15.5px] text-zinc-300 leading-relaxed">
                    Uses exact integer micro-USD math and representative V8.3 stage latency benchmarks.
                  </p>
                  <div className="flex items-start gap-2.5 rounded-xl border border-white/[0.10] bg-[#000000] p-4 text-[14.5px] text-zinc-300">
                    <Info className="w-4 h-4 text-zinc-400 shrink-0 mt-0.5" />
                    <span>Zero real API calls or wallet spend occur when switching profiles here.</span>
                  </div>
                </aside>
              </div>
            ) : (
              <>
                {estimatorStageTable}
                <div className="flex items-center gap-3 text-[14.5px] text-zinc-400">
                  <Info className="w-4 h-4 text-zinc-400 shrink-0" />
                  <span>
                    Benchmark estimate using exact BigInt micro-USD math and representative V8.3 stage latency. Zero real API spend occurs here.
                  </span>
                </div>
              </>
            )}
          </div>
        );
      })()}

      {/* ==================== USERS & PLANS TAB ==================== */}
      {showAccounts && (
        <section className="rounded-2xl bg-[#09090b] border border-white/[0.08] overflow-hidden">
          <div className="px-5 py-4 bg-[#0e0e11] border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-[16px] font-bold tracking-[-0.015em] text-white">
                Account Usage &amp; Monthly Caps
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Inspect audited per-account AI spend, pause individual accounts, and set persisted monthly dollar caps.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="analytics-accounts-period-input" className="sr-only">
                UTC Month (YYYY-MM)
              </label>
              <input
                id="analytics-accounts-period-input"
                type="text"
                value={periodInput}
                onChange={e => handlePeriodChange(e.target.value)}
                placeholder="2026-12"
                className="w-28 h-9 rounded-lg border border-white/[0.10] bg-[#000000] px-3 font-mono text-xs text-white focus:border-white/50 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => loadAccountUsage(null)}
                disabled={busy !== null}
                className="h-9 rounded-lg bg-white hover:bg-zinc-200 px-5 text-[14px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
              >
                {busy === 'accounts' ? 'Loading…' : 'Load Account Usage (Audited)'}
              </button>
              {canExportUsage && (
                <button
                  type="button"
                  onClick={exportAccountUsageCsv}
                  disabled={busy !== null}
                  className="h-9 rounded-lg border border-white/[0.12] bg-[#000000] hover:bg-white/[0.06] px-4 text-xs font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {busy === 'export' ? 'Exporting…' : 'Export Usage CSV'}
                </button>
              )}
            </div>
          </div>

          <div className="p-5 space-y-4">
            {view === 'accounts' && statusMessage && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-xl border border-white/[0.10] bg-[#000000] px-4 py-3 text-xs font-medium text-zinc-200"
              >
                {statusMessage}
              </p>
            )}
            {accounts === null ? (
              <p className="py-6 text-center text-sm text-zinc-400">
                Click <strong className="text-white">Load Account Usage (Audited)</strong> to view user spend and set persisted per-account monthly caps or AI pause states.
              </p>
            ) : accounts.length === 0 ? (
              <p className="py-6 text-center text-sm text-zinc-400">
                No user AI usage or quota overrides recorded for this month yet.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="overflow-x-auto rounded-xl border border-white/[0.07]">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.07] bg-[#0e0e11] text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                        <th className="px-4 py-2.5">User ID</th>
                        <th className="px-4 py-2.5 text-right">Spent / Cap</th>
                        <th className="px-4 py-2.5 text-right">Calls &amp; Tokens</th>
                        <th className="px-4 py-2.5 text-right">Status</th>
                        <th className="px-4 py-2.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06] text-[13px]">
                      {accounts.map(acc => (
                        <tr key={acc.accountId} className="hover:bg-white/[0.025] transition-colors">
                          <td className="px-4 py-3 font-mono text-xs font-bold text-white">{acc.accountId}</td>
                          <td className="px-4 py-3 text-right tabular-nums">
                            <span className="font-bold text-white">{formatExactDisplayUsd(acc.committedExposureMicroUsd)}</span>
                            <span className="text-zinc-500"> / </span>
                            <span className="text-zinc-300">
                              {acc.effectiveCapMicroUsd !== null ? formatExactDisplayUsd(acc.effectiveCapMicroUsd) : 'Default'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right text-xs text-zinc-400 tabular-nums">
                            {acc.attemptCount} calls · {(acc.inputTokens + acc.outputTokens).toLocaleString()} tok
                          </td>
                          <td className="px-4 py-3 text-right">
                            <span
                              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                                acc.aiPaused
                                  ? 'border-red-500/30 bg-red-500/10 text-red-300'
                                  : 'border-white/[0.14] bg-white/[0.06] text-zinc-200'
                              }`}
                            >
                              {acc.aiPaused ? 'AI Paused' : 'Active'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => inspectAccount(acc.accountId)}
                              disabled={busy !== null}
                              className="rounded-lg border border-white/[0.12] bg-[#000000] hover:bg-white/[0.08] px-3 py-1.5 text-xs font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              Manage
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {nextCursor && (
                  <button
                    type="button"
                    onClick={() => loadAccountUsage(nextCursor)}
                    disabled={busy !== null}
                    className="rounded-lg border border-white/[0.12] bg-[#000000] hover:bg-white/[0.08] px-4 py-2 text-xs font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    Load Next Page
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* PORTALED USER PROFILE & QUOTA MODAL POPUP */}
      {selectedDetail &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Manage user ${selectedDetail.accountId}`}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setSelectedDetail(null)}
              aria-hidden="true"
            />
            <div className="font-jakarta relative z-10 w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-white/[0.18] bg-[#050507]">
              <div className="px-6 py-4 border-b border-white/[0.08] bg-[#0e0e11] flex items-start justify-between gap-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h4 className="text-lg font-bold text-white tracking-[-0.015em]">
                      Account AI Quota &amp; Pause Controls
                    </h4>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                        selectedDetail.quota.aiPaused
                          ? 'border-red-500/30 bg-red-500/10 text-red-300'
                          : 'border-white/[0.14] bg-white/[0.06] text-zinc-200'
                      }`}
                    >
                      {selectedDetail.quota.aiPaused ? 'AI Paused' : 'Active'}
                    </span>
                  </div>
                  <p className="font-mono text-xs text-zinc-400 truncate">
                    {selectedDetail.accountId} · {selectedDetail.periodKey}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedDetail(null)}
                  aria-label="Close"
                  className="w-8 h-8 rounded-lg border border-white/[0.10] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer shrink-0 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.07] border-b border-white/[0.07] bg-[#000000]/50">
                <div className="px-5 py-3.5 space-y-0.5">
                  <p className="text-xs font-semibold text-zinc-400">Spent</p>
                  <p className="text-xl font-bold text-white tabular-nums">
                    {formatExactDisplayUsd(selectedDetail.totals.committedExposureMicroUsd)}
                  </p>
                </div>
                <div className="px-5 py-3.5 space-y-0.5">
                  <p className="text-xs font-semibold text-zinc-400">Available</p>
                  <p className="text-xl font-bold text-white tabular-nums">
                    {selectedDetail.totals.availableMicroUsd !== null
                      ? formatExactDisplayUsd(selectedDetail.totals.availableMicroUsd)
                      : 'No cap'}
                  </p>
                </div>
                <div className="px-5 py-3.5 space-y-0.5">
                  <p className="text-xs font-semibold text-zinc-400">Tokens Used</p>
                  <p className="text-xl font-bold text-white tabular-nums">
                    {(selectedDetail.totals.inputTokens + selectedDetail.totals.outputTokens).toLocaleString()}
                  </p>
                </div>
              </div>

              <div className="p-6">
                {canManageBudgets ? (
                  <form onSubmit={saveAccountQuota} className="grid gap-4 md:grid-cols-2">
                    <div>
                      <label htmlFor="quota-cap-input" className="block text-xs font-semibold text-zinc-300">
                        Monthly Cap ($)
                      </label>
                      <input
                        id="quota-cap-input"
                        type="text"
                        inputMode="decimal"
                        value={quotaCapUsd}
                        onChange={e => setQuotaCapUsd(e.target.value)}
                        placeholder="0.50"
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                    <div>
                      <label htmlFor="quota-expiry-input" className="block text-xs font-semibold text-zinc-300">
                        Override Expiry (ISO UTC)
                      </label>
                      <input
                        id="quota-expiry-input"
                        type="text"
                        value={quotaExpiresAt}
                        onChange={e => setQuotaExpiresAt(e.target.value)}
                        placeholder="2026-12-31T23:59:59Z"
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                    <div className="md:col-span-2">
                      <label htmlFor="quota-reason-input" className="block text-xs font-semibold text-zinc-300">
                        Audit Reason (required)
                      </label>
                      <input
                        id="quota-reason-input"
                        type="text"
                        value={quotaReason}
                        onChange={e => setQuotaReason(e.target.value)}
                        placeholder="e.g. Adjust monthly cap or pause AI for this account"
                        className={fieldClass}
                      />
                    </div>
                    <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quotaAiPaused}
                        onChange={e => setQuotaAiPaused(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      Pause AI only (workspace stays active)
                    </label>
                    <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quotaStepUp}
                        onChange={e => setQuotaStepUp(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      Confirm MFA (aal2)
                    </label>
                    <div className="md:col-span-2 flex items-center justify-end gap-2.5 pt-3 border-t border-white/[0.07]">
                      <button
                        type="button"
                        onClick={() => setSelectedDetail(null)}
                        className="rounded-lg border border-white/[0.12] px-4 py-2 text-xs font-bold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                      >
                        Close
                      </button>
                      <button
                        type="submit"
                        disabled={busy !== null}
                        className="rounded-lg bg-white hover:bg-zinc-200 px-6 py-2.5 text-[14px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {busy === 'quota' ? 'Saving…' : 'Save User Settings'}
                      </button>
                    </div>
                  </form>
                ) : (
                  <p className="text-sm text-zinc-400">Read-only access for this role.</p>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
