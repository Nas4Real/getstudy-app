'use client';

import { useState } from 'react';
import { canRolePerform } from '@/lib/ai/studio';
import { ModelProviderBadge } from './ModelProviderIcon';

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
  readonly view?: 'all' | 'summary' | 'accounts';
  readonly actorRole: string;
  readonly initialSummary: StudioAnalyticsSummary | null;
}

const STRICT_NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;

function parseStrictNonNegInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_NON_NEG_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function formatMicroUsd(microUsd: number | null): string {
  if (microUsd === null || microUsd === undefined) return 'Unavailable';
  return `$${(microUsd / 1_000_000).toFixed(6)}`;
}

export function AiStudioAnalyticsClient({ view = 'all', actorRole, initialSummary }: Props) {
  const [summary, setSummary] = useState<StudioAnalyticsSummary | null>(initialSummary);
  const [periodInput, setPeriodInput] = useState<string>(initialSummary?.periodKey ?? '');
  const [accounts, setAccounts] = useState<readonly AccountUsageListRow[] | null>(null);
  const [accountsPeriod, setAccountsPeriod] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<AccountUsageDetailPayload | null>(null);
  const [quotaCapMicroUsd, setQuotaCapMicroUsd] = useState<string>('0');
  const [quotaAiPaused, setQuotaAiPaused] = useState<boolean>(false);
  const [quotaExpiresAt, setQuotaExpiresAt] = useState<string>('');
  const [quotaStepUp, setQuotaStepUp] = useState<boolean>(false);
  const [quotaReason, setQuotaReason] = useState<string>('');
  const [busy, setBusy] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const canReadAccounts = canRolePerform(actorRole, 'ai.usage.account.read');
  const canExportUsage = canRolePerform(actorRole, 'ai.usage.export') && canReadAccounts;
  const canManageBudgets = canRolePerform(actorRole, 'ai.budget.manage');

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
      const res = await fetch(`/api/admin/ai/analytics/summary${qs}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) {
        setStatusMessage(`Analytics summary failed: ${data?.error ?? res.status}`);
        return;
      }
      setSummary(data as StudioAnalyticsSummary);
      setPeriodInput((data as StudioAnalyticsSummary).periodKey);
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
    if (!opts?.statusOverride) {
      setStatusMessage(null);
    }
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
      setQuotaCapMicroUsd(String(detail.quota.overrideCapMicroUsd ?? detail.quota.defaultCapMicroUsd ?? 0));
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
      const cap = parseStrictNonNegInt(quotaCapMicroUsd);
      if (cap === null) {
        setStatusMessage('Cap micro-USD must be a non-negative decimal integer.');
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
        statusOverride: `Updated scoped quota for ${selectedDetail.accountId} (${selectedDetail.periodKey}).`,
      });
    } catch {
      setStatusMessage('Quota update failed: network error.');
    } finally {
      setBusy(null);
    }
  }

  const showSummary = view === 'all' || view === 'summary';
  const showAccounts = (view === 'all' || view === 'accounts') && canReadAccounts;

  const fieldClass =
    'mt-2 w-full h-12 rounded-xl border border-white/[0.14] bg-[#000000] px-4 text-base text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none transition-colors';

  return (
    <div className="space-y-7">
      {showSummary && (
      <section
        aria-labelledby="analytics-heading"
        className="rounded-2xl bg-[#060609] border border-white/[0.09] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
      >
        <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
          <h2 id="analytics-heading" className="text-xl sm:text-2xl font-bold tracking-tight text-white">
            Operations Analytics &amp; Per-Account Cost Control
          </h2>
          <div className="flex flex-wrap items-center gap-2.5">
            <label htmlFor="analytics-period-input" className="sr-only">
              UTC Month (YYYY-MM)
            </label>
            <input
              id="analytics-period-input"
              type="text"
              value={periodInput}
              onChange={e => handlePeriodChange(e.target.value)}
              placeholder="2026-12"
              className="w-28 h-10 rounded-xl border border-white/[0.12] bg-[#050507] px-3 font-mono text-sm text-white focus:border-white/35 focus:outline-none"
            />
            <button
              type="button"
              onClick={refreshSummary}
              disabled={busy !== null}
              className="h-10 rounded-full bg-white hover:bg-zinc-200 px-5 text-xs font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
            >
              {busy === 'summary' ? 'Loading…' : 'Refresh Analytics'}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {statusMessage && (
            <p
              role="status"
              aria-live="polite"
              className="rounded-xl border border-white/[0.12] bg-[#000000] px-4 py-3 text-sm font-medium text-zinc-100"
            >
              {statusMessage}
            </p>
          )}

          {!summary ? (
            <p className="text-sm text-zinc-400">Analytics summary is currently unavailable.</p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-white/[0.08] bg-[#000000] p-4">
                  <p className="text-sm font-medium text-zinc-400">
                    Committed ({summary.periodKey})
                  </p>
                  <p className="mt-1.5 font-mono text-lg font-bold text-white tabular-nums">
                    {formatMicroUsd(summary.budget.committedExposureMicroUsd)}
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    Headroom:{' '}
                    <span className="font-mono text-zinc-200">
                      {summary.budget.hasActivePolicy
                        ? formatMicroUsd(summary.budget.availableHeadroomMicroUsd)
                        : 'No active cap'}
                    </span>
                  </p>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#000000] p-4">
                  <p className="text-sm font-medium text-zinc-400">Model Calls</p>
                  <p className="mt-1.5 font-space text-lg font-bold text-white tabular-nums">
                    {summary.attempts.total} attempts
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    Settled coverage:{' '}
                    <span className="font-mono text-zinc-200">
                      {summary.attempts.reconciliationCoverageRatio !== null
                        ? `${(summary.attempts.reconciliationCoverageRatio * 100).toFixed(1)}%`
                        : 'Unavailable'}
                    </span>
                  </p>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#000000] p-4">
                  <p className="text-sm font-medium text-zinc-400">Runs &amp; Unit Cost</p>
                  <p className="mt-1.5 font-space text-lg font-bold text-white tabular-nums">
                    {summary.runs.distinctRuns} runs
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    Cost/answer:{' '}
                    <span className="font-mono text-zinc-200">
                      {summary.runs.costPerSuccessfulAnswerMicroUsd !== null
                        ? formatMicroUsd(summary.runs.costPerSuccessfulAnswerMicroUsd)
                        : 'Unavailable'}
                    </span>
                  </p>
                </div>

                <div className="rounded-xl border border-white/[0.08] bg-[#000000] p-4">
                  <p className="text-sm font-medium text-zinc-400">AI Accounts</p>
                  <p className="mt-1.5 font-space text-lg font-bold text-white tabular-nums">
                    <span>{summary.runs.activeAiAccounts} active</span>
                    <span className="text-zinc-600"> · </span>
                    <span className={summary.runs.pausedAiAccounts > 0 ? 'text-red-400' : 'text-zinc-400'}>
                      {summary.runs.pausedAiAccounts} paused
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-zinc-400 tabular-nums">
                    {summary.runs.outcomes.excerpts} excerpts · {summary.runs.outcomes.no_evidence} no evidence
                  </p>
                </div>
              </div>

              <div className="border-t border-white/[0.08] pt-5">
                <h3 className="text-base font-semibold text-zinc-200">
                  Spend by Model
                </h3>
                {summary.modelBreakdown.length === 0 ? (
                  <p className="mt-3 text-sm text-zinc-400">
                    No model calls recorded in {summary.periodKey}.
                  </p>
                ) : (
                  <div className="mt-3 divide-y divide-white/[0.06] rounded-xl border border-white/[0.10] bg-[#000000]">
                    {summary.modelBreakdown.map(row => (
                      <div
                        key={row.endpointId}
                        className="px-4 py-3.5 flex flex-wrap items-center justify-between gap-4"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <ModelProviderBadge provider={row.provider} modelRevision={row.modelRevision} size="sm" />
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-white truncate">{row.endpointId}</p>
                            <p className="text-xs text-zinc-400 truncate">
                              {row.provider ?? 'unknown'} · <span className="font-mono">{row.modelRevision ?? '—'}</span>
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-5 font-mono text-xs sm:text-sm tabular-nums">
                          <span className="text-zinc-400">{row.attemptCount} calls</span>
                          <span className="text-white">{formatMicroUsd(row.spentMicroUsd)}</span>
                          {row.uncertainMicroUsd > 0 && (
                            <span className="text-red-300">
                              {formatMicroUsd(row.uncertainMicroUsd)} pending
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </section>
      )}

      {showAccounts && (
        <section className="rounded-2xl bg-[#060609] border border-white/[0.09] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden">
          <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
            {view === 'accounts' ? (
              <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Per-Account Usage &amp; Quotas
              </h2>
            ) : (
              <h3 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Per-Account Usage &amp; Quotas
              </h3>
            )}
            <div className="flex flex-wrap items-center gap-2.5">
              {view === 'accounts' && (
                <>
                  <label htmlFor="analytics-accounts-period-input" className="sr-only">
                    UTC Month (YYYY-MM)
                  </label>
                  <input
                    id="analytics-accounts-period-input"
                    type="text"
                    value={periodInput}
                    onChange={e => handlePeriodChange(e.target.value)}
                    placeholder="2026-12"
                    className="w-28 h-10 rounded-xl border border-white/[0.12] bg-[#050507] px-3 font-mono text-sm text-white focus:border-white/35 focus:outline-none"
                  />
                </>
              )}
              <button
                type="button"
                onClick={() => loadAccountUsage(null)}
                disabled={busy !== null}
                className="h-10 rounded-full bg-white hover:bg-zinc-200 px-4 text-xs font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
              >
                {busy === 'accounts' ? 'Loading…' : 'Load Account Usage (Audited)'}
              </button>
              {canExportUsage && (
                <button
                  type="button"
                  onClick={exportAccountUsageCsv}
                  disabled={busy !== null}
                  className="h-11 rounded-full border border-white/[0.14] bg-[#060609] hover:bg-white/[0.08] px-5 text-[15px] font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {busy === 'export' ? 'Exporting…' : 'Export Usage CSV'}
                </button>
              )}
            </div>
          </div>

          <div className="p-6 space-y-5">
            {view === 'accounts' && statusMessage && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-xl border border-white/[0.12] bg-[#000000] px-4 py-3 text-sm font-medium text-zinc-100"
              >
                {statusMessage}
              </p>
            )}
            {accounts === null ? (
              <p className="text-sm text-zinc-400">
                Click <strong className="text-white">Load Account Usage (Audited)</strong> to inspect per-account spend and manage individual caps or AI-only pauses.
              </p>
            ) : accounts.length === 0 ? (
              <p className="text-sm text-zinc-400">
                No account AI usage or quota overrides recorded for this month.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.10] bg-[#000000]">
                  {accounts.map(acc => (
                    <div
                      key={acc.accountId}
                      className="px-5 py-4 flex flex-wrap items-center justify-between gap-4"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-semibold text-white">{acc.accountId}</span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                              acc.aiPaused
                                ? 'border-red-500/35 bg-red-500/10 text-red-300'
                                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            }`}
                          >
                            {acc.aiPaused ? 'AI Paused' : 'Active'}
                          </span>
                        </div>
                        <p className="mt-1 text-xs sm:text-sm text-zinc-400 tabular-nums">
                          Exposure <strong className="text-white font-mono">{formatMicroUsd(acc.committedExposureMicroUsd)}</strong> · Cap{' '}
                          <span className="font-mono text-zinc-200">
                            {acc.effectiveCapMicroUsd !== null
                              ? formatMicroUsd(acc.effectiveCapMicroUsd)
                              : 'None'}
                          </span>{' '}
                          · {acc.attemptCount} calls / {acc.runCount} runs
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => inspectAccount(acc.accountId)}
                        disabled={busy !== null}
                        className="rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] px-4 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        Inspect
                      </button>
                    </div>
                  ))}
                </div>
                {nextCursor && (
                  <button
                    type="button"
                    onClick={() => loadAccountUsage(nextCursor)}
                    disabled={busy !== null}
                    className="rounded-full border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] px-4 py-2 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    Load Next Page
                  </button>
                )}
              </div>
            )}

            {selectedDetail && (
              <div className="rounded-xl border border-white/[0.12] bg-[#050507] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-3.5">
                  <div>
                    <h4 className="text-sm font-bold text-white">
                      Account <span className="font-mono">{selectedDetail.accountId}</span>
                    </h4>
                    <p className="mt-0.5 text-xs text-zinc-400 tabular-nums">
                      {selectedDetail.periodKey} · Exposure{' '}
                      {formatMicroUsd(selectedDetail.totals.committedExposureMicroUsd)} · Available:{' '}
                      {selectedDetail.totals.availableMicroUsd !== null
                        ? formatMicroUsd(selectedDetail.totals.availableMicroUsd)
                        : 'No active cap'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedDetail(null)}
                    className="rounded-full border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer"
                  >
                    Close
                  </button>
                </div>

                {canManageBudgets && (
                  <form onSubmit={saveAccountQuota} className="grid gap-4 md:grid-cols-2">
                    <div>
                      <label htmlFor="quota-cap-input" className="block text-[15px] font-semibold text-zinc-200">
                        Scoped Cap (micro-USD)
                      </label>
                      <input
                        id="quota-cap-input"
                        type="text"
                        value={quotaCapMicroUsd}
                        onChange={e => setQuotaCapMicroUsd(e.target.value)}
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                    <div>
                      <label htmlFor="quota-expiry-input" className="block text-[15px] font-semibold text-zinc-200">
                        Override Expiry (ISO UTC, optional)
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
                      <label htmlFor="quota-reason-input" className="block text-[15px] font-semibold text-zinc-200">
                        Audit Reason (required)
                      </label>
                      <input
                        id="quota-reason-input"
                        type="text"
                        value={quotaReason}
                        onChange={e => setQuotaReason(e.target.value)}
                        placeholder="Scoped pilot cap or AI-only pause reason"
                        className={fieldClass}
                      />
                    </div>
                    <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quotaAiPaused}
                        onChange={e => setQuotaAiPaused(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      Pause AI only (manual workspace stays active)
                    </label>
                    <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quotaStepUp}
                        onChange={e => setQuotaStepUp(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      Confirm MFA (aal2)
                    </label>
                    <div className="md:col-span-2">
                      <button
                        type="submit"
                        disabled={busy !== null}
                        className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-xs font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {busy === 'quota' ? 'Saving…' : 'Save Scoped Account Quota'}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
