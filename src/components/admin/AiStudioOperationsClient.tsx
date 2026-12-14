'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Edit3,
  RotateCcw,
  Search,
} from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import {
  checkStandardRouteCapWarning,
  evaluatePrimaryRoutingEligibility,
  filterRegisteredEndpoints,
  formatCostPerThousandTurns,
  suggestUpstreamProviderForSlug,
  UPSTREAM_PROVIDER_SUGGESTIONS,
  type EndpointListStatusFilter,
  type PresetCategory,
} from '@/lib/ai/studio-models';
import { ModelProviderBadge } from './ModelProviderIcon';
import {
  addDaysUtcIso,
  CONTROL_CHAR_RE,
  ENDPOINT_ID_RE,
  FORBIDDEN_MODEL_REVISION_RE,
  formatMicroUsd,
  formatNanoUsdPerMillion,
  isValidIsoTimestamptz,
  MODEL_ENDPOINT_PRESETS,
  parseStrictNonNegInt,
  parseStrictPosInt,
  STUDIO_CAPABILITY_CLASSES,
  STUDIO_ENDPOINT_STATUSES,
  STUDIO_MODALITIES,
  type ModelEndpointPreset,
  type StudioBudgetItem,
  type StudioCapabilityClass,
  type StudioEndpointItem,
  type StudioEndpointStatus,
  type StudioModality,
  type StudioUncertainAttemptItem,
} from './aiStudioTypes';

export type { StudioBudgetItem, StudioEndpointItem, StudioUncertainAttemptItem };

interface AiStudioOperationsClientProps {
  readonly view: 'models' | 'budgets';
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
}

function getEndpointStatusBadge(status: string): string {
  switch (status) {
    case 'approved':
      return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
    case 'quarantined':
    case 'approval_expired':
      return 'bg-amber-500/15 border-amber-500/40 text-amber-200';
    case 'revoked':
      return 'bg-red-500/15 border-red-500/40 text-red-300';
    default:
      return 'bg-white/[0.08] border-white/[0.16] text-zinc-200';
  }
}

export function AiStudioOperationsClient({
  view,
  actorRole,
  fetchedAtUtc,
  endpoints,
  budget,
  uncertainAttempts,
}: AiStudioOperationsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');
  const [stepUpConfirmed, setStepUpConfirmed] = useState(false);

  // Registered Models filter state
  const [endpointSearch, setEndpointSearch] = useState('');
  const [endpointFilter, setEndpointFilter] = useState<EndpointListStatusFilter>('all');
  const [presetCategoryFilter, setPresetCategoryFilter] = useState<PresetCategory | 'all'>('routine_tutor');

  // Endpoint Form state
  const defaultExpiryIso = useMemo(() => addDaysUtcIso(fetchedAtUtc, 90), [fetchedAtUtc]);
  const [showAdvancedEndpoint, setShowAdvancedEndpoint] = useState(false);
  const [epEndpointId, setEpEndpointId] = useState('');
  const [epProvider, setEpProvider] = useState('OpenAI');
  const [epModelRevision, setEpModelRevision] = useState('');
  const [epModality, setEpModality] = useState<StudioModality>('text');
  const [epCapabilityClass, setEpCapabilityClass] = useState<StudioCapabilityClass>('routine_tutor');
  const [epRegion, setEpRegion] = useState('eu-west');
  const [epRetentionPolicy, setEpRetentionPolicy] = useState('zero_data_retention');
  const [epPrivateDataApproved, setEpPrivateDataApproved] = useState(false);
  const [epInputNanoUsd, setEpInputNanoUsd] = useState('400');
  const [epOutputNanoUsd, setEpOutputNanoUsd] = useState('1600');
  const [epMaxRpm, setEpMaxRpm] = useState('60');
  const [epMaxTpm, setEpMaxTpm] = useState('60000');
  const [epMaxConcurrency, setEpMaxConcurrency] = useState('4');
  const [epApprovalStatus, setEpApprovalStatus] = useState<StudioEndpointStatus>('draft');
  const [epExpiresAt, setEpExpiresAt] = useState(defaultExpiryIso);
  const [isEditingExistingEndpoint, setIsEditingExistingEndpoint] = useState(false);

  // Budget policy inputs kept in sync with live DB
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

  const [reconcileDrafts, setReconcileDrafts] = useState<
    Record<
      string,
      { receiptId: string; finalState: 'settled' | 'failed_unbilled'; inputTokens: string; outputTokens: string }
    >
  >({});

  const canApproveEndpoint = canRolePerform(actorRole, 'ai.endpoint.approve');
  const canDisable = canRolePerform(actorRole, 'ai.emergency.disable');
  const canManageBudget = canRolePerform(actorRole, 'ai.budget.manage');
  const canReconcile = canRolePerform(actorRole, 'ai.reconcile');

  const endpointFormValidation = useMemo(() => {
    const errors: string[] = [];
    const id = epEndpointId.trim();
    const provider = epProvider.trim();
    const modelRev = epModelRevision.trim();
    const region = epRegion.trim();
    const retention = epRetentionPolicy.trim();
    const inPrice = parseStrictNonNegInt(epInputNanoUsd);
    const outPrice = parseStrictNonNegInt(epOutputNanoUsd);
    const rpm = parseStrictPosInt(epMaxRpm);
    const tpm = parseStrictPosInt(epMaxTpm);
    const conc = parseStrictPosInt(epMaxConcurrency);

    if (!ENDPOINT_ID_RE.test(id)) errors.push('Enter a valid Endpoint ID (letters, numbers, . _ : -)');
    if (!provider || provider.length > 128 || CONTROL_CHAR_RE.test(provider)) {
      errors.push('Provider must be 1–128 printable characters');
    }
    if (!modelRev || modelRev.length > 160 || CONTROL_CHAR_RE.test(modelRev)) {
      errors.push('Enter a pinned model revision slug');
    } else if (/\s/.test(modelRev)) {
      errors.push('Model revision slug must not contain whitespace');
    } else if (FORBIDDEN_MODEL_REVISION_RE.test(modelRev)) {
      errors.push('Forbidden OpenRouter alias/suffix (:free, :online, :nitro, :floor, :exacto, :extended, openrouter/free, openrouter/auto)');
    }
    if (!region || region.length > 64) errors.push('Region required');
    if (!retention || retention.length > 64) errors.push('Retention policy required');
    if (inPrice === null) errors.push('Input price must be a non-negative integer');
    if (outPrice === null) errors.push('Output price must be a non-negative integer');
    if (rpm === null) errors.push('Max RPM must be a positive integer');
    if (tpm === null) errors.push('Max TPM must be a positive integer');
    if (conc === null) errors.push('Max concurrency must be a positive integer');
    if (!isValidIsoTimestamptz(epExpiresAt)) errors.push('Expiry must be a valid ISO UTC timestamp');

    return { valid: errors.length === 0, errors, inPrice, outPrice, rpm, tpm, conc };
  }, [
    epEndpointId,
    epProvider,
    epModelRevision,
    epRegion,
    epRetentionPolicy,
    epInputNanoUsd,
    epOutputNanoUsd,
    epMaxRpm,
    epMaxTpm,
    epMaxConcurrency,
    epExpiresAt,
  ]);

  const endpointFormWarnings = useMemo(() => {
    const warnings: string[] = [];
    const providerTrim = epProvider.trim();
    const slugTrim = epModelRevision.trim();
    if (providerTrim.toLowerCase() === 'openrouter') {
      const hint = suggestUpstreamProviderForSlug(slugTrim);
      warnings.push(
        hint
          ? `Pin upstream ZDR host "${hint}" instead of generic "openrouter" for OpenRouter provider.order.`
          : 'Pin a concrete upstream ZDR host (e.g. OpenAI, Google, Anthropic, Mistral) for OpenRouter provider.order.',
      );
    }
    if (slugTrim.length > 0 && !slugTrim.includes('/')) {
      warnings.push('OpenRouter model slugs normally use vendor/model-revision format.');
    }
    if (
      epModality === 'text' &&
      endpointFormValidation.inPrice !== null &&
      endpointFormValidation.outPrice !== null
    ) {
      const capWarn = checkStandardRouteCapWarning(
        endpointFormValidation.inPrice,
        endpointFormValidation.outPrice,
      );
      if (capWarn) warnings.push(capWarn);
    }
    return warnings;
  }, [epProvider, epModelRevision, epModality, endpointFormValidation.inPrice, endpointFormValidation.outPrice]);

  const filteredEndpoints = useMemo(
    () => filterRegisteredEndpoints(endpoints, endpointSearch, endpointFilter, fetchedAtUtc),
    [endpoints, endpointSearch, endpointFilter, fetchedAtUtc],
  );

  const routingReadyCount = useMemo(
    () => endpoints.filter(ep => evaluatePrimaryRoutingEligibility(ep, fetchedAtUtc).eligible).length,
    [endpoints, fetchedAtUtc],
  );

  const visiblePresets = useMemo(
    () =>
      presetCategoryFilter === 'all'
        ? MODEL_ENDPOINT_PRESETS
        : MODEL_ENDPOINT_PRESETS.filter(p => p.category === presetCategoryFilter),
    [presetCategoryFilter],
  );

  function applyPreset(preset: ModelEndpointPreset) {
    setEpEndpointId(preset.endpointId);
    setEpProvider(preset.provider);
    setEpModelRevision(preset.modelRevision);
    setEpModality(preset.modality);
    setEpCapabilityClass(preset.capabilityClass);
    setEpRegion(preset.region);
    setEpRetentionPolicy(preset.retentionPolicy);
    setEpPrivateDataApproved(false);
    setEpInputNanoUsd(preset.inputNanoUsdPerToken);
    setEpOutputNanoUsd(preset.outputNanoUsdPerToken);
    setEpMaxRpm(preset.recommendedRpm);
    setEpMaxTpm(preset.recommendedTpm);
    setEpMaxConcurrency(preset.recommendedConcurrency);
    setEpApprovalStatus('draft');
    setEpExpiresAt(defaultExpiryIso);
    setIsEditingExistingEndpoint(false);
    setStatusMessage({
      kind: 'ok',
      text: `Loaded ${preset.label} (${preset.provider} · ${preset.capabilityClass}) as a safe Draft. Review pricing, enter a reason, and click Register.`,
    });
  }

  function resetEndpointForm() {
    setEpEndpointId('');
    setEpProvider('OpenAI');
    setEpModelRevision('');
    setEpModality('text');
    setEpCapabilityClass('routine_tutor');
    setEpRegion('eu-west');
    setEpRetentionPolicy('zero_data_retention');
    setEpPrivateDataApproved(false);
    setEpInputNanoUsd('400');
    setEpOutputNanoUsd('1600');
    setEpMaxRpm('60');
    setEpMaxTpm('60000');
    setEpMaxConcurrency('4');
    setEpApprovalStatus('draft');
    setEpExpiresAt(defaultExpiryIso);
    setIsEditingExistingEndpoint(false);
  }

  function loadEndpointIntoForm(ep: StudioEndpointItem) {
    setEpEndpointId(ep.endpointId);
    setEpProvider(ep.provider);
    setEpModelRevision(ep.modelRevision);
    setEpModality(
      STUDIO_MODALITIES.includes(ep.modality as StudioModality) ? (ep.modality as StudioModality) : 'text',
    );
    setEpCapabilityClass(
      STUDIO_CAPABILITY_CLASSES.includes((ep.capabilityClass ?? '') as StudioCapabilityClass)
        ? (ep.capabilityClass as StudioCapabilityClass)
        : 'routine_tutor',
    );
    setEpRegion(ep.region);
    setEpRetentionPolicy(ep.retentionPolicy);
    // Fail closed: require explicit owner confirmation for privateDataApproved and rate limits
    setEpPrivateDataApproved(false);
    setEpInputNanoUsd(String(ep.inputNanoUsdPerToken));
    setEpOutputNanoUsd(String(ep.outputNanoUsdPerToken));
    setEpMaxRpm('');
    setEpMaxTpm('');
    setEpMaxConcurrency('');
    setEpApprovalStatus(
      STUDIO_ENDPOINT_STATUSES.includes(ep.approvalStatus as StudioEndpointStatus)
        ? (ep.approvalStatus as StudioEndpointStatus)
        : 'draft',
    );
    setEpExpiresAt(ep.expiresAt);
    setIsEditingExistingEndpoint(true);
    setShowAdvancedEndpoint(true);
    setStatusMessage({
      kind: 'ok',
      text: `Editing ${ep.endpointId}. Re-enter Max RPM, Max TPM, Max Concurrency, and confirm ZDR before saving.`,
    });
  }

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
    patch: Partial<{
      receiptId: string;
      finalState: 'settled' | 'failed_unbilled';
      inputTokens: string;
      outputTokens: string;
    }>,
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
      setStatusMessage({ kind: 'error', text: 'Enter a short reason before applying this change.' });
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
        setStatusMessage({ kind: 'error', text: `Rejected (${err}${detail})` });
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

  async function handleSubmitEndpoint(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = requireReason();
    if (!trimmed) return;
    if (!endpointFormValidation.valid) {
      setStatusMessage({
        kind: 'error',
        text: `Fix validation errors: ${endpointFormValidation.errors.join('; ')}`,
      });
      return;
    }
    const ok = await postAdmin(`endpoint:upsert:${epEndpointId.trim()}`, '/api/admin/ai/endpoints', {
      endpointId: epEndpointId.trim(),
      provider: epProvider.trim(),
      modelRevision: epModelRevision.trim(),
      modality: epModality,
      capabilityClass: epCapabilityClass,
      region: epRegion.trim(),
      retentionPolicy: epRetentionPolicy.trim(),
      privateDataApproved: epPrivateDataApproved,
      inputNanoUsdPerToken: endpointFormValidation.inPrice,
      outputNanoUsdPerToken: endpointFormValidation.outPrice,
      maxRpm: endpointFormValidation.rpm,
      maxTpm: endpointFormValidation.tpm,
      maxConcurrency: endpointFormValidation.conc,
      approvalStatus: epApprovalStatus,
      expiresAt: epExpiresAt.trim(),
      stepUpConfirmed,
      reason: trimmed,
    });
    if (ok) resetEndpointForm();
  }

  return (
    <div className="space-y-8">
      {statusMessage && (
        <p
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={
            statusMessage.kind === 'ok'
              ? 'rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-5 py-3.5 text-sm sm:text-[15px] font-semibold text-emerald-200'
              : 'rounded-xl border border-red-500/40 bg-red-500/15 px-5 py-3.5 text-sm sm:text-[15px] font-semibold text-red-200'
          }
        >
          {statusMessage.text}
        </p>
      )}

      {/* ==================== MODELS & ENDPOINTS VIEW ==================== */}
      {view === 'models' && (
        <>
          {/* Block 1: Registered Models List */}
          <section
            aria-labelledby="endpoints-heading"
            className="rounded-2xl bg-[#050507] border border-white/[0.16] overflow-hidden"
          >
            <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.12] flex flex-wrap items-center justify-between gap-3">
              <h2 id="endpoints-heading" className="text-base font-extrabold uppercase tracking-[0.06em] text-white">
                Registered Models ({endpoints.length})
              </h2>
              <div className="flex flex-wrap items-center gap-3 text-sm font-medium text-zinc-400">
                <span className={routingReadyCount > 0 ? 'text-emerald-300 font-semibold' : ''}>
                  {routingReadyCount} routing-ready
                </span>
                <span aria-hidden="true">·</span>
                <span>{endpoints.filter(e => e.approvalStatus === 'approved').length} approved</span>
              </div>
            </div>

            {endpoints.length > 0 && (
              <div className="px-6 py-3.5 bg-black/40 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                <div className="relative flex-1 min-w-[200px] max-w-sm">
                  <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    aria-label="Filter registered models"
                    value={endpointSearch}
                    onChange={e => setEndpointSearch(e.target.value)}
                    placeholder="Filter by ID, provider, or slug..."
                    className="w-full rounded-xl border border-white/[0.14] bg-[#000000] pl-10 pr-3.5 py-2 text-sm text-white placeholder:text-zinc-500 focus:border-white/35 focus:outline-none"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter models by status">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'routing_ready', label: 'Routing Ready' },
                      { id: 'draft', label: 'Draft' },
                      { id: 'blocked', label: 'Blocked' },
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setEndpointFilter(opt.id)}
                      aria-pressed={endpointFilter === opt.id}
                      className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                        endpointFilter === opt.id
                          ? 'border-white/40 bg-white text-black'
                          : 'border-white/[0.12] bg-[#000000] text-zinc-300 hover:border-white/25 hover:text-white'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {endpoints.length === 0 ? (
              <p className="px-6 py-8 text-base text-zinc-400">
                No external models registered yet. AI runs in local retrieval-only mode ($0 spend).
              </p>
            ) : filteredEndpoints.length === 0 ? (
              <p className="px-6 py-8 text-sm text-zinc-400">
                No registered models match the current filter.
              </p>
            ) : (
              <div className="divide-y divide-white/[0.08]">
                {filteredEndpoints.map(ep => {
                  const routingEval = evaluatePrimaryRoutingEligibility(ep, fetchedAtUtc);
                  return (
                  <div
                    key={ep.endpointId}
                    className="px-6 py-5 flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="flex items-center gap-4 min-w-0">
                      <ModelProviderBadge provider={ep.provider} modelRevision={ep.modelRevision} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-base sm:text-[17px] font-bold text-white">
                            {ep.endpointId}
                          </span>
                          <span
                            className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-bold ${getEndpointStatusBadge(ep.approvalStatus)}`}
                          >
                            {ep.approvalStatus}
                          </span>
                          {routingEval.eligible ? (
                            <span className="inline-flex rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-bold text-emerald-300">
                              Routing Ready
                            </span>
                          ) : (
                            <span
                              title={routingEval.reasons.join('; ')}
                              className="inline-flex rounded-full border border-white/[0.12] bg-white/[0.04] px-2.5 py-0.5 text-xs font-semibold text-zinc-400"
                            >
                              Not Routable
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-sm text-zinc-300 truncate">
                          {ep.provider} · <span className="font-mono text-zinc-200">{ep.modelRevision}</span>
                        </p>
                        <p className="mt-0.5 text-xs sm:text-sm text-zinc-400 tabular-nums">
                          In {formatNanoUsdPerMillion(ep.inputNanoUsdPerToken)} · Out{' '}
                          {formatNanoUsdPerMillion(ep.outputNanoUsdPerToken)} ·{' '}
                          <span className="text-zinc-200 font-semibold">
                            {formatCostPerThousandTurns(ep.inputNanoUsdPerToken, ep.outputNanoUsdPerToken)}
                          </span>{' '}
                          · {ep.region} · {ep.modality}/{ep.capabilityClass ?? 'routine_tutor'}
                        </p>
                        {!routingEval.eligible ? (
                          <p className="mt-1 text-xs text-zinc-500">
                            {routingEval.reasons[0]}
                          </p>
                        ) : routingEval.warnings.length > 0 ? (
                          <p className="mt-1 text-xs text-amber-300/90">
                            {routingEval.warnings[0]}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {(canDisable || canApproveEndpoint) && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {canApproveEndpoint && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => loadEndpointIntoForm(ep)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.16] bg-white/[0.06] hover:bg-white/[0.12] px-3.5 py-2 text-sm font-semibold text-white disabled:opacity-50 cursor-pointer"
                          >
                            <Edit3 className="w-4 h-4" />
                            <span>Edit</span>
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
                            className="rounded-xl border border-emerald-500/45 bg-emerald-500/20 hover:bg-emerald-500/30 px-3.5 py-2 text-sm font-bold text-emerald-200 disabled:opacity-50 cursor-pointer"
                          >
                            Approve (aal2)
                          </button>
                        )}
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
                            className="rounded-xl border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-3.5 py-2 text-sm font-bold text-amber-200 disabled:opacity-50 cursor-pointer"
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
                            className="rounded-xl border border-red-500/45 bg-red-500/20 hover:bg-red-500/30 px-3.5 py-2 text-sm font-bold text-red-200 disabled:opacity-50 cursor-pointer"
                          >
                            Revoke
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

          {/* Block 2: Register / Update Model Endpoint Form (Owner Only) */}
          {canApproveEndpoint && (
            <section
              aria-labelledby="register-endpoint-heading"
              className="rounded-2xl bg-[#050507] border border-white/[0.16] overflow-hidden"
            >
              <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.12] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <ModelProviderBadge provider={epProvider} modelRevision={epModelRevision} size="sm" />
                  <h2
                    id="register-endpoint-heading"
                    className="text-base font-extrabold uppercase tracking-[0.06em] text-white"
                  >
                    {isEditingExistingEndpoint
                      ? `Update Model Endpoint (${epEndpointId})`
                      : 'Register Model Endpoint'}
                  </h2>
                </div>
                {isEditingExistingEndpoint && (
                  <button
                    type="button"
                    onClick={resetEndpointForm}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.16] bg-white/[0.06] hover:bg-white/[0.10] px-3.5 py-1.5 text-sm font-semibold text-white cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>New Model</span>
                  </button>
                )}
              </div>

              <form onSubmit={handleSubmitEndpoint} className="p-6 space-y-5">
                {/* Curated OpenRouter Pinned Presets (Safe Drafts — zero auto-submit) */}
                {!isEditingExistingEndpoint && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-sm font-bold text-zinc-200">OpenRouter Pinned Model Catalog</span>
                        <span className="ml-2 text-xs text-zinc-400">
                          Click any model to prefill as a safe Draft ($0 until approved &amp; published)
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5" role="group" aria-label="Preset category">
                        {(
                          [
                            { id: 'routine_tutor', label: 'Tutor Models' },
                            { id: 'all', label: 'All Presets' },
                          ] as const
                        ).map(cat => (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => setPresetCategoryFilter(cat.id)}
                            aria-pressed={presetCategoryFilter === cat.id}
                            className={`rounded-lg border px-2.5 py-1 text-xs font-bold transition-colors cursor-pointer ${
                              presetCategoryFilter === cat.id
                                ? 'border-white/40 bg-white text-black'
                                : 'border-white/[0.12] bg-[#000000] text-zinc-300 hover:text-white'
                            }`}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {visiblePresets.map(preset => {
                        const isSelected =
                          epEndpointId === preset.endpointId && epModelRevision === preset.modelRevision;
                        const inNum = Number(preset.inputNanoUsdPerToken);
                        const outNum = Number(preset.outputNanoUsdPerToken);
                        return (
                          <button
                            key={preset.endpointId}
                            type="button"
                            onClick={() => applyPreset(preset)}
                            className={`text-left rounded-xl border p-3.5 transition-colors cursor-pointer flex flex-col justify-between gap-2.5 ${
                              isSelected
                                ? 'border-emerald-400/60 bg-emerald-500/10'
                                : 'border-white/[0.14] bg-[#000000] hover:border-white/35 hover:bg-white/[0.03]'
                            }`}
                          >
                            <div className="flex items-start gap-3 min-w-0">
                              <ModelProviderBadge
                                provider={preset.provider}
                                modelRevision={preset.modelRevision}
                                size="sm"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-sm font-bold text-white truncate">{preset.label}</span>
                                  <span className="rounded-md border border-white/[0.12] bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-bold text-zinc-300 shrink-0">
                                    {preset.provider}
                                  </span>
                                </div>
                                <p className="mt-0.5 font-mono text-[11px] text-zinc-400 truncate">
                                  {preset.modelRevision}
                                </p>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-1.5 pt-2 border-t border-white/[0.08] text-[11px] tabular-nums">
                              <span className="text-zinc-400">
                                {formatNanoUsdPerMillion(inNum)} / {formatNanoUsdPerMillion(outNum)}
                              </span>
                              <span className="font-bold text-emerald-300">
                                {preset.modality === 'text'
                                  ? formatCostPerThousandTurns(inNum, outNum)
                                  : preset.tierLabel}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Core Row 1: Identity */}
                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label htmlFor="endpoint-id-input" className="block text-sm font-bold text-zinc-200">
                      Endpoint ID
                    </label>
                    <input
                      id="endpoint-id-input"
                      type="text"
                      required
                      value={epEndpointId}
                      onChange={e => setEpEndpointId(e.target.value)}
                      placeholder="openrouter-gpt-4-1-mini"
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 font-mono text-sm text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="endpoint-provider-input" className="block text-sm font-bold text-zinc-200">
                      Upstream Provider (OpenRouter ZDR)
                    </label>
                    <input
                      id="endpoint-provider-input"
                      type="text"
                      list="openrouter-provider-suggestions"
                      required
                      value={epProvider}
                      onChange={e => setEpProvider(e.target.value)}
                      placeholder="OpenAI"
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 text-sm sm:text-[15px] text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
                    />
                    <datalist id="openrouter-provider-suggestions">
                      {UPSTREAM_PROVIDER_SUGGESTIONS.map(host => (
                        <option key={host} value={host} />
                      ))}
                    </datalist>
                  </div>
                  <div>
                    <label htmlFor="endpoint-model-revision-input" className="block text-sm font-bold text-zinc-200">
                      Pinned OpenRouter Model Slug
                    </label>
                    <input
                      id="endpoint-model-revision-input"
                      type="text"
                      required
                      value={epModelRevision}
                      onChange={e => setEpModelRevision(e.target.value)}
                      placeholder="openai/gpt-4.1-mini-2025-04-14"
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 font-mono text-sm text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
                    />
                  </div>
                </div>

                {endpointFormWarnings.length > 0 && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs sm:text-sm text-amber-200">
                    {endpointFormWarnings.join(' ')}
                  </div>
                )}

                {/* Core Row 2: Pricing & Status */}
                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label htmlFor="endpoint-input-price" className="block text-sm font-bold text-zinc-200">
                      Input Price (nano-USD/tok)
                    </label>
                    <input
                      id="endpoint-input-price"
                      type="text"
                      inputMode="numeric"
                      value={epInputNanoUsd}
                      onChange={e => setEpInputNanoUsd(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 font-mono text-sm text-white focus:border-white/40 focus:outline-none"
                    />
                    <span className="mt-1 block text-xs font-medium text-zinc-400">
                      {endpointFormValidation.inPrice !== null
                        ? formatNanoUsdPerMillion(endpointFormValidation.inPrice)
                        : 'Invalid number'}
                    </span>
                  </div>

                  <div>
                    <label htmlFor="endpoint-output-price" className="block text-sm font-bold text-zinc-200">
                      Output Price (nano-USD/tok)
                    </label>
                    <input
                      id="endpoint-output-price"
                      type="text"
                      inputMode="numeric"
                      value={epOutputNanoUsd}
                      onChange={e => setEpOutputNanoUsd(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 font-mono text-sm text-white focus:border-white/40 focus:outline-none"
                    />
                    <span className="mt-1 block text-xs font-medium text-zinc-400">
                      {endpointFormValidation.outPrice !== null
                        ? `${formatNanoUsdPerMillion(endpointFormValidation.outPrice)}${
                            endpointFormValidation.inPrice !== null && epModality === 'text'
                              ? ` · ${formatCostPerThousandTurns(endpointFormValidation.inPrice, endpointFormValidation.outPrice)}`
                              : ''
                          }`
                        : 'Invalid number'}
                    </span>
                  </div>

                  <div>
                    <label htmlFor="endpoint-status-select" className="block text-sm font-bold text-zinc-200">
                      Status
                    </label>
                    <select
                      id="endpoint-status-select"
                      value={epApprovalStatus}
                      onChange={e => setEpApprovalStatus(e.target.value as StudioEndpointStatus)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 text-sm sm:text-[15px] font-semibold text-white focus:border-white/40 focus:outline-none"
                    >
                      <option value="draft">Draft (safe default)</option>
                      <option value="approved">Approved (requires MFA aal2)</option>
                      <option value="quarantined">Quarantined</option>
                      <option value="revoked">Revoked</option>
                    </select>
                  </div>
                </div>

                {/* Core Row 3: Reason + MFA */}
                <div className="grid gap-4 md:grid-cols-[1fr_auto] items-end">
                  <div>
                    <label htmlFor="studio-ops-reason" className="block text-sm font-bold text-zinc-200">
                      Audit Reason (required)
                    </label>
                    <input
                      id="studio-ops-reason"
                      type="text"
                      maxLength={500}
                      value={reason}
                      onChange={e => setReason(e.target.value)}
                      placeholder="e.g. Add OpenRouter draft endpoint for testing"
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 text-sm sm:text-[15px] text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
                    />
                  </div>

                  <label className="flex items-center gap-2.5 rounded-xl border border-white/[0.14] bg-[#000000] px-4 py-2.5 text-sm font-semibold text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={stepUpConfirmed}
                      onChange={e => setStepUpConfirmed(e.target.checked)}
                      className="h-4 w-4 accent-emerald-400"
                    />
                    <span>MFA (aal2)</span>
                  </label>
                </div>

                {/* Progressive Disclosure: Limits, Region, Modality & ZDR */}
                <div className="border-t border-white/[0.08] pt-4">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedEndpoint(prev => !prev)}
                    aria-expanded={showAdvancedEndpoint}
                    className="inline-flex items-center gap-2 text-sm font-bold text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${showAdvancedEndpoint ? 'rotate-180' : ''}`}
                    />
                    <span>Advanced limits, region &amp; privacy settings</span>
                  </button>

                  {showAdvancedEndpoint && (
                    <div className="mt-4 space-y-4">
                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div>
                          <label htmlFor="endpoint-modality-select" className="block text-sm font-semibold text-zinc-300">
                            Modality
                          </label>
                          <select
                            id="endpoint-modality-select"
                            value={epModality}
                            onChange={e => setEpModality(e.target.value as StudioModality)}
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 text-sm text-white"
                          >
                            {STUDIO_MODALITIES.map(m => (
                              <option key={m} value={m}>{m}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label htmlFor="endpoint-capability-select" className="block text-sm font-semibold text-zinc-300">
                            Capability
                          </label>
                          <select
                            id="endpoint-capability-select"
                            value={epCapabilityClass}
                            onChange={e => setEpCapabilityClass(e.target.value as StudioCapabilityClass)}
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 text-sm text-white"
                          >
                            {STUDIO_CAPABILITY_CLASSES.map(c => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label htmlFor="endpoint-region-input" className="block text-sm font-semibold text-zinc-300">
                            Region
                          </label>
                          <input
                            id="endpoint-region-input"
                            type="text"
                            required
                            value={epRegion}
                            onChange={e => setEpRegion(e.target.value)}
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 text-sm text-white"
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-retention-input" className="block text-sm font-semibold text-zinc-300">
                            Retention Policy
                          </label>
                          <input
                            id="endpoint-retention-input"
                            type="text"
                            required
                            value={epRetentionPolicy}
                            onChange={e => setEpRetentionPolicy(e.target.value)}
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 text-sm text-white"
                          />
                        </div>
                      </div>

                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div>
                          <label htmlFor="endpoint-max-rpm" className="block text-sm font-semibold text-zinc-300">
                            Max RPM
                          </label>
                          <input
                            id="endpoint-max-rpm"
                            type="text"
                            inputMode="numeric"
                            value={epMaxRpm}
                            onChange={e => setEpMaxRpm(e.target.value)}
                            placeholder="60"
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-max-tpm" className="block text-sm font-semibold text-zinc-300">
                            Max TPM
                          </label>
                          <input
                            id="endpoint-max-tpm"
                            type="text"
                            inputMode="numeric"
                            value={epMaxTpm}
                            onChange={e => setEpMaxTpm(e.target.value)}
                            placeholder="60000"
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-max-concurrency" className="block text-sm font-semibold text-zinc-300">
                            Max Concurrency
                          </label>
                          <input
                            id="endpoint-max-concurrency"
                            type="text"
                            inputMode="numeric"
                            value={epMaxConcurrency}
                            onChange={e => setEpMaxConcurrency(e.target.value)}
                            placeholder="4"
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-expires-at-input" className="block text-sm font-semibold text-zinc-300">
                            Expiry (ISO UTC)
                          </label>
                          <input
                            id="endpoint-expires-at-input"
                            type="text"
                            required
                            value={epExpiresAt}
                            onChange={e => setEpExpiresAt(e.target.value)}
                            className="mt-1.5 w-full rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                          />
                        </div>
                      </div>

                      <label className="flex items-center gap-3 rounded-xl border border-white/[0.12] bg-[#000000] px-4 py-3 text-sm font-semibold text-zinc-200 cursor-pointer">
                        <input
                          id="endpoint-private-data-approved"
                          type="checkbox"
                          checked={epPrivateDataApproved}
                          onChange={e => setEpPrivateDataApproved(e.target.checked)}
                          className="h-4 w-4 accent-emerald-400"
                        />
                        <span>Private student data approved (Zero Data Retention verified)</span>
                      </label>
                    </div>
                  )}
                </div>

                {/* Validation & Submit Row */}
                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.10] pt-5">
                  <div className="flex items-center gap-2.5 text-sm">
                    {epEndpointId.trim() === '' && epModelRevision.trim() === '' ? (
                      <span className="text-zinc-400">
                        Enter an Endpoint ID and pinned model slug to register.
                      </span>
                    ) : endpointFormValidation.valid ? (
                      <>
                        <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                        <span className="font-semibold text-emerald-300">Valid model definition</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
                        <span className="font-semibold text-red-300">
                          {endpointFormValidation.errors[0]}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={resetEndpointForm}
                      className="rounded-xl border border-white/[0.14] px-4 py-2.5 text-sm font-semibold text-zinc-300 hover:text-white cursor-pointer"
                    >
                      Reset
                    </button>
                    <button
                      type="submit"
                      disabled={busyKey !== null || !endpointFormValidation.valid}
                      className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black transition-colors disabled:opacity-45 cursor-pointer"
                    >
                      {busyKey?.startsWith('endpoint:upsert:')
                        ? 'Saving...'
                        : isEditingExistingEndpoint
                          ? 'Update Model Endpoint'
                          : 'Register Model Endpoint'}
                    </button>
                  </div>
                </div>
              </form>
            </section>
          )}
        </>
      )}

      {/* ==================== BUDGETS & RECONCILIATION VIEW ==================== */}
      {view === 'budgets' && (
        <>
          <section
            aria-labelledby="budget-ops-heading"
            className="rounded-2xl bg-[#050507] border border-white/[0.16] overflow-hidden"
          >
            <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.12] flex flex-wrap items-center justify-between gap-3">
              <h2 id="budget-ops-heading" className="text-base font-extrabold uppercase tracking-[0.06em] text-white">
                Monthly Budget Caps ({budget.periodKeyUtc})
              </h2>
              {canManageBudget && (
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
                  className="rounded-xl border border-red-500/45 bg-red-500/20 hover:bg-red-500/30 px-4 py-2 text-sm font-bold text-red-200 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  Emergency $0 Cap Freeze
                </button>
              )}
            </div>

            <div className="p-6 space-y-6">
              {/* Live Spend Summary Strip */}
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-white/[0.10] bg-[#000000] p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-zinc-400">Active Cap</p>
                  <p className="mt-1.5 font-mono text-xl font-extrabold text-white tabular-nums">
                    {budget.policyConfigured ? formatMicroUsd(budget.globalCapMicroUsd) : '$0.000000'}
                  </p>
                </div>
                <div className="rounded-xl border bg-[#000000] border-emerald-500/35 p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">Settled</p>
                  <p className="mt-1.5 font-mono text-xl font-extrabold text-white tabular-nums">
                    {formatMicroUsd(budget.settledMicroUsd)}
                  </p>
                </div>
                <div className="rounded-xl border border-white/[0.10] bg-[#000000] p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-zinc-400">Reserved</p>
                  <p className="mt-1.5 font-mono text-xl font-extrabold text-white tabular-nums">
                    {formatMicroUsd(budget.reservedMicroUsd)}
                  </p>
                </div>
                <div
                  className={`rounded-xl border p-4 ${
                    budget.uncertainMicroUsd > 0
                      ? 'border-red-500/40 bg-[#000000]'
                      : 'border-white/[0.10] bg-[#000000]'
                  }`}
                >
                  <p
                    className={`text-xs font-bold uppercase tracking-wider ${
                      budget.uncertainMicroUsd > 0 ? 'text-red-400' : 'text-zinc-400'
                    }`}
                  >
                    Uncertain
                  </p>
                  <p className="mt-1.5 font-mono text-xl font-extrabold text-white tabular-nums">
                    {formatMicroUsd(budget.uncertainMicroUsd)}
                  </p>
                </div>
              </div>

              {canManageBudget ? (
                <div className="space-y-4 border-t border-white/[0.08] pt-5">
                  <div className="grid gap-4 md:grid-cols-4">
                    <label className="text-sm font-bold text-zinc-200">
                      Global Cap (µUSD)
                      <input
                        type="text"
                        inputMode="numeric"
                        value={globalCap}
                        onChange={e => setGlobalCap(e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                      />
                    </label>
                    <label className="text-sm font-bold text-zinc-200">
                      Student Pool (µUSD)
                      <input
                        type="text"
                        inputMode="numeric"
                        value={studentPool}
                        onChange={e => setStudentPool(e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                      />
                    </label>
                    <label className="text-sm font-bold text-zinc-200">
                      Shared Pool (µUSD)
                      <input
                        type="text"
                        inputMode="numeric"
                        value={sharedPool}
                        onChange={e => setSharedPool(e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                      />
                    </label>
                    <label className="text-sm font-bold text-zinc-200">
                      Per-Account Cap (µUSD)
                      <input
                        type="text"
                        inputMode="numeric"
                        value={defaultAccountCap}
                        onChange={e => setDefaultAccountCap(e.target.value)}
                        className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                      />
                    </label>
                  </div>

                  <div className="grid gap-4 md:grid-cols-[1fr_auto_auto] items-end">
                    <div>
                      <label htmlFor="studio-budget-reason" className="block text-sm font-bold text-zinc-200">
                        Reason (1,000,000 µUSD = $1.00)
                      </label>
                      <input
                        id="studio-budget-reason"
                        type="text"
                        maxLength={500}
                        value={reason}
                        onChange={e => setReason(e.target.value)}
                        placeholder="e.g. Monthly pilot budget update or $0 freeze"
                        className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2.5 text-sm sm:text-[15px] text-white placeholder:text-zinc-500"
                      />
                    </div>
                    <label className="flex items-center gap-2 rounded-xl border border-white/[0.14] bg-[#000000] px-4 py-2.5 text-sm font-semibold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={stepUpConfirmed}
                        onChange={e => setStepUpConfirmed(e.target.checked)}
                        className="h-4 w-4 accent-emerald-400"
                      />
                      <span>MFA (aal2)</span>
                    </label>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => {
                        const trimmed = requireReason();
                        if (!trimmed) return;
                        const g = parseStrictNonNegInt(globalCap);
                        const sp = parseStrictNonNegInt(studentPool);
                        const sh = parseStrictNonNegInt(sharedPool);
                        const ac = parseStrictNonNegInt(defaultAccountCap);
                        if (g === null || sp === null || sh === null || ac === null) {
                          setStatusMessage({
                            kind: 'error',
                            text: 'All budget caps must be non-negative integers (micro-USD).',
                          });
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
                      className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      {busyKey === 'budget:set' ? 'Updating...' : 'Apply Budget Policy'}
                    </button>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-zinc-400">
                  Read-only for role <span className="font-bold text-white">{actorRole}</span>. Only owners can change spend caps.
                </p>
              )}
            </div>
          </section>

          {/* Block 2: Reconciliation Queue */}
          <section
            aria-labelledby="reconcile-heading"
            className={`rounded-2xl bg-[#050507] border overflow-hidden ${
              uncertainAttempts.length > 0 ? 'border-red-500/40' : 'border-white/[0.16]'
            }`}
          >
            <div
              className={`px-6 py-4 bg-[#000000] border-b flex items-center justify-between ${
                uncertainAttempts.length > 0 ? 'border-red-500/25' : 'border-white/[0.12]'
              }`}
            >
              <h2
                id="reconcile-heading"
                className={`text-base font-extrabold uppercase tracking-[0.06em] ${
                  uncertainAttempts.length > 0 ? 'text-red-400' : 'text-white'
                }`}
              >
                Pending Reconciliations ({uncertainAttempts.length})
              </h2>
            </div>

            {!canReconcile ? (
              <p className="px-6 py-6 text-base text-zinc-400">
                Owner role required to reconcile timed-out attempts.
              </p>
            ) : uncertainAttempts.length === 0 ? (
              <p className="px-6 py-6 text-base text-zinc-400">
                All provider calls are settled. No timed-out charges pending.
              </p>
            ) : (
              <div className="divide-y divide-white/[0.08]">
                {uncertainAttempts.map(att => {
                  const draft = getDraft(att);
                  return (
                    <div key={att.attemptId} className="p-6 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span className="font-mono font-bold text-white">{att.attemptId}</span>
                        <span className="font-mono text-zinc-300">
                          {att.endpointId} · Reserved {formatMicroUsd(att.reservedMicroUsd)} · HTTP{' '}
                          {att.httpStatus ?? 'timeout'}
                        </span>
                      </div>
                      <div className="grid gap-3 md:grid-cols-[1fr_auto_auto_auto_auto] items-end">
                        <label className="text-sm font-semibold text-zinc-300">
                          Receipt ID
                          <input
                            type="text"
                            value={draft.receiptId}
                            onChange={e => updateDraft(att, { receiptId: e.target.value })}
                            placeholder="gen-..."
                            className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 font-mono text-sm text-white"
                          />
                        </label>
                        <label className="text-sm font-semibold text-zinc-300">
                          Outcome
                          <select
                            value={draft.finalState}
                            onChange={e =>
                              updateDraft(att, {
                                finalState: e.target.value === 'settled' ? 'settled' : 'failed_unbilled',
                              })
                            }
                            className="mt-1.5 block rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 text-sm text-white"
                          >
                            <option value="failed_unbilled">Unbilled</option>
                            <option value="settled">Settled</option>
                          </select>
                        </label>
                        <label className="text-sm font-semibold text-zinc-300">
                          In Tokens
                          <input
                            type="text"
                            inputMode="numeric"
                            value={draft.inputTokens}
                            onChange={e => updateDraft(att, { inputTokens: e.target.value })}
                            className="mt-1.5 w-24 rounded-xl border border-white/[0.16] bg-[#000000] px-3 py-2.5 font-mono text-sm text-white"
                          />
                        </label>
                        <label className="text-sm font-semibold text-zinc-300">
                          Out Tokens
                          <input
                            type="text"
                            inputMode="numeric"
                            value={draft.outputTokens}
                            onChange={e => updateDraft(att, { outputTokens: e.target.value })}
                            className="mt-1.5 w-24 rounded-xl border border-white/[0.16] bg-[#000000] px-3 py-2.5 font-mono text-sm text-white"
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => {
                            const trimmed = requireReason();
                            if (!trimmed) return;
                            const inTok = parseStrictNonNegInt(draft.inputTokens);
                            const outTok = parseStrictNonNegInt(draft.outputTokens);
                            if (!draft.receiptId.trim() || inTok === null || outTok === null) {
                              setStatusMessage({
                                kind: 'error',
                                text: 'Provide a valid receipt ID and non-negative integer token counts.',
                              });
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
                          className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2.5 text-sm font-bold text-black disabled:opacity-50 cursor-pointer"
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
        </>
      )}
    </div>
  );
}
