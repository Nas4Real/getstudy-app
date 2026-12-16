'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Download,
  Edit3,
  Lock,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { canRolePerform, validateStudioConfig, type StudioConfigPayload } from '@/lib/ai/studio';
import {
  evaluateBackupSelectionEligibility,
  evaluatePrimaryRoutingEligibility,
  formatCostPerThousandTurns,
  partitionRoutingEndpoints,
} from '@/lib/ai/studio-models';
import { ModelProviderBadge } from './ModelProviderIcon';
import {
  DEFAULT_LOCAL_DRAFT_CONFIG,
  formatNanoUsdPerMillion,
  normalizeStudioConfig,
  parseStrictPosInt,
  type AuditSummary,
  type StudioEmergencyControlItem,
  type StudioEndpointItem,
  type StudioRevisionItem,
} from './aiStudioTypes';

export type { StudioEmergencyControlItem, StudioRevisionItem };

interface AiStudioControlsClientProps {
  readonly view: 'routing' | 'safety';
  readonly actorRole: string;
  readonly environment: string;
  readonly fetchedAtUtc: string;
  readonly activeGeneration: number;
  readonly emergencyControls: readonly StudioEmergencyControlItem[];
  readonly revisions: readonly StudioRevisionItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly recentAudit: readonly AuditSummary[];
  readonly onInspectRevision?: (revisionId: string) => void;
}

function getRevisionStatusBadge(status: string): string {
  switch (status) {
    case 'published':
    case 'active':
      return 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300';
    case 'validated':
      return 'bg-sky-500/10 border-sky-500/30 text-sky-300';
    case 'superseded':
      return 'bg-amber-500/10 border-amber-500/30 text-amber-200';
    default:
      return 'bg-black border-white/[0.12] text-zinc-300';
  }
}

function humanControlTitle(controlKey: string): string {
  switch (controlKey) {
    case 'global_ai_disabled':
      return 'Global AI';
    case 'external_inference_disabled':
      return 'External AI Models';
    case 'ingestion_disabled':
      return 'Document Indexing';
    default:
      return controlKey;
  }
}

export function AiStudioControlsClient({
  view,
  actorRole,
  environment,
  fetchedAtUtc,
  activeGeneration,
  emergencyControls,
  revisions,
  endpoints,
  recentAudit,
  onInspectRevision,
}: AiStudioControlsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [stepUpConfirmed, setStepUpConfirmed] = useState(false);

  // Draft Config Editor state
  const [editingRevisionId, setEditingRevisionId] = useState<string | null>(null);
  const [showAdvancedRetrieval, setShowAdvancedRetrieval] = useState(false);
  const [primaryEndpointId, setPrimaryEndpointId] = useState<string>('');
  const [backupEndpointId, setBackupEndpointId] = useState<string>('');
  const [denseFallbackEnabled, setDenseFallbackEnabled] = useState<boolean>(
    DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.denseFallbackEnabled,
  );
  const [rrfKInput, setRrfKInput] = useState<string>(String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.rrfK));
  const [maxSpansInput, setMaxSpansInput] = useState<string>(
    String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.maxEvidenceSpans),
  );
  const [promptVersion, setPromptVersion] = useState<string>(
    DEFAULT_LOCAL_DRAFT_CONFIG.prompts.courseExplainerVersion,
  );
  const [epochCacheEnabled, setEpochCacheEnabled] = useState<boolean>(
    DEFAULT_LOCAL_DRAFT_CONFIG.cachePolicy.retrievalEpochCacheEnabled,
  );

  const canEdit = canRolePerform(actorRole, 'ai.config.edit');
  const canPublish = canRolePerform(actorRole, 'ai.config.publish');
  const canDisable = canRolePerform(actorRole, 'ai.emergency.disable');
  const canExport = canRolePerform(actorRole, 'ai.usage.export');

  const endpointMap = useMemo(() => {
    const map = new Map<string, StudioEndpointItem>();
    for (const ep of endpoints) map.set(ep.endpointId, ep);
    return map;
  }, [endpoints]);

  const editingRevision = useMemo(
    () =>
      editingRevisionId
        ? revisions.find(
            rev =>
              rev.revisionId === editingRevisionId &&
              (rev.status === 'draft' || rev.status === 'validated'),
          ) ?? null
        : null,
    [editingRevisionId, revisions],
  );

  useEffect(() => {
    if (editingRevisionId && !editingRevision) {
      setEditingRevisionId(null);
    }
  }, [editingRevisionId, editingRevision]);

  const draftCandidate = useMemo(() => {
    const parsedRrfK = parseStrictPosInt(rrfKInput, 200);
    const parsedMaxSpans = parseStrictPosInt(maxSpansInput, 12);
    const primary = primaryEndpointId.trim() || null;
    const backup = primary !== null && backupEndpointId.trim() ? backupEndpointId.trim() : null;

    const errors: string[] = [];
    if (parsedRrfK === null) errors.push('RRF K must be an integer between 1 and 200');
    if (parsedMaxSpans === null) errors.push('Max evidence spans must be an integer between 1 and 12');

    const config: StudioConfigPayload = {
      schemaVersion: 'ai-studio-config-v1',
      routing: {
        routineTutorEndpointId: primary,
        routineTutorBackupEndpointId: backup,
      },
      retrieval: {
        embeddingSpaceId: 'e5-small-v1',
        denseFallbackEnabled,
        rrfK: parsedRrfK ?? -1,
        maxEvidenceSpans: parsedMaxSpans ?? -1,
      },
      prompts: {
        courseExplainerVersion: promptVersion.trim(),
      },
      skills: {
        enabledBuiltins: ['course_explainer_v1'],
      },
      cachePolicy: {
        privateResponseCacheEnabled: false,
        retrievalEpochCacheEnabled: epochCacheEnabled,
      },
      deferredCapabilities: {
        accountWritesEnabled: false,
        deepRouteEnabled: false,
        visualRouteEnabled: false,
        voiceEnabled: false,
        memoryEnabled: false,
      },
    };

    const schemaCheck = validateStudioConfig(config);
    const combinedErrors = Array.from(new Set([...errors, ...schemaCheck.errors]));
    return {
      config,
      valid: combinedErrors.length === 0,
      errors: combinedErrors,
    };
  }, [
    primaryEndpointId,
    backupEndpointId,
    denseFallbackEnabled,
    rrfKInput,
    maxSpansInput,
    promptVersion,
    epochCacheEnabled,
  ]);

  function loadRevisionIntoEditor(rev: StudioRevisionItem) {
    const cfg = normalizeStudioConfig(rev.configJson);
    setEditingRevisionId(rev.revisionId);
    setPrimaryEndpointId(cfg.routing.routineTutorEndpointId ?? '');
    setBackupEndpointId(cfg.routing.routineTutorBackupEndpointId ?? '');
    setDenseFallbackEnabled(cfg.retrieval.denseFallbackEnabled);
    setRrfKInput(String(cfg.retrieval.rrfK));
    setMaxSpansInput(String(cfg.retrieval.maxEvidenceSpans));
    setPromptVersion(cfg.prompts.courseExplainerVersion);
    setEpochCacheEnabled(cfg.cachePolicy.retrievalEpochCacheEnabled);
    setShowAdvancedRetrieval(true);
    setStatusMessage({
      kind: 'ok',
      text: `Editing v${rev.versionNumber} (rev ${rev.draftRevision}). Adjust settings and save.`,
    });
  }

  function resetDraftEditor() {
    setEditingRevisionId(null);
    setPrimaryEndpointId('');
    setBackupEndpointId('');
    setDenseFallbackEnabled(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.denseFallbackEnabled);
    setRrfKInput(String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.rrfK));
    setMaxSpansInput(String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.maxEvidenceSpans));
    setPromptVersion(DEFAULT_LOCAL_DRAFT_CONFIG.prompts.courseExplainerVersion);
    setEpochCacheEnabled(DEFAULT_LOCAL_DRAFT_CONFIG.cachePolicy.retrievalEpochCacheEnabled);
  }

  function handlePrimaryChange(nextPrimary: string) {
    setPrimaryEndpointId(nextPrimary);
    if (!nextPrimary || nextPrimary === backupEndpointId) {
      setBackupEndpointId('');
    }
  }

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
        return false;
      }
      if (payload.valid === false) {
        const detail =
          Array.isArray(payload.errors) && payload.errors.length > 0
            ? `: ${payload.errors.join('; ')}`
            : '';
        setStatusMessage({ kind: 'error', text: `Validation failed${detail}` });
        router.refresh();
        return false;
      }
      setStatusMessage({ kind: 'ok', text: `Saved (${key}). View refreshed.` });
      setReason('');
      setStepUpConfirmed(false);
      router.refresh();
      return true;
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error communicating with AI Studio API.' });
      return false;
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
      setStatusMessage({ kind: 'ok', text: 'Audit CSV exported.' });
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
      setStatusMessage({ kind: 'error', text: 'Enter a short reason before running this action.' });
      return null;
    }
    return trimmed;
  }

  async function handleSubmitDraftEditor(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = requireReason();
    if (!trimmed) return;
    if (!draftCandidate.valid) {
      setStatusMessage({
        kind: 'error',
        text: `Fix errors before saving: ${draftCandidate.errors.join('; ')}`,
      });
      return;
    }
    if (editingRevision) {
      const ok = await callAdminJson(
        `draft:update:${editingRevision.revisionId}`,
        `/api/admin/ai/drafts/${encodeURIComponent(editingRevision.revisionId)}`,
        'PATCH',
        {
          expectedDraftRevision: editingRevision.draftRevision,
          config: draftCandidate.config,
          reason: trimmed,
        },
      );
      if (ok) setEditingRevisionId(null);
    } else {
      await callAdminJson('draft:create', '/api/admin/ai/drafts', 'POST', {
        environment,
        config: draftCandidate.config,
        reason: trimmed,
      });
    }
  }

  const selectedPrimaryEndpoint = primaryEndpointId ? endpointMap.get(primaryEndpointId) : undefined;
  const selectedBackupEndpoint = backupEndpointId ? endpointMap.get(backupEndpointId) : undefined;
  const partitionedRouting = useMemo(
    () => partitionRoutingEndpoints(endpoints, fetchedAtUtc, primaryEndpointId.trim() || null),
    [endpoints, fetchedAtUtc, primaryEndpointId],
  );
  const primaryEligibility = useMemo(
    () => (selectedPrimaryEndpoint ? evaluatePrimaryRoutingEligibility(selectedPrimaryEndpoint, fetchedAtUtc) : null),
    [selectedPrimaryEndpoint, fetchedAtUtc],
  );
  const backupEligibility = useMemo(
    () =>
      selectedBackupEndpoint
        ? evaluateBackupSelectionEligibility(
            primaryEndpointId.trim() || null,
            selectedPrimaryEndpoint ?? null,
            selectedBackupEndpoint,
            fetchedAtUtc,
          )
        : null,
    [primaryEndpointId, selectedPrimaryEndpoint, selectedBackupEndpoint, fetchedAtUtc],
  );
  const disabledSwitchesCount = emergencyControls.filter(c => c.disabled).length;

  return (
    <div className="space-y-7">
      {statusMessage && (
        <p
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={
            statusMessage.kind === 'ok'
              ? 'rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm font-semibold text-emerald-200'
              : 'rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3 text-sm font-semibold text-red-200'
          }
        >
          {statusMessage.text}
        </p>
      )}

      {view === 'routing' && (
        <>
          {canEdit && (
            <section
              aria-labelledby="draft-editor-heading"
              className="rounded-2xl bg-[#060609] border border-white/[0.09] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
            >
              <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <h2
                    id="draft-editor-heading"
                    className="text-xl sm:text-2xl font-bold tracking-tight text-white"
                  >
                    {editingRevision
                      ? `Editing Draft v${editingRevision.versionNumber}`
                      : 'Model Selection & Draft Configuration'}
                  </h2>
                  {editingRevision && (
                    <span className="rounded-full border border-white/[0.14] bg-[#050507] px-2.5 py-0.5 text-xs font-semibold text-zinc-200">
                      Rev {editingRevision.draftRevision}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  {editingRevision && (
                    <button
                      type="button"
                      onClick={resetDraftEditor}
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Cancel Edit</span>
                    </button>
                  )}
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
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] px-4 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{busyKey === 'draft:create' ? 'Creating...' : 'Create Local-Only Draft'}</span>
                  </button>
                </div>
              </div>

              <form onSubmit={handleSubmitDraftEditor} className="p-6 space-y-6">
                <div className="grid gap-5 md:grid-cols-2">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="draft-primary-endpoint" className="block text-[15px] font-semibold text-zinc-200">
                        Primary Tutor Model (OpenRouter)
                      </label>
                      <span className="text-xs font-space font-semibold text-zinc-500 tabular-nums">
                        {partitionedRouting.eligiblePrimary.length} routing-ready
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <ModelProviderBadge
                        provider={selectedPrimaryEndpoint?.provider}
                        modelRevision={selectedPrimaryEndpoint?.modelRevision ?? (primaryEndpointId || 'local')}
                      />
                      <select
                        id="draft-primary-endpoint"
                        value={primaryEndpointId}
                        onChange={e => handlePrimaryChange(e.target.value)}
                        className="flex-1 min-w-0 h-11 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm font-medium text-white focus:border-white/35 focus:outline-none transition-colors"
                      >
                        <option value="">None — Local Retrieval Only ($0)</option>
                        {primaryEndpointId && !endpointMap.has(primaryEndpointId) && (
                          <option value={primaryEndpointId}>{primaryEndpointId} (not registered)</option>
                        )}
                        {partitionedRouting.eligiblePrimary.length > 0 && (
                          <optgroup label="Routing-Ready (Approved ZDR)">
                            {partitionedRouting.eligiblePrimary.map(({ endpoint: ep }) => (
                              <option key={ep.endpointId} value={ep.endpointId}>
                                {ep.endpointId} · {ep.modelRevision} ({formatCostPerThousandTurns(ep.inputNanoUsdPerToken, ep.outputNanoUsdPerToken)})
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {partitionedRouting.ineligiblePrimary.length > 0 && (
                          <optgroup label="Not Eligible (Will Fail Validation)">
                            {partitionedRouting.ineligiblePrimary.map(({ endpoint: ep }) => (
                              <option key={ep.endpointId} value={ep.endpointId}>
                                {ep.endpointId} · {ep.modelRevision} ({ep.approvalStatus})
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </div>

                    {primaryEndpointId && !selectedPrimaryEndpoint && (
                      <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs font-medium text-red-200">
                        Endpoint &ldquo;{primaryEndpointId}&rdquo; is not registered in AI Studio — server validation will reject this draft.
                      </div>
                    )}

                    {selectedPrimaryEndpoint && primaryEligibility && (
                      <div
                        className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 bg-[#000000] ${
                          primaryEligibility.eligible
                            ? 'border-emerald-500/30 text-emerald-200'
                            : 'border-amber-500/35 text-amber-200'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                          <span>
                            {selectedPrimaryEndpoint.provider} · {selectedPrimaryEndpoint.region} ·{' '}
                            {selectedPrimaryEndpoint.retentionPolicy}
                          </span>
                          <span className="tabular-nums font-mono">
                            {formatNanoUsdPerMillion(selectedPrimaryEndpoint.inputNanoUsdPerToken)} /{' '}
                            {formatNanoUsdPerMillion(selectedPrimaryEndpoint.outputNanoUsdPerToken)} (
                            {formatCostPerThousandTurns(
                              selectedPrimaryEndpoint.inputNanoUsdPerToken,
                              selectedPrimaryEndpoint.outputNanoUsdPerToken,
                            )}
                            )
                          </span>
                        </div>
                        <p className="font-medium">
                          {primaryEligibility.eligible
                            ? 'Eligible for server validation.'
                            : `Will fail validation: ${primaryEligibility.reasons.join('; ')}`}
                        </p>
                        {primaryEligibility.warnings.length > 0 && (
                          <p className="text-amber-300/90">{primaryEligibility.warnings[0]}</p>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="draft-backup-endpoint" className="block text-[15px] font-semibold text-zinc-200">
                        Backup Fallback Model (OpenRouter)
                      </label>
                      {primaryEndpointId && (
                        <span className="text-xs font-space font-semibold text-zinc-500 tabular-nums">
                          {partitionedRouting.eligibleBackup.length} compatible
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <ModelProviderBadge
                        provider={selectedBackupEndpoint?.provider}
                        modelRevision={selectedBackupEndpoint?.modelRevision ?? (backupEndpointId || 'local')}
                      />
                      <select
                        id="draft-backup-endpoint"
                        value={backupEndpointId}
                        disabled={!primaryEndpointId}
                        onChange={e => setBackupEndpointId(e.target.value)}
                        className="flex-1 min-w-0 h-11 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm font-medium text-white focus:border-white/35 focus:outline-none disabled:opacity-45 transition-colors"
                      >
                        <option value="">None (No Fallback)</option>
                        {backupEndpointId &&
                          backupEndpointId !== primaryEndpointId &&
                          !endpointMap.has(backupEndpointId) && (
                            <option value={backupEndpointId}>{backupEndpointId} (not registered)</option>
                          )}
                        {partitionedRouting.eligibleBackup.length > 0 && (
                          <optgroup label="Compatible Approved Fallbacks">
                            {partitionedRouting.eligibleBackup.map(({ endpoint: ep }) => (
                              <option key={ep.endpointId} value={ep.endpointId}>
                                {ep.endpointId} · {ep.modelRevision} ({formatCostPerThousandTurns(ep.inputNanoUsdPerToken, ep.outputNanoUsdPerToken)})
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {partitionedRouting.ineligibleBackup.length > 0 && (
                          <optgroup label="Incompatible / Unapproved">
                            {partitionedRouting.ineligibleBackup.map(({ endpoint: ep }) => (
                              <option key={ep.endpointId} value={ep.endpointId}>
                                {ep.endpointId} · {ep.modelRevision} ({ep.approvalStatus})
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </div>

                    {backupEndpointId && !selectedBackupEndpoint && (
                      <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs font-medium text-red-200">
                        Endpoint &ldquo;{backupEndpointId}&rdquo; is not registered in AI Studio — server validation will reject this draft.
                      </div>
                    )}

                    {selectedBackupEndpoint && backupEligibility && (
                      <div
                        className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 bg-[#000000] ${
                          backupEligibility.eligible
                            ? 'border-emerald-500/30 text-emerald-200'
                            : 'border-red-500/35 text-red-200'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                          <span>
                            {selectedBackupEndpoint.provider} · {selectedBackupEndpoint.region} ·{' '}
                            {selectedBackupEndpoint.retentionPolicy}
                          </span>
                          <span className="tabular-nums font-mono">
                            {formatNanoUsdPerMillion(selectedBackupEndpoint.inputNanoUsdPerToken)} /{' '}
                            {formatNanoUsdPerMillion(selectedBackupEndpoint.outputNanoUsdPerToken)} (
                            {formatCostPerThousandTurns(
                              selectedBackupEndpoint.inputNanoUsdPerToken,
                              selectedBackupEndpoint.outputNanoUsdPerToken,
                            )}
                            )
                          </span>
                        </div>
                        <p className="font-medium">
                          {backupEligibility.eligible
                            ? 'Parity verified (region, retention & capability match primary).'
                            : `Will fail validation: ${backupEligibility.reasons.join('; ')}`}
                        </p>
                        {backupEligibility.warnings.length > 0 && (
                          <p className="text-amber-300/90">{backupEligibility.warnings[0]}</p>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="grid gap-5 md:grid-cols-2 items-end">
                  <label className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.12] bg-[#000000] px-4 py-3 cursor-pointer">
                    <div>
                      <span className="block text-sm font-semibold text-white">Dense Semantic Fallback</span>
                      <span className="block text-xs text-zinc-400">
                        Use local embeddings when keyword search is sparse
                      </span>
                    </div>
                    <input
                      id="draft-dense-fallback"
                      type="checkbox"
                      checked={denseFallbackEnabled}
                      onChange={e => setDenseFallbackEnabled(e.target.checked)}
                      className="h-4 w-4 accent-white shrink-0"
                    />
                  </label>

                  <div>
                    <label htmlFor="studio-audit-reason" className="block text-[15px] font-semibold text-zinc-200">
                      Change Reason (required)
                    </label>
                    <input
                      id="studio-audit-reason"
                      type="text"
                      maxLength={500}
                      value={reason}
                      onChange={e => setReason(e.target.value)}
                      placeholder="e.g. Assign primary model or tune RRF ranking"
                      className="mt-1.5 w-full h-11 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:border-white/35 focus:outline-none transition-colors"
                    />
                  </div>
                </div>

                <div className="border-t border-white/[0.08] pt-4">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedRetrieval(prev => !prev)}
                    aria-expanded={showAdvancedRetrieval}
                    className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-400 hover:text-white transition-colors cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${showAdvancedRetrieval ? 'rotate-180' : ''}`}
                    />
                    <span>Advanced retrieval, prompt &amp; cache settings</span>
                  </button>

                  {showAdvancedRetrieval && (
                    <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <div>
                        <label htmlFor="draft-rrf-k" className="block text-[15px] font-semibold text-zinc-200">
                          RRF K (1–200)
                        </label>
                        <input
                          id="draft-rrf-k"
                          type="text"
                          inputMode="numeric"
                          value={rrfKInput}
                          onChange={e => setRrfKInput(e.target.value)}
                          className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white focus:border-white/35 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label htmlFor="draft-max-spans" className="block text-[15px] font-semibold text-zinc-200">
                          Max Evidence Spans (1–12)
                        </label>
                        <input
                          id="draft-max-spans"
                          type="text"
                          inputMode="numeric"
                          value={maxSpansInput}
                          onChange={e => setMaxSpansInput(e.target.value)}
                          className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white focus:border-white/35 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label htmlFor="draft-prompt-version" className="block text-[15px] font-semibold text-zinc-200">
                          Prompt Version
                        </label>
                        <input
                          id="draft-prompt-version"
                          type="text"
                          maxLength={32}
                          value={promptVersion}
                          onChange={e => setPromptVersion(e.target.value)}
                          className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white focus:border-white/35 focus:outline-none"
                        />
                      </div>

                      <label className="flex items-center justify-between gap-3 h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 self-end cursor-pointer">
                        <span className="text-sm font-medium text-zinc-200">Epoch Cache</span>
                        <input
                          id="draft-epoch-cache"
                          type="checkbox"
                          checked={epochCacheEnabled}
                          onChange={e => setEpochCacheEnabled(e.target.checked)}
                          className="h-4 w-4 accent-white"
                        />
                      </label>

                      <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center gap-2 pt-1 text-xs text-zinc-400">
                        <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.10] bg-[#000000] px-3 py-1.5">
                          <Lock className="w-3.5 h-3.5" /> Embedding: e5-small-v1
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.10] bg-[#000000] px-3 py-1.5">
                          <Lock className="w-3.5 h-3.5" /> Skill: course_explainer_v1
                        </span>
                        <span className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-red-300 font-semibold">
                          <Lock className="w-3.5 h-3.5" /> Private Response Cache: Locked OFF
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.08] pt-5">
                  <div className="flex items-center gap-2 text-sm">
                    {draftCandidate.valid ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                        <span className="font-medium text-emerald-300">Ready to save</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                        <span className="font-medium text-red-300">{draftCandidate.errors[0]}</span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    {canPublish && (
                      <label className="flex items-center gap-2 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 py-2 text-xs font-semibold text-zinc-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={stepUpConfirmed}
                          onChange={e => setStepUpConfirmed(e.target.checked)}
                          className="h-4 w-4 accent-white"
                        />
                        <span>MFA (aal2)</span>
                      </label>
                    )}
                    <button
                      type="button"
                      onClick={resetDraftEditor}
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] px-4 py-2 text-xs font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reset</span>
                    </button>
                    <button
                      type="submit"
                      disabled={busyKey !== null || !draftCandidate.valid}
                      className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-xs font-bold text-black transition-colors disabled:opacity-45 cursor-pointer"
                    >
                      {busyKey?.startsWith('draft:')
                        ? 'Saving...'
                        : editingRevision
                          ? `Update Draft v${editingRevision.versionNumber}`
                          : 'Save Configuration Draft'}
                    </button>
                  </div>
                </div>
              </form>
            </section>
          )}

          <section
            aria-labelledby="revisions-heading"
            className="rounded-2xl bg-[#060609] border border-white/[0.09] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
          >
            <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
              <h2 id="revisions-heading" className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Config Revisions ({revisions.length})
              </h2>
              <span className="text-xs font-space font-semibold text-zinc-400 tabular-nums">
                Generation {activeGeneration}
              </span>
            </div>

            {revisions.length === 0 ? (
              <p className="px-6 py-8 text-sm text-zinc-400">
                No configuration revisions yet. Create a draft above to get started.
              </p>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {revisions.map(rev => {
                  const reviewReady =
                    rev.reviewCurrent &&
                    rev.evaluatedGeneration === activeGeneration &&
                    rev.evaluatedBinding !== null;
                  const cfg = normalizeStudioConfig(rev.configJson);
                  const primaryEp = cfg.routing.routineTutorEndpointId
                    ? endpointMap.get(cfg.routing.routineTutorEndpointId)
                    : undefined;
                  const isEditingThis = editingRevision?.revisionId === rev.revisionId;

                  return (
                    <div
                      key={rev.revisionId}
                      className={`px-6 py-4 flex flex-wrap items-center justify-between gap-4 transition-colors ${
                        isEditingThis ? 'bg-white/[0.04]' : 'hover:bg-white/[0.02]'
                      }`}
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <ModelProviderBadge
                          provider={primaryEp?.provider}
                          modelRevision={primaryEp?.modelRevision ?? (cfg.routing.routineTutorEndpointId ?? 'local')}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm sm:text-base font-bold font-space text-white">
                              v{rev.versionNumber}
                            </span>
                            <span
                              className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${getRevisionStatusBadge(rev.status)}`}
                            >
                              {rev.status}
                            </span>
                            {reviewReady ? (
                              <span className="rounded-full bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
                                Approved
                              </span>
                            ) : (
                              <span className="text-xs font-medium text-zinc-500">
                                {rev.validationPassed ? 'Needs review' : 'Not validated'}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-sm text-zinc-300 truncate">
                            {cfg.routing.routineTutorEndpointId ?? 'Local retrieval only'}
                            {cfg.routing.routineTutorBackupEndpointId
                              ? ` → ${cfg.routing.routineTutorBackupEndpointId}`
                              : ''}{' '}
                            <span className="text-zinc-500 font-mono text-xs">
                              · k={cfg.retrieval.rrfK} · {cfg.retrieval.maxEvidenceSpans} spans
                            </span>
                          </p>
                          {rev.validationErrors.length > 0 && (
                            <p className="mt-1 text-xs font-semibold text-red-300">
                              {rev.validationErrors.join('; ')}
                            </p>
                          )}
                        </div>
                      </div>

                      {(canEdit || canPublish || onInspectRevision) && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {onInspectRevision && (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => onInspectRevision(rev.revisionId)}
                              className="rounded-full border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              Review
                            </button>
                          )}
                          {canEdit && (rev.status === 'draft' || rev.status === 'validated') && (
                            <>
                              <button
                                type="button"
                                disabled={busyKey !== null}
                                onClick={() => loadRevisionIntoEditor(rev)}
                                className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                <span>Edit Config</span>
                              </button>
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
                                className="rounded-full border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 px-3.5 py-1.5 text-xs font-semibold text-emerald-200 transition-colors disabled:opacity-50 cursor-pointer"
                              >
                                Validate
                              </button>
                            </>
                          )}
                          {canPublish && rev.status === 'validated' && reviewReady && (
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
                              className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-xs font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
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
                              className="rounded-full border border-red-500/35 bg-red-500/10 hover:bg-red-500/20 px-3.5 py-1.5 text-xs font-semibold text-red-200 transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              Rollback (aal2)
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {view === 'safety' && (
        <>
          <section
            aria-labelledby="controls-heading"
            className={`rounded-2xl bg-[#060609] border shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden ${
              disabledSwitchesCount > 0 ? 'border-red-500/35' : 'border-white/[0.09]'
            }`}
          >
            <div className="px-7 py-5 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
              <h2
                id="controls-heading"
                className={`text-xl sm:text-2xl font-bold tracking-tight ${
                  disabledSwitchesCount > 0 ? 'text-red-400' : 'text-white'
                }`}
              >
                AI Power &amp; Safety Switches
              </h2>
              <span className="text-sm font-medium text-zinc-400">
                Pausing takes effect immediately
              </span>
            </div>

            {(canDisable || canPublish) && (
              <div className="px-6 py-4 bg-[#000000]/40 border-b border-white/[0.08] grid gap-3 md:grid-cols-[1fr_auto] items-end">
                <div>
                  <label htmlFor="safety-audit-reason" className="block text-[15px] font-semibold text-zinc-200">
                    Reason for switch change
                  </label>
                  <input
                    id="safety-audit-reason"
                    type="text"
                    maxLength={500}
                    value={reason}
                    onChange={e => setReason(e.target.value)}
                    placeholder="e.g. Incident pause or authorized re-enable"
                    className="mt-1.5 w-full h-11 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:border-white/35 focus:outline-none transition-colors"
                  />
                </div>
                {canPublish && (
                  <label className="flex items-center gap-2.5 h-11 rounded-xl border border-white/[0.12] bg-[#000000] px-4 text-xs font-semibold text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={stepUpConfirmed}
                      onChange={e => setStepUpConfirmed(e.target.checked)}
                      className="h-4 w-4 accent-white"
                    />
                    <span>MFA (aal2) for re-enable</span>
                  </label>
                )}
              </div>
            )}

            <div className="divide-y divide-white/[0.06]">
              {emergencyControls.map(ctrl => {
                const nextDisabled = !ctrl.disabled;
                const allowed = nextDisabled ? canDisable : canPublish;
                const actionKey = `control:${ctrl.controlKey}`;
                return (
                      <div
                        key={ctrl.controlKey}
                        className="px-7 py-5 flex flex-wrap items-center justify-between gap-4"
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-2.5">
                            <span className="text-base sm:text-[17px] font-bold text-white">
                              {humanControlTitle(ctrl.controlKey)}
                            </span>
                            <span className="font-mono text-xs text-zinc-500">{ctrl.controlKey}</span>
                          </div>
                          <p className="mt-1 text-[15px] text-zinc-400">{ctrl.reason}</p>
                        </div>

                        <div className="flex flex-wrap items-center gap-3 shrink-0">
                          <span
                            className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-bold ${
                              ctrl.disabled
                                ? 'border-red-500/35 bg-red-500/10 text-red-300'
                                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                              aria-hidden="true"
                            />
                            {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                          </span>

                          {(canDisable || canPublish) &&
                            (allowed ? (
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
                                className={
                                  nextDisabled
                                    ? 'rounded-full border border-red-500/35 bg-red-500/15 hover:bg-red-500/25 px-5 py-2 text-sm font-bold text-red-200 transition-colors disabled:opacity-50 cursor-pointer'
                                    : 'rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-sm font-bold text-black transition-colors disabled:opacity-50 cursor-pointer'
                                }
                              >
                                {busyKey === actionKey
                                  ? 'Applying...'
                                  : nextDisabled
                                    ? 'Turn Off'
                                    : 'Turn On'}
                              </button>
                            ) : (
                              <span className="text-sm text-zinc-500">Read-only</span>
                            ))}
                        </div>
                      </div>
                );
              })}
            </div>
          </section>

          <section
            aria-labelledby="audit-heading"
            className="rounded-2xl bg-[#060609] border border-white/[0.09] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
          >
            <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
              <h2 id="audit-heading" className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Immutable Audit Log
              </h2>
              {canExport && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void handleExportAuditCsv()}
                  className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-xs font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{busyKey === 'audit:export' ? 'Exporting...' : 'Export Audit CSV'}</span>
                </button>
              )}
            </div>

            {recentAudit.length === 0 ? (
              <p className="px-6 py-8 text-sm text-zinc-400">No administrative actions recorded yet.</p>
            ) : (
              <div className="divide-y divide-white/[0.06]">
                {recentAudit.map(ev => (
                  <div
                    key={ev.eventId}
                    className="px-6 py-4 flex flex-wrap items-start justify-between gap-3 hover:bg-white/[0.02]"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-white">{ev.action}</span>
                        <span className="rounded-full border border-white/[0.10] bg-black px-2.5 py-0.5 text-xs font-medium text-zinc-300">
                          {ev.actorRole}
                        </span>
                      </div>
                      <p className="mt-1 text-sm text-zinc-300">{ev.reason}</p>
                      <p className="mt-0.5 font-mono text-xs text-zinc-500">
                        {ev.targetType}:{ev.targetId}
                      </p>
                    </div>
                    <span className="font-mono text-xs text-zinc-500 shrink-0 tabular-nums">
                      {ev.createdAt.replace('T', ' ').slice(0, 19)} UTC
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
