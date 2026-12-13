'use client';

import { useState } from 'react';
import { canRolePerform } from '@/lib/ai/studio';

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

export function AiStudioAnalyticsClient({ actorRole, initialSummary }: Props) {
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

  return (
    <section aria-labelledby="analytics-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-zinc-800 pb-4">
        <div>
          <h2 id="analytics-heading" className="text-base font-medium text-white">
            Operations Analytics &amp; Per-Account Cost Control
          </h2>
          <p className="mt-1 text-xs text-zinc-400">
            Authoritative UTC billing ledger metrics · Zero raw prompts, PDF titles, or student PII
            {summary ? ` · As of ${summary.asOf}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="analytics-period-input" className="block text-xs text-zinc-400">
              UTC Month (YYYY-MM)
            </label>
            <input
              id="analytics-period-input"
              type="text"
              value={periodInput}
              onChange={e => handlePeriodChange(e.target.value)}
              placeholder="2026-12"
              className="mt-1 w-32 rounded border border-zinc-700 bg-black px-2.5 py-1.5 font-mono text-xs text-zinc-100"
            />
          </div>
          <button
            type="button"
            onClick={refreshSummary}
            disabled={busy !== null}
            className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
          >
            {busy === 'summary' ? 'Loading…' : 'Refresh Analytics'}
          </button>
        </div>
      </div>

      {statusMessage && (
        <p role="status" aria-live="polite" className="rounded border border-zinc-800 bg-black px-3 py-2 text-xs text-zinc-200">
          {statusMessage}
        </p>
      )}

      {!summary ? (
        <p className="text-sm text-zinc-400">Analytics summary is currently unavailable.</p>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded border border-zinc-800 bg-black p-4">
              <p className="text-xs text-zinc-400">Committed Exposure ({summary.periodKey})</p>
              <p className="mt-1 font-mono text-base font-semibold text-white">
                {formatMicroUsd(summary.budget.committedExposureMicroUsd)}
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                Headroom:{' '}
                <span className="font-mono text-zinc-200">
                  {summary.budget.hasActivePolicy
                    ? formatMicroUsd(summary.budget.availableHeadroomMicroUsd)
                    : 'No active policy'}
                </span>
              </p>
            </div>

            <div className="rounded border border-zinc-800 bg-black p-4">
              <p className="text-xs text-zinc-400">Attempts &amp; Reconciliation Coverage</p>
              <p className="mt-1 font-mono text-base font-semibold text-white">
                {summary.attempts.total} attempts
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                Coverage:{' '}
                <span className="font-mono text-zinc-200">
                  {summary.attempts.reconciliationCoverageRatio !== null
                    ? `${(summary.attempts.reconciliationCoverageRatio * 100).toFixed(1)}%`
                    : 'Unavailable (0 attempts)'}
                </span>
              </p>
            </div>

            <div className="rounded border border-zinc-800 bg-black p-4">
              <p className="text-xs text-zinc-400">Distinct Runs &amp; Cost / Answer</p>
              <p className="mt-1 font-mono text-base font-semibold text-white">
                {summary.runs.distinctRuns} runs ({summary.runs.outcomes.excerpts} excerpts)
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                Cost/answer:{' '}
                <span className="font-mono text-zinc-200">
                  {summary.runs.costPerSuccessfulAnswerMicroUsd !== null
                    ? formatMicroUsd(summary.runs.costPerSuccessfulAnswerMicroUsd)
                    : 'Unavailable (0 answers)'}
                </span>
              </p>
            </div>

            <div className="rounded border border-zinc-800 bg-black p-4">
              <p className="text-xs text-zinc-400">Active &amp; Paused AI Accounts</p>
              <p className="mt-1 font-mono text-base font-semibold text-white">
                {summary.runs.activeAiAccounts} active · {summary.runs.pausedAiAccounts} paused
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                Outcomes: {summary.runs.outcomes.clarify} clarify · {summary.runs.outcomes.no_evidence} no_evidence ·{' '}
                {summary.runs.outcomes.unsupported} unsupported
              </p>
            </div>
          </div>

          <div>
            <h3 className="text-sm font-medium text-zinc-200">Model &amp; Endpoint Breakdown</h3>
            {summary.modelBreakdown.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-400">No billable or reserved model attempts in {summary.periodKey}.</p>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <caption className="sr-only">Aggregate usage and spend grouped by endpoint without account IDs</caption>
                  <thead className="border-b border-zinc-800 text-zinc-400">
                    <tr>
                      <th scope="col" className="py-2 pr-4">Endpoint</th>
                      <th scope="col" className="py-2 pr-4">Provider / Model</th>
                      <th scope="col" className="py-2 pr-4">Attempts</th>
                      <th scope="col" className="py-2 pr-4">Settled</th>
                      <th scope="col" className="py-2 pr-4">Reserved</th>
                      <th scope="col" className="py-2">Uncertain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900 font-mono">
                    {summary.modelBreakdown.map(row => (
                      <tr key={row.endpointId}>
                        <td className="py-2 pr-4 text-zinc-100">{row.endpointId}</td>
                        <td className="py-2 pr-4 text-zinc-300">
                          {row.provider ?? 'unknown'} · {row.modelRevision ?? '—'}
                        </td>
                        <td className="py-2 pr-4 text-zinc-200">{row.attemptCount}</td>
                        <td className="py-2 pr-4 text-zinc-200">{formatMicroUsd(row.spentMicroUsd)}</td>
                        <td className="py-2 pr-4 text-zinc-300">{formatMicroUsd(row.reservedMicroUsd)}</td>
                        <td className="py-2 text-amber-300">{formatMicroUsd(row.uncertainMicroUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {canReadAccounts && (
        <div className="border-t border-zinc-800 pt-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-medium text-white">Per-Account Usage &amp; Quota Ledger (Owner Only)</h3>
              <p className="text-xs text-zinc-400">
                Every read and export appends an immutable audit event. Local account UUIDs only.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => loadAccountUsage(null)}
                disabled={busy !== null}
                className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
              >
                {busy === 'accounts' ? 'Loading…' : 'Load Account Usage (Audited)'}
              </button>
              {canExportUsage && (
                <button
                  type="button"
                  onClick={exportAccountUsageCsv}
                  disabled={busy !== null}
                  className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                >
                  {busy === 'export' ? 'Exporting…' : 'Export Usage CSV'}
                </button>
              )}
            </div>
          </div>

          {accounts !== null && (
            accounts.length === 0 ? (
              <p className="text-xs text-zinc-400">No account AI usage or quota overrides recorded for this UTC month.</p>
            ) : (
              <div className="space-y-3">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <caption className="sr-only">Per-account AI cost exposure and quota status for selected UTC month</caption>
                    <thead className="border-b border-zinc-800 text-zinc-400">
                      <tr>
                        <th scope="col" className="py-2 pr-4">Account ID</th>
                        <th scope="col" className="py-2 pr-4">AI Status</th>
                        <th scope="col" className="py-2 pr-4">Effective Cap</th>
                        <th scope="col" className="py-2 pr-4">Committed Exposure</th>
                        <th scope="col" className="py-2 pr-4">Attempts / Runs</th>
                        <th scope="col" className="py-2">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-900 font-mono">
                      {accounts.map(acc => (
                        <tr key={acc.accountId}>
                          <td className="py-2 pr-4 text-zinc-200">{acc.accountId}</td>
                          <td className="py-2 pr-4 text-zinc-200">
                            {acc.aiPaused ? 'AI Paused' : 'Active'}
                          </td>
                          <td className="py-2 pr-4 text-zinc-200">
                            {acc.effectiveCapMicroUsd !== null
                              ? formatMicroUsd(acc.effectiveCapMicroUsd)
                              : 'No active policy'}
                          </td>
                          <td className="py-2 pr-4 text-zinc-100">
                            {formatMicroUsd(acc.committedExposureMicroUsd)}
                          </td>
                          <td className="py-2 pr-4 text-zinc-300">
                            {acc.attemptCount} / {acc.runCount}
                          </td>
                          <td className="py-2">
                            <button
                              type="button"
                              onClick={() => inspectAccount(acc.accountId)}
                              disabled={busy !== null}
                              className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                            >
                              Inspect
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
                    className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    Load Next Page
                  </button>
                )}
              </div>
            )
          )}

          {selectedDetail && (
            <div className="rounded border border-zinc-800 bg-black p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
                <div>
                  <h4 className="text-sm font-medium text-white">
                    Account Detail: <span className="font-mono">{selectedDetail.accountId}</span>
                  </h4>
                  <p className="text-xs text-zinc-400">
                    UTC {selectedDetail.periodKey} · Exposure {formatMicroUsd(selectedDetail.totals.committedExposureMicroUsd)} ·
                    Available:{' '}
                    {selectedDetail.totals.availableMicroUsd !== null
                      ? formatMicroUsd(selectedDetail.totals.availableMicroUsd)
                      : 'No active policy'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedDetail(null)}
                  className="rounded border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-900"
                >
                  Close Detail
                </button>
              </div>

              {canManageBudgets && (
                <form onSubmit={saveAccountQuota} className="grid gap-3 md:grid-cols-2">
                  <div>
                    <label htmlFor="quota-cap-input" className="block text-xs text-zinc-400">
                      Scoped Cap (micro-USD)
                    </label>
                    <input
                      id="quota-cap-input"
                      type="text"
                      value={quotaCapMicroUsd}
                      onChange={e => setQuotaCapMicroUsd(e.target.value)}
                      className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                    />
                  </div>
                  <div>
                    <label htmlFor="quota-expiry-input" className="block text-xs text-zinc-400">
                      Override Expiry (ISO UTC, optional)
                    </label>
                    <input
                      id="quota-expiry-input"
                      type="text"
                      value={quotaExpiresAt}
                      onChange={e => setQuotaExpiresAt(e.target.value)}
                      placeholder="2026-12-31T23:59:59Z"
                      className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label htmlFor="quota-reason-input" className="block text-xs text-zinc-400">
                      Audit Reason (required)
                    </label>
                    <input
                      id="quota-reason-input"
                      type="text"
                      value={quotaReason}
                      onChange={e => setQuotaReason(e.target.value)}
                      placeholder="Scoped pilot adjustment or AI-only pause reason"
                      className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-zinc-200">
                    <input
                      type="checkbox"
                      checked={quotaAiPaused}
                      onChange={e => setQuotaAiPaused(e.target.checked)}
                    />
                    Pause AI only (manual workspace stays accessible)
                  </label>
                  <label className="flex items-center gap-2 text-xs text-zinc-200">
                    <input
                      type="checkbox"
                      checked={quotaStepUp}
                      onChange={e => setQuotaStepUp(e.target.checked)}
                    />
                    Confirm MFA (aal2) step-up authorization
                  </label>
                  <div className="md:col-span-2">
                    <button
                      type="submit"
                      disabled={busy !== null}
                      className="rounded border border-zinc-600 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50"
                    >
                      {busy === 'quota' ? 'Saving…' : 'Save Scoped Account Quota'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
