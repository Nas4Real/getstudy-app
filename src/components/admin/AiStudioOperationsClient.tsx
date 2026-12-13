'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { canRolePerform } from '@/lib/ai/studio';

export interface StudioEndpointItem {
  readonly endpointId: string;
  readonly provider: string;
  readonly modelRevision: string;
  readonly modality: string;
  readonly region: string;
  readonly retentionPolicy: string;
  readonly approvalStatus: string;
  readonly inputNanoUsdPerToken: number;
  readonly outputNanoUsdPerToken: number;
  readonly expiresAt: string;
}

export interface StudioBudgetItem {
  readonly periodKeyUtc: string;
  readonly policyConfigured: boolean;
  readonly globalCapMicroUsd: number;
  readonly studentPoolMicroUsd: number;
  readonly sharedPoolMicroUsd: number;
  readonly defaultAccountCapMicroUsd: number;
  readonly settledMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly uncertainMicroUsd: number;
  readonly totalExposureMicroUsd: number;
}

export interface StudioUncertainAttemptItem {
  readonly attemptId: string;
  readonly endpointId: string;
  readonly capability: string;
  readonly periodKey: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
  readonly reservedMicroUsd: number;
  readonly httpStatus: number | null;
  readonly createdAt: string;
}

interface AiStudioOperationsClientProps {
  readonly actorRole: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
}

function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(6)}`;
}

export function AiStudioOperationsClient({
  actorRole,
  endpoints,
  budget,
  uncertainAttempts,
}: AiStudioOperationsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [stepUpConfirmed, setStepUpConfirmed] = useState(false);

  // Budget policy inputs initialized from live primary DB policy and kept in sync after router.refresh() (F-02).
  const [globalCap, setGlobalCap] = useState(String(budget.globalCapMicroUsd));
  const [studentPool, setStudentPool] = useState(String(budget.studentPoolMicroUsd));
  const [sharedPool, setSharedPool] = useState(String(budget.sharedPoolMicroUsd));
  const [defaultAccountCap, setDefaultAccountCap] = useState(String(budget.defaultAccountCapMicroUsd));

  useEffect(() => {
    setGlobalCap(String(budget.globalCapMicroUsd));
    setStudentPool(String(budget.studentPoolMicroUsd));
    setSharedPool(String(budget.sharedPoolMicroUsd));
    setDefaultAccountCap(String(budget.defaultAccountCapMicroUsd));
  }, [
    budget.globalCapMicroUsd,
    budget.studentPoolMicroUsd,
    budget.sharedPoolMicroUsd,
    budget.defaultAccountCapMicroUsd,
  ]);

  // Per-attempt reconciliation draft inputs
  const [reconcileDrafts, setReconcileDrafts] = useState<
    Record<string, { receiptId: string; finalState: 'settled' | 'failed_unbilled'; inputTokens: string; outputTokens: string }>
  >({});

  const canApproveEndpoint = canRolePerform(actorRole, 'ai.endpoint.approve');
  const canDisable = canRolePerform(actorRole, 'ai.emergency.disable');
  const canManageBudget = canRolePerform(actorRole, 'ai.budget.manage');
  const canReconcile = canRolePerform(actorRole, 'ai.reconcile');

  function getDraft(attempt: StudioUncertainAttemptItem) {
    return (
      reconcileDrafts[attempt.attemptId] ?? {
        receiptId: '',
        finalState: 'failed_unbilled' as const,
        inputTokens: String(attempt.estInputTokens),
        outputTokens: String(attempt.estOutputTokens),
      }
    );
  }

  function updateDraft(
    attempt: StudioUncertainAttemptItem,
    patch: Partial<{ receiptId: string; finalState: 'settled' | 'failed_unbilled'; inputTokens: string; outputTokens: string }>,
  ) {
    const current = getDraft(attempt);
    setReconcileDrafts(prev => ({
      ...prev,
      [attempt.attemptId]: { ...current, ...patch },
    }));
  }

  function requireReason(): string | null {
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      setStatusMessage({ kind: 'error', text: 'Enter an operational audit reason first.' });
      return null;
    }
    return trimmed;
  }

  async function postAdmin(key: string, path: string, body: unknown) {
    setBusyKey(key);
    setStatusMessage(null);
    try {
      const res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const err = typeof payload.error === 'string' ? payload.error : `http_${res.status}`;
        const detail = Array.isArray(payload.errors) ? `: ${payload.errors.join('; ')}` : '';
        setStatusMessage({ kind: 'error', text: `Operation rejected (${err}${detail})` });
        return;
      }
      setStatusMessage({ kind: 'ok', text: `Operation applied (${key}). Refreshing primary database view.` });
      setReason('');
      setStepUpConfirmed(false);
      router.refresh();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error communicating with AI Studio API.' });
    } finally {
      setBusyKey(null);
    }
  }

  function parseNonNegInt(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  return (
    <div className="space-y-8">
      {(canApproveEndpoint || canDisable || canManageBudget || canReconcile) && (
        <section
          aria-labelledby="ops-context-heading"
          className="rounded-lg border border-zinc-800 bg-zinc-950 p-5 space-y-4"
        >
          <div>
            <h2 id="ops-context-heading" className="text-base font-medium text-white">
              Endpoint, Budget &amp; Reconciliation Controls
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Non-zero budget caps, endpoint approvals, and ledger reconciliations require a live MFA (aal2) session and audit reason. Emergency $0 freezes and endpoint revocations apply immediately.
            </p>
          </div>

          <div className="grid gap-3 md:grid-cols-[1fr_auto] items-end">
            <div>
              <label htmlFor="studio-ops-reason" className="block text-xs font-medium text-zinc-300">
                Operational audit reason (1–500 chars)
              </label>
              <input
                id="studio-ops-reason"
                type="text"
                maxLength={500}
                value={reason}
                onChange={e => setReason(e.target.value)}
                placeholder="e.g. Emergency $0 cap freeze or verified OpenRouter receipt"
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus:outline-none"
              />
            </div>

            <label className="flex items-center gap-2 rounded-md border border-zinc-800 bg-black px-3 py-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={stepUpConfirmed}
                onChange={e => setStepUpConfirmed(e.target.checked)}
                className="h-4 w-4 rounded border-zinc-600 bg-zinc-900"
              />
              Confirm MFA (`aal2`) step-up
            </label>
          </div>

          {statusMessage && (
            <p
              role="status"
              aria-live="polite"
              className={
                statusMessage.kind === 'ok'
                  ? 'rounded-md border border-emerald-800 bg-emerald-950/60 px-3 py-2 text-xs text-emerald-200'
                  : 'rounded-md border border-amber-800 bg-amber-950/60 px-3 py-2 text-xs text-amber-200'
              }
            >
              {statusMessage.text}
            </p>
          )}
        </section>
      )}

      <section aria-labelledby="endpoints-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
        <h2 id="endpoints-heading" className="text-base font-medium text-white">
          Endpoint Approvals
        </h2>
        {endpoints.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-400">
            No external endpoints registered. Runtime operates in local retrieval-only mode with $0 external spend.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Registered model endpoints and approval controls</caption>
              <thead className="border-b border-zinc-800 text-xs uppercase text-zinc-400">
                <tr>
                  <th scope="col" className="py-2 pr-4">Endpoint ID</th>
                  <th scope="col" className="py-2 pr-4">Provider / Revision</th>
                  <th scope="col" className="py-2 pr-4">Region / Retention</th>
                  <th scope="col" className="py-2 pr-4">Price (nano-USD/token)</th>
                  <th scope="col" className="py-2 pr-4">Status</th>
                  {(canDisable || canApproveEndpoint) && <th scope="col" className="py-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {endpoints.map(ep => (
                  <tr key={ep.endpointId}>
                    <td className="py-3 pr-4 font-mono text-zinc-200">{ep.endpointId}</td>
                    <td className="py-3 pr-4 text-zinc-300">
                      {ep.provider} / <span className="font-mono">{ep.modelRevision}</span>
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-300">
                      {ep.region} · {ep.retentionPolicy}
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-300">
                      in: {ep.inputNanoUsdPerToken} / out: {ep.outputNanoUsdPerToken}
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-200">{ep.approvalStatus}</td>
                    {(canDisable || canApproveEndpoint) && (
                      <td className="py-3 text-right space-x-2">
                        {canDisable && ep.approvalStatus !== 'quarantined' && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              const trimmed = requireReason();
                              if (!trimmed) return;
                              void postAdmin(
                                `endpoint:quarantine:${ep.endpointId}`,
                                `/api/admin/ai/endpoints/${encodeURIComponent(ep.endpointId)}/status`,
                                { approvalStatus: 'quarantined', stepUpConfirmed: false, reason: trimmed },
                              );
                            }}
                            className="rounded-md border border-amber-700 bg-amber-950 px-2.5 py-1 text-xs text-amber-200 hover:bg-amber-900 disabled:opacity-50"
                          >
                            Quarantine
                          </button>
                        )}
                        {canDisable && ep.approvalStatus !== 'revoked' && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              const trimmed = requireReason();
                              if (!trimmed) return;
                              void postAdmin(
                                `endpoint:revoke:${ep.endpointId}`,
                                `/api/admin/ai/endpoints/${encodeURIComponent(ep.endpointId)}/status`,
                                { approvalStatus: 'revoked', stepUpConfirmed: false, reason: trimmed },
                              );
                            }}
                            className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                          >
                            Revoke
                          </button>
                        )}
                        {canApproveEndpoint && ep.approvalStatus !== 'approved' && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              const trimmed = requireReason();
                              if (!trimmed) return;
                              void postAdmin(
                                `endpoint:approve:${ep.endpointId}`,
                                `/api/admin/ai/endpoints/${encodeURIComponent(ep.endpointId)}/status`,
                                { approvalStatus: 'approved', stepUpConfirmed, reason: trimmed },
                              );
                            }}
                            className="rounded-md border border-zinc-600 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
                          >
                            Approve (aal2)
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {canManageBudget && (
        <section aria-labelledby="budget-ops-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 id="budget-ops-heading" className="text-base font-medium text-white">
                UTC Budget Cap Governance ({budget.periodKeyUtc})
              </h2>
              <p className="mt-1 text-xs text-zinc-400">
                Active cap: {formatMicroUsd(budget.globalCapMicroUsd)} · Current exposure: {formatMicroUsd(budget.totalExposureMicroUsd)} (values below are integer micro-USD; 1,000,000 = $1.00).
              </p>
            </div>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => {
                const trimmed = requireReason();
                if (!trimmed) return;
                void postAdmin('budget:freeze', '/api/admin/ai/budget', {
                  periodKey: budget.periodKeyUtc,
                  globalCapMicroUsd: 0,
                  studentPoolMicroUsd: 0,
                  sharedPoolMicroUsd: 0,
                  defaultAccountCapMicroUsd: 0,
                  stepUpConfirmed: false,
                  reason: trimmed,
                });
              }}
              className="rounded-md border border-amber-700 bg-amber-950 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-900 disabled:opacity-50"
            >
              Emergency $0 Cap Freeze
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-4">
            <label className="text-xs text-zinc-300">
              Global cap (µUSD)
              <input
                type="text"
                inputMode="numeric"
                value={globalCap}
                onChange={e => setGlobalCap(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-2.5 py-1.5 font-mono text-xs text-zinc-100"
              />
            </label>
            <label className="text-xs text-zinc-300">
              Student pool (µUSD)
              <input
                type="text"
                inputMode="numeric"
                value={studentPool}
                onChange={e => setStudentPool(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-2.5 py-1.5 font-mono text-xs text-zinc-100"
              />
            </label>
            <label className="text-xs text-zinc-300">
              Shared pool (µUSD)
              <input
                type="text"
                inputMode="numeric"
                value={sharedPool}
                onChange={e => setSharedPool(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-2.5 py-1.5 font-mono text-xs text-zinc-100"
              />
            </label>
            <label className="text-xs text-zinc-300">
              Default account cap (µUSD)
              <input
                type="text"
                inputMode="numeric"
                value={defaultAccountCap}
                onChange={e => setDefaultAccountCap(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-2.5 py-1.5 font-mono text-xs text-zinc-100"
              />
            </label>
          </div>

          <div>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => {
                const trimmed = requireReason();
                if (!trimmed) return;
                const g = parseNonNegInt(globalCap);
                const sp = parseNonNegInt(studentPool);
                const sh = parseNonNegInt(sharedPool);
                const ac = parseNonNegInt(defaultAccountCap);
                if (g === null || sp === null || sh === null || ac === null) {
                  setStatusMessage({ kind: 'error', text: 'All budget caps must be non-negative integers (micro-USD).' });
                  return;
                }
                void postAdmin('budget:set', '/api/admin/ai/budget', {
                  periodKey: budget.periodKeyUtc,
                  globalCapMicroUsd: g,
                  studentPoolMicroUsd: sp,
                  sharedPoolMicroUsd: sh,
                  defaultAccountCapMicroUsd: ac,
                  stepUpConfirmed,
                  reason: trimmed,
                });
              }}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
            >
              {busyKey === 'budget:set' ? 'Updating...' : 'Apply UTC Budget Policy (aal2)'}
            </button>
          </div>
        </section>
      )}

      {canReconcile && (
        <section aria-labelledby="reconcile-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
          <h2 id="reconcile-heading" className="text-base font-medium text-white">
            Uncertain Attempt Reconciliation Queue ({uncertainAttempts.length})
          </h2>
          {uncertainAttempts.length === 0 ? (
            <p className="mt-3 text-sm text-zinc-400">
              No uncertain quarantined ledger attempts pending reconciliation.
            </p>
          ) : (
            <div className="mt-4 space-y-4">
              {uncertainAttempts.map(att => {
                const draft = getDraft(att);
                return (
                  <div
                    key={att.attemptId}
                    className="rounded-md border border-zinc-800 bg-black p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-300">
                      <span className="font-mono text-zinc-100">{att.attemptId}</span>
                      <span className="font-mono text-zinc-400">
                        {att.endpointId} · {att.periodKey} · Reserved {formatMicroUsd(att.reservedMicroUsd)} · HTTP {att.httpStatus ?? 'timeout'}
                      </span>
                    </div>
                    <div className="grid gap-2 md:grid-cols-[1fr_auto_auto_auto_auto] items-end">
                      <label className="text-xs text-zinc-400">
                        Provider Receipt ID
                        <input
                          type="text"
                          value={draft.receiptId}
                          onChange={e => updateDraft(att, { receiptId: e.target.value })}
                          placeholder="gen-..."
                          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                        />
                      </label>
                      <label className="text-xs text-zinc-400">
                        Final State
                        <select
                          value={draft.finalState}
                          onChange={e =>
                            updateDraft(att, {
                              finalState: e.target.value === 'settled' ? 'settled' : 'failed_unbilled',
                            })
                          }
                          className="mt-1 block rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                        >
                          <option value="failed_unbilled">failed_unbilled</option>
                          <option value="settled">settled</option>
                        </select>
                      </label>
                      <label className="text-xs text-zinc-400">
                        In Tokens
                        <input
                          type="text"
                          inputMode="numeric"
                          value={draft.inputTokens}
                          onChange={e => updateDraft(att, { inputTokens: e.target.value })}
                          className="mt-1 w-24 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                        />
                      </label>
                      <label className="text-xs text-zinc-400">
                        Out Tokens
                        <input
                          type="text"
                          inputMode="numeric"
                          value={draft.outputTokens}
                          onChange={e => updateDraft(att, { outputTokens: e.target.value })}
                          className="mt-1 w-24 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => {
                          const trimmed = requireReason();
                          if (!trimmed) return;
                          const inTok = parseNonNegInt(draft.inputTokens);
                          const outTok = parseNonNegInt(draft.outputTokens);
                          if (!draft.receiptId.trim() || inTok === null || outTok === null) {
                            setStatusMessage({ kind: 'error', text: 'Provide a valid receipt ID and non-negative integer token counts.' });
                            return;
                          }
                          void postAdmin(
                            `reconcile:${att.attemptId}`,
                            `/api/admin/ai/reconciliation/${att.attemptId}`,
                            {
                              receiptId: draft.receiptId.trim(),
                              finalState: draft.finalState,
                              inputTokens: inTok,
                              outputTokens: outTok,
                              stepUpConfirmed,
                              reason: trimmed,
                            },
                          );
                        }}
                        className="rounded border border-zinc-600 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
                      >
                        Reconcile (aal2)
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
