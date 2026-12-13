'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { canRolePerform } from '@/lib/ai/studio';

export interface StudioEmergencyControlItem {
  readonly controlKey: string;
  readonly disabled: boolean;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface StudioRevisionItem {
  readonly revisionId: string;
  readonly environment: string;
  readonly versionNumber: number;
  readonly draftRevision: number;
  readonly status: string;
  readonly configSha256: string;
  readonly validationPassed: boolean;
  readonly validationErrors: readonly string[];
  readonly reviewCurrent: boolean;
  readonly evaluatedBinding: string | null;
  readonly evaluatedGeneration: number | null;
  readonly publishedAt: string | null;
  readonly updatedAt: string;
}

interface AiStudioControlsClientProps {
  readonly actorRole: string;
  readonly environment: string;
  readonly activeGeneration: number;
  readonly emergencyControls: readonly StudioEmergencyControlItem[];
  readonly revisions: readonly StudioRevisionItem[];
}

const DEFAULT_LOCAL_DRAFT_CONFIG = {
  schemaVersion: 'ai-studio-config-v1',
  routing: {
    routineTutorEndpointId: null,
    routineTutorBackupEndpointId: null,
  },
  retrieval: {
    embeddingSpaceId: 'e5-small-v1',
    denseFallbackEnabled: false,
    rrfK: 60,
    maxEvidenceSpans: 6,
  },
  prompts: {
    courseExplainerVersion: '1.0.0',
  },
  skills: {
    enabledBuiltins: ['course_explainer_v1'],
  },
  cachePolicy: {
    privateResponseCacheEnabled: false,
    retrievalEpochCacheEnabled: true,
  },
  deferredCapabilities: {
    accountWritesEnabled: false,
    deepRouteEnabled: false,
    visualRouteEnabled: false,
    voiceEnabled: false,
    memoryEnabled: false,
  },
} as const;

export function AiStudioControlsClient({
  actorRole,
  environment,
  activeGeneration,
  emergencyControls,
  revisions,
}: AiStudioControlsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [stepUpConfirmed, setStepUpConfirmed] = useState(false);

  const canEdit = canRolePerform(actorRole, 'ai.config.edit');
  const canPublish = canRolePerform(actorRole, 'ai.config.publish');
  const canDisable = canRolePerform(actorRole, 'ai.emergency.disable');
  const canExport = canRolePerform(actorRole, 'ai.usage.export');

  async function callAdminJson(key: string, path: string, method: 'POST' | 'PATCH', body?: unknown) {
    setBusyKey(key);
    setStatusMessage(null);
    try {
      const res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const err = typeof payload.error === 'string' ? payload.error : `http_${res.status}`;
        const detail = Array.isArray(payload.errors) ? `: ${payload.errors.join('; ')}` : '';
        setStatusMessage({ kind: 'error', text: `Action rejected (${err}${detail})` });
        return;
      }
      if (payload.valid === false) {
        const detail = Array.isArray(payload.errors) && payload.errors.length > 0
          ? `: ${payload.errors.join('; ')}`
          : '';
        setStatusMessage({ kind: 'error', text: `Draft validation failed${detail}` });
        router.refresh();
        return;
      }
      setStatusMessage({ kind: 'ok', text: `Action succeeded (${key}). Refreshing primary database view.` });
      setReason('');
      setStepUpConfirmed(false);
      router.refresh();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error communicating with AI Studio API.' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleExportAuditCsv() {
    setBusyKey('audit:export');
    setStatusMessage(null);
    try {
      const res = await fetch('/api/admin/ai/audit/export?limit=200', {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const err = typeof payload.error === 'string' ? payload.error : `http_${res.status}`;
        setStatusMessage({ kind: 'error', text: `Audit export rejected (${err})` });
        return;
      }
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = 'getstudy-ai-audit.csv';
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      setStatusMessage({ kind: 'ok', text: 'Exported audit CSV and recorded audit event. Refreshing view.' });
      router.refresh();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error exporting audit CSV.' });
    } finally {
      setBusyKey(null);
    }
  }

  function requireReason(): string | null {
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      setStatusMessage({ kind: 'error', text: 'Enter an audit reason before executing an admin action.' });
      return null;
    }
    return trimmed;
  }

  return (
    <div className="space-y-8">
      {(canEdit || canPublish || canDisable || canExport) && (
        <section
          aria-labelledby="operator-bar-heading"
          className="rounded-lg border border-zinc-800 bg-zinc-950 p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 id="operator-bar-heading" className="text-base font-medium text-white">
                Operator Action Context
              </h2>
              <p className="mt-1 text-xs text-zinc-400">
                Every mutation requires a durable audit reason. Publish, rollback, and re-enable actions require a live MFA (`aal2`) session.
              </p>
            </div>
            {canExport && (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleExportAuditCsv()}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
              >
                {busyKey === 'audit:export' ? 'Exporting...' : 'Export Audit CSV'}
              </button>
            )}
          </div>

          <div className="grid gap-3 md:grid-cols-[1fr_auto] items-end">
            <div>
              <label htmlFor="studio-audit-reason" className="block text-xs font-medium text-zinc-300">
                Audit reason (1–500 chars)
              </label>
              <input
                id="studio-audit-reason"
                type="text"
                maxLength={500}
                value={reason}
                onChange={e => setReason(e.target.value)}
                placeholder="e.g. Incident pause or local retrieval config draft"
                className="mt-1 w-full rounded-md border border-zinc-700 bg-black px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus:outline-none"
              />
            </div>

            {canPublish && (
              <label className="flex items-center gap-2 rounded-md border border-zinc-800 bg-black px-3 py-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={stepUpConfirmed}
                  onChange={e => setStepUpConfirmed(e.target.checked)}
                  className="h-4 w-4 rounded border-zinc-600 bg-zinc-900"
                />
                Confirm MFA (`aal2`) step-up
              </label>
            )}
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

      <section aria-labelledby="controls-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
        <h2 id="controls-heading" className="text-base font-medium text-white">
          Emergency Kill-Switches
        </h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Current live emergency controls from primary PostgreSQL</caption>
            <thead className="border-b border-zinc-800 text-xs uppercase text-zinc-400">
              <tr>
                <th scope="col" className="py-2 pr-4">Control</th>
                <th scope="col" className="py-2 pr-4">State</th>
                <th scope="col" className="py-2 pr-4">Reason</th>
                {(canDisable || canPublish) && <th scope="col" className="py-2 text-right">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {emergencyControls.map(ctrl => {
                const nextDisabled = !ctrl.disabled;
                const allowed = nextDisabled ? canDisable : canPublish;
                const actionKey = `control:${ctrl.controlKey}`;
                return (
                  <tr key={ctrl.controlKey}>
                    <td className="py-3 pr-4 font-mono text-zinc-200">{ctrl.controlKey}</td>
                    <td className="py-3 pr-4 font-mono text-xs">
                      <span
                        className={
                          ctrl.disabled
                            ? 'rounded border border-amber-700 bg-amber-950 px-2 py-0.5 text-amber-200'
                            : 'rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-200'
                        }
                      >
                        {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                      </span>
                    </td>
                    <td className="py-3 pr-4 text-zinc-300">{ctrl.reason}</td>
                    {(canDisable || canPublish) && (
                      <td className="py-3 text-right">
                        {allowed ? (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              const trimmed = requireReason();
                              if (!trimmed) return;
                              void callAdminJson(actionKey, '/api/admin/ai/controls', 'POST', {
                                controlKey: ctrl.controlKey,
                                disabled: nextDisabled,
                                stepUpConfirmed: nextDisabled ? false : stepUpConfirmed,
                                reason: trimmed,
                              });
                            }}
                            className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                          >
                            {busyKey === actionKey
                              ? 'Applying...'
                              : nextDisabled
                                ? 'Emergency Disable'
                                : 'Re-enable (aal2)'}
                          </button>
                        ) : (
                          <span className="text-xs text-zinc-500">Read-only</span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="revisions-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 id="revisions-heading" className="text-base font-medium text-white">
              Config Revisions ({environment} · Generation {activeGeneration})
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Publish requires server validation, an active passing review binding matching generation {activeGeneration}, and MFA step-up.
            </p>
          </div>
          {canEdit && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => {
                const trimmed = requireReason();
                if (!trimmed) return;
                void callAdminJson('draft:create', '/api/admin/ai/drafts', 'POST', {
                  environment,
                  config: DEFAULT_LOCAL_DRAFT_CONFIG,
                  reason: trimmed,
                });
              }}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
            >
              {busyKey === 'draft:create' ? 'Creating...' : 'Create Local-Only Draft'}
            </button>
          )}
        </div>

        {revisions.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-400">
            No configuration revisions created for this environment yet.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">AI Studio configuration revisions and release actions</caption>
              <thead className="border-b border-zinc-800 text-xs uppercase text-zinc-400">
                <tr>
                  <th scope="col" className="py-2 pr-4">Version</th>
                  <th scope="col" className="py-2 pr-4">Status</th>
                  <th scope="col" className="py-2 pr-4">Validation / Review</th>
                  <th scope="col" className="py-2 pr-4">Config SHA-256</th>
                  {(canEdit || canPublish) && <th scope="col" className="py-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {revisions.map(rev => {
                  const reviewReady =
                    rev.reviewCurrent &&
                    rev.evaluatedGeneration === activeGeneration &&
                    rev.evaluatedBinding !== null;
                  return (
                  <tr key={rev.revisionId}>
                    <td className="py-3 pr-4 font-mono text-zinc-200">
                      v{rev.versionNumber} <span className="text-xs text-zinc-500">(rev {rev.draftRevision})</span>
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-200">{rev.status}</td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-300">
                      <div>
                        {rev.validationPassed ? 'valid' : 'unvalidated'} ·{' '}
                        {reviewReady ? 'review_current' : 'review_required'}
                      </div>
                      {rev.validationErrors.length > 0 && (
                        <p className="mt-1 text-amber-300">{rev.validationErrors.join('; ')}</p>
                      )}
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-400">
                      {rev.configSha256.slice(0, 12)}…
                    </td>
                    {(canEdit || canPublish) && (
                      <td className="py-3 text-right space-x-2">
                        {canEdit && (rev.status === 'draft' || rev.status === 'validated') && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() =>
                              void callAdminJson(
                                `validate:${rev.revisionId}`,
                                `/api/admin/ai/drafts/${rev.revisionId}/validate`,
                                'POST',
                              )
                            }
                            className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                          >
                            Validate
                          </button>
                        )}
                        {canPublish &&
                          rev.status === 'validated' &&
                          reviewReady && (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => {
                                const trimmed = requireReason();
                                if (!trimmed) return;
                                void callAdminJson(
                                  `publish:${rev.revisionId}`,
                                  `/api/admin/ai/revisions/${rev.revisionId}/publish`,
                                  'POST',
                                  {
                                    expectedGeneration: activeGeneration,
                                    stepUpConfirmed,
                                    reason: trimmed,
                                    reviewBinding: rev.evaluatedBinding,
                                  },
                                );
                              }}
                              className="rounded-md border border-zinc-600 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
                            >
                              Publish (aal2)
                            </button>
                          )}
                        {canPublish && rev.status === 'superseded' && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              const trimmed = requireReason();
                              if (!trimmed) return;
                              void callAdminJson(`rollback:${rev.revisionId}`, '/api/admin/ai/rollback', 'POST', {
                                environment,
                                targetRevisionId: rev.revisionId,
                                expectedGeneration: activeGeneration,
                                stepUpConfirmed,
                                reason: trimmed,
                              });
                            }}
                            className="rounded-md border border-amber-700 bg-amber-950 px-2.5 py-1 text-xs text-amber-200 hover:bg-amber-900 disabled:opacity-50"
                          >
                            Rollback (aal2)
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
