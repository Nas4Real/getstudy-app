'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Edit3,
  Lock,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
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
import { AiStudioConfirmModal } from './AiStudioConfirmModal';
import { AdminDropdown } from './AdminDropdown';
import type { AdminLayoutVariant } from './AdminMetricStrip';
import { buildStudioV83ProfileView } from './aiStudioV83Helpers';
import {
  addDaysUtcIso,
  CONTROL_CHAR_RE,
  ENDPOINT_ID_RE,
  FORBIDDEN_MODEL_REVISION_RE,
  formatExactDisplayUsd,
  formatMicroUsd,
  formatMicroUsdAsInputDollars,
  formatNanoUsdAsInputPerMillion,
  formatNanoUsdPerMillion,
  isValidIsoTimestamptz,
  MODEL_ENDPOINT_PRESETS,
  parseExactDollarsToMicroUsd,
  parseExactUsdPerMillionToNanoUsd,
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
  readonly variant?: AdminLayoutVariant;
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly externalBlocked?: boolean;
}

type PendingAction =
  | { readonly kind: 'endpoint_status'; readonly endpointId: string; readonly status: 'approved' | 'quarantined' | 'revoked' }
  | { readonly kind: 'budget_freeze' }
  | { readonly kind: 'reconcile'; readonly attempt: StudioUncertainAttemptItem };

function getEndpointStatusBadge(status: string): string {
  switch (status) {
    case 'approved':
      return 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300';
    case 'quarantined':
    case 'approval_expired':
    case 'revoked':
      return 'bg-rose-500/12 border-rose-500/35 text-rose-300';
    default:
      return 'bg-[#000000] border-white/[0.15] text-zinc-200';
  }
}

function humanizeRole(raw: string): string {
  return raw
    .replace(/[._-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(p => (['OCR', 'V2', 'V3', 'AI'].includes(p.toUpperCase()) ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join(' ');
}

export function AiStudioOperationsClient({
  view,
  variant = 'editorial',
  actorRole,
  fetchedAtUtc,
  endpoints,
  budget,
  uncertainAttempts,
  externalBlocked = true,
}: AiStudioOperationsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(
    () => endpoints[0]?.endpointId ?? null,
  );

  // Registered Models filter state
  const [endpointSearch, setEndpointSearch] = useState('');
  const [endpointFilter, setEndpointFilter] = useState<EndpointListStatusFilter>('all');
  const [presetCategoryFilter, setPresetCategoryFilter] = useState<PresetCategory | 'all'>('routine_tutor');

  // Add/Edit Model Modal state (prices in exact-decimal $/1M tokens — zero floats!)
  const [endpointModalOpen, setEndpointModalOpen] = useState(false);
  const defaultExpiryIso = useMemo(() => addDaysUtcIso(fetchedAtUtc, 90), [fetchedAtUtc]);
  const [showAdvancedEndpoint, setShowAdvancedEndpoint] = useState(false);
  const [epEndpointId, setEpEndpointId] = useState('');
  const [epProvider, setEpProvider] = useState('OpenAI');
  const [epExactEndpointSlug, setEpExactEndpointSlug] = useState('');
  const [epSafetyRetention, setEpSafetyRetention] = useState<boolean | null>(null);
  const [epQualificationReceiptId, setEpQualificationReceiptId] = useState<string | null>(null);
  const [epQualificationExpiresAt, setEpQualificationExpiresAt] = useState<string | null>(null);
  const [editingBaselineEp, setEditingBaselineEp] = useState<StudioEndpointItem | null>(null);
  const [qualifyNotice, setQualifyNotice] = useState<{ readonly kind: 'ok' | 'warn' | 'error'; readonly text: string } | null>(null);
  const [epModelRevision, setEpModelRevision] = useState('');
  const [epModality, setEpModality] = useState<StudioModality>('text');
  const [epCapabilityClass, setEpCapabilityClass] = useState<StudioCapabilityClass>('routine_tutor');
  const [epRegion, setEpRegion] = useState('eu-west');
  const [epRetentionPolicy, setEpRetentionPolicy] = useState('zero_data_retention');
  const [epPrivateDataApproved, setEpPrivateDataApproved] = useState(false);
  const [epInputUsdPerM, setEpInputUsdPerM] = useState('0.40');
  const [epOutputUsdPerM, setEpOutputUsdPerM] = useState('1.60');
  const [epMaxRpm, setEpMaxRpm] = useState('60');
  const [epMaxTpm, setEpMaxTpm] = useState('60000');
  const [epMaxConcurrency, setEpMaxConcurrency] = useState('4');
  const [epApprovalStatus, setEpApprovalStatus] = useState<StudioEndpointStatus>('draft');
  const [epExpiresAt, setEpExpiresAt] = useState(defaultExpiryIso);
  const [epReason, setEpReason] = useState('');
  const [epStepUp, setEpStepUp] = useState(false);
  const [isEditingExistingEndpoint, setIsEditingExistingEndpoint] = useState(false);

  // Budget policy inputs in exact-decimal Dollars ($0.00 -> integer micro-USD via BigInt string scaling)
  const [globalCapUsd, setGlobalCapUsd] = useState(formatMicroUsdAsInputDollars(budget.globalCapMicroUsd));
  const [studentPoolUsd, setStudentPoolUsd] = useState(formatMicroUsdAsInputDollars(budget.studentPoolMicroUsd));
  const [sharedPoolUsd, setSharedPoolUsd] = useState(formatMicroUsdAsInputDollars(budget.sharedPoolMicroUsd));
  const [defaultAccountCapUsd, setDefaultAccountCapUsd] = useState(formatMicroUsdAsInputDollars(budget.defaultAccountCapMicroUsd));
  const [budgetReason, setBudgetReason] = useState('');
  const [budgetStepUp, setBudgetStepUp] = useState(false);

  const budgetSyncKey = `${budget.globalCapMicroUsd}:${budget.studentPoolMicroUsd}:${budget.sharedPoolMicroUsd}:${budget.defaultAccountCapMicroUsd}`;
  const [prevBudgetSyncKey, setPrevBudgetSyncKey] = useState(budgetSyncKey);
  if (prevBudgetSyncKey !== budgetSyncKey) {
    setPrevBudgetSyncKey(budgetSyncKey);
    setGlobalCapUsd(formatMicroUsdAsInputDollars(budget.globalCapMicroUsd));
    setStudentPoolUsd(formatMicroUsdAsInputDollars(budget.studentPoolMicroUsd));
    setSharedPoolUsd(formatMicroUsdAsInputDollars(budget.sharedPoolMicroUsd));
    setDefaultAccountCapUsd(formatMicroUsdAsInputDollars(budget.defaultAccountCapMicroUsd));
  }

  useEffect(() => {
    if (!endpointModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && busyKey === null) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setEndpointModalOpen(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [endpointModalOpen, busyKey]);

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

  const candidateModels = useMemo(
    () =>
      buildStudioV83ProfileView({
        profileId: 'affordable',
        nowIsoUtc: fetchedAtUtc,
        emergencyStopped: externalBlocked,
      }).candidateModels,
    [fetchedAtUtc, externalBlocked],
  );

  const endpointFormValidation = useMemo(() => {
    const errors: string[] = [];
    const id = epEndpointId.trim();
    const provider = epProvider.trim();
    const modelRev = epModelRevision.trim();
    const region = epRegion.trim();
    const retention = epRetentionPolicy.trim();
    const inPrice = parseExactUsdPerMillionToNanoUsd(epInputUsdPerM);
    const outPrice = parseExactUsdPerMillionToNanoUsd(epOutputUsdPerM);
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
      errors.push('Forbidden OpenRouter alias/suffix (:free, :online, :nitro, :floor, :exacto, :extended, :batch, :tee)');
    }
    if (!region || region.length > 64) errors.push('Region required');
    if (!retention || retention.length > 64) errors.push('Retention policy required');
    if (inPrice === null) errors.push('Input price must be a valid $/1M amount (up to 3 decimals)');
    if (outPrice === null) errors.push('Output price must be a valid $/1M amount (up to 3 decimals)');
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
    epInputUsdPerM,
    epOutputUsdPerM,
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
          : 'Pin a concrete upstream ZDR host (e.g. OpenAI, Google, Anthropic, Mistral).',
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
    setEpExactEndpointSlug('');
    setEpSafetyRetention(null);
    setEpQualificationReceiptId(null);
    setEpQualificationExpiresAt(null);
    setEditingBaselineEp(null);
    setQualifyNotice(null);
    setEpModelRevision(preset.modelRevision);
    setEpModality(preset.modality);
    setEpCapabilityClass(preset.capabilityClass);
    setEpRegion(preset.region);
    setEpRetentionPolicy(preset.retentionPolicy);
    setEpPrivateDataApproved(false);
    setEpInputUsdPerM(formatNanoUsdAsInputPerMillion(Number(preset.inputNanoUsdPerToken)));
    setEpOutputUsdPerM(formatNanoUsdAsInputPerMillion(Number(preset.outputNanoUsdPerToken)));
    setEpMaxRpm(preset.recommendedRpm);
    setEpMaxTpm(preset.recommendedTpm);
    setEpMaxConcurrency(preset.recommendedConcurrency);
    setEpApprovalStatus('draft');
    setEpExpiresAt(defaultExpiryIso);
    setIsEditingExistingEndpoint(false);
  }

  function openNewEndpointModal() {
    setEpEndpointId('');
    setEpProvider('OpenAI');
    setEpExactEndpointSlug('');
    setEpSafetyRetention(null);
    setEpQualificationReceiptId(null);
    setEpQualificationExpiresAt(null);
    setEditingBaselineEp(null);
    setQualifyNotice(null);
    setEpModelRevision('');
    setEpModality('text');
    setEpCapabilityClass('routine_tutor');
    setEpRegion('eu-west');
    setEpRetentionPolicy('zero_data_retention');
    setEpPrivateDataApproved(false);
    setEpInputUsdPerM('0.40');
    setEpOutputUsdPerM('1.60');
    setEpMaxRpm('60');
    setEpMaxTpm('60000');
    setEpMaxConcurrency('4');
    setEpApprovalStatus('draft');
    setEpExpiresAt(defaultExpiryIso);
    setEpReason('');
    setEpStepUp(false);
    setShowAdvancedEndpoint(false);
    setIsEditingExistingEndpoint(false);
    setModalError(null);
    setEndpointModalOpen(true);
  }

  function openEditEndpointModal(ep: StudioEndpointItem) {
    setEpEndpointId(ep.endpointId);
    setEpProvider(ep.provider);
    setEpExactEndpointSlug(ep.exactEndpointSlug ?? '');
    setEpSafetyRetention(typeof ep.safetyRetention === 'boolean' ? ep.safetyRetention : null);
    setEpQualificationReceiptId(ep.qualificationReceiptId ?? null);
    setEpQualificationExpiresAt(ep.qualificationExpiresAt ?? null);
    setEditingBaselineEp(ep);
    setQualifyNotice(null);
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
    setEpPrivateDataApproved(ep.privateDataApproved === true);
    setEpInputUsdPerM(formatNanoUsdAsInputPerMillion(ep.inputNanoUsdPerToken));
    setEpOutputUsdPerM(formatNanoUsdAsInputPerMillion(ep.outputNanoUsdPerToken));
    setEpMaxRpm(String(ep.maxRpm ?? 60));
    setEpMaxTpm(String(ep.maxTpm ?? 60000));
    setEpMaxConcurrency(String(ep.maxConcurrency ?? 4));
    setEpApprovalStatus(
      STUDIO_ENDPOINT_STATUSES.includes(ep.approvalStatus as StudioEndpointStatus)
        ? (ep.approvalStatus as StudioEndpointStatus)
        : 'draft',
    );
    setEpExpiresAt(ep.expiresAt);
    setEpReason('');
    setEpStepUp(false);
    setIsEditingExistingEndpoint(true);
    setShowAdvancedEndpoint(true);
    setModalError(null);
    setEndpointModalOpen(true);
  }

  const securityEditWillInvalidateQualification = useMemo(() => {
    if (!isEditingExistingEndpoint || !editingBaselineEp || !editingBaselineEp.qualificationReceiptId) {
      return false;
    }
    if (epQualificationReceiptId && epQualificationReceiptId !== editingBaselineEp.qualificationReceiptId) {
      return false;
    }
    const baselineSafety =
      typeof editingBaselineEp.safetyRetention === 'boolean' ? editingBaselineEp.safetyRetention : null;
    return (
      epProvider.trim() !== editingBaselineEp.provider ||
      epExactEndpointSlug.trim() !== (editingBaselineEp.exactEndpointSlug ?? '') ||
      epSafetyRetention !== baselineSafety ||
      epModelRevision.trim() !== editingBaselineEp.modelRevision ||
      epModality !== editingBaselineEp.modality ||
      epCapabilityClass !== (editingBaselineEp.capabilityClass ?? 'routine_tutor') ||
      epRegion.trim() !== editingBaselineEp.region ||
      epRetentionPolicy.trim() !== editingBaselineEp.retentionPolicy ||
      epPrivateDataApproved !== (editingBaselineEp.privateDataApproved === true) ||
      (endpointFormValidation.inPrice !== null &&
        endpointFormValidation.inPrice !== editingBaselineEp.inputNanoUsdPerToken) ||
      (endpointFormValidation.outPrice !== null &&
        endpointFormValidation.outPrice !== editingBaselineEp.outputNanoUsdPerToken)
    );
  }, [
    isEditingExistingEndpoint,
    editingBaselineEp,
    epQualificationReceiptId,
    epProvider,
    epExactEndpointSlug,
    epSafetyRetention,
    epModelRevision,
    epModality,
    epCapabilityClass,
    epRegion,
    epRetentionPolicy,
    epPrivateDataApproved,
    endpointFormValidation.inPrice,
    endpointFormValidation.outPrice,
  ]);

  async function handleInspectZdrCatalog() {
    if (!epModelRevision.trim()) {
      setQualifyNotice({ kind: 'error', text: 'Enter a Pinned Model Slug before inspecting OpenRouter ZDR.' });
      return;
    }
    setBusyKey('endpoint:inspect');
    setQualifyNotice(null);
    try {
      const res = await fetch('/api/admin/ai/endpoints/qualify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'inspect',
          modelRevision: epModelRevision.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setQualifyNotice({
          kind: 'error',
          text: `ZDR inspect rejected (${typeof data.error === 'string' ? data.error : res.status}).`,
        });
        return;
      }
      const zdrEndpoints = Array.isArray(data.endpoints)
        ? (data.endpoints as ReadonlyArray<Record<string, unknown>>)
        : [];
      const first = zdrEndpoints[0];
      if (!first) {
        setQualifyNotice({
          kind: 'warn',
          text: 'No strict-ZDR endpoints matched this model slug in the live OpenRouter catalog.',
        });
        return;
      }
      if (typeof first.providerName === 'string' && first.providerName.trim()) {
        setEpProvider(first.providerName.trim());
      }
      if (typeof first.exactEndpointSlug === 'string' && first.exactEndpointSlug.trim()) {
        setEpExactEndpointSlug(first.exactEndpointSlug.trim());
      }
      const safetyRet = first.safetyRetention === true;
      setEpSafetyRetention(safetyRet);
      if (typeof first.inputNanoUsdPerToken === 'number') {
        setEpInputUsdPerM(formatNanoUsdAsInputPerMillion(first.inputNanoUsdPerToken));
      }
      if (typeof first.outputNanoUsdPerToken === 'number') {
        setEpOutputUsdPerM(formatNanoUsdAsInputPerMillion(first.outputNanoUsdPerToken));
      }
      const backupRes =
        data.backupResilience && typeof data.backupResilience === 'object'
          ? (data.backupResilience as Record<string, unknown>)
          : null;
      const needsBackup =
        first.isFirstPartyOrHyperscaler === false || backupRes?.resilient === false;
      const backupWarn = needsBackup
        ? ' Third-party ZDR host: pair with a first-party/hyperscaler backup (A14).'
        : '';
      const safetyWarn = safetyRet ? ' Safety-retention caveat detected.' : '';
      setQualifyNotice({
        kind: backupWarn || safetyWarn ? 'warn' : 'ok',
        text: `Matched ZDR slug "${String(first.exactEndpointSlug ?? first.providerName ?? '')}" (${zdrEndpoints.length} endpoint${zdrEndpoints.length === 1 ? '' : 's'}).${backupWarn}${safetyWarn}`,
      });
    } catch {
      setQualifyNotice({ kind: 'error', text: 'Network error inspecting OpenRouter ZDR catalog.' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRunThreeProbeMatrix() {
    const trimmedId = epEndpointId.trim();
    const trimmedSlug = epExactEndpointSlug.trim();
    const trimmedReason = epReason.trim() || 'Run 3-probe ZDR qualification matrix';
    if (!ENDPOINT_ID_RE.test(trimmedId)) {
      setQualifyNotice({ kind: 'error', text: 'Save the draft endpoint first so it has a registered Endpoint ID.' });
      return;
    }
    if (!trimmedSlug) {
      setQualifyNotice({
        kind: 'error',
        text: 'Inspect the ZDR catalog or enter the Exact OpenRouter Endpoint Slug before running the 3-probe matrix.',
      });
      return;
    }
    if (!epStepUp) {
      setQualifyNotice({ kind: 'error', text: 'Check MFA (aal2) before running paid 3-probe qualification.' });
      return;
    }
    setBusyKey('endpoint:qualify');
    setQualifyNotice(null);
    try {
      const res = await fetch('/api/admin/ai/endpoints/qualify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'run_matrix',
          endpointId: trimmedId,
          exactEndpointSlug: trimmedSlug,
          stepUpConfirmed: epStepUp,
          reason: trimmedReason,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setQualifyNotice({
          kind: 'error',
          text: `3-probe matrix rejected (${typeof data.error === 'string' ? data.error : res.status}).`,
        });
        return;
      }
      if (data.qualified === false) {
        const failedProbe = typeof data.failedProbe === 'string' ? data.failedProbe : 'unknown_probe';
        const reasonText = typeof data.reason === 'string' ? `: ${data.reason}` : '';
        setQualifyNotice({
          kind: 'error',
          text: `3-probe matrix failed at ${failedProbe}${reasonText}.`,
        });
        return;
      }
      const receipt =
        data.receipt && typeof data.receipt === 'object'
          ? (data.receipt as Record<string, unknown>)
          : null;
      const mintedReceiptId = typeof receipt?.receiptId === 'string' ? receipt.receiptId : null;
      const mintedExpiresAt = typeof receipt?.expiresAt === 'string' ? receipt.expiresAt : null;
      if (mintedReceiptId) {
        setEpQualificationReceiptId(mintedReceiptId);
        setEpQualificationExpiresAt(mintedExpiresAt);
        setQualifyNotice({
          kind: 'ok',
          text: `3-probe matrix PASSED. Server minted immutable receipt ${mintedReceiptId.slice(0, 8)}… — save endpoint to bind.`,
        });
      } else {
        setQualifyNotice({ kind: 'warn', text: 'Qualification completed without a minted receipt.' });
      }
    } catch {
      setQualifyNotice({ kind: 'error', text: 'Network error running 3-probe qualification matrix.' });
    } finally {
      setBusyKey(null);
    }
  }

  function getDraft(attempt: StudioUncertainAttemptItem) {
    return (
      reconcileDrafts[attempt.attemptId] ?? {
        receiptId: '',
        finalState: 'failed_unbilled' as const,
        inputTokens: '0',
        outputTokens: '0',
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
    // M2: when switching to settled, clear tokens to blank so operators enter verified receipt totals explicitly
    const nextPatch =
      patch.finalState === 'settled' && current.finalState !== 'settled'
        ? { ...patch, inputTokens: '', outputTokens: '' }
        : patch;
    setReconcileDrafts(prev => ({
      ...prev,
      [attempt.attemptId]: { ...current, ...nextPatch },
    }));
  }

  async function postAdmin(key: string, path: string, body: unknown, onModalError?: (msg: string) => void) {
    setBusyKey(key);
    setStatusMessage(null);
    setModalError(null);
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
        const msg = `Rejected (${err}${detail})`;
        if (onModalError) onModalError(msg);
        else setStatusMessage({ kind: 'error', text: msg });
        return false;
      }
      setStatusMessage({ kind: 'ok', text: 'Saved. View refreshed.' });
      router.refresh();
      return true;
    } catch {
      const msg = 'Network error communicating with AI Studio API.';
      if (onModalError) onModalError(msg);
      else setStatusMessage({ kind: 'error', text: msg });
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSubmitEndpoint(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = epReason.trim();
    if (!trimmed) {
      setModalError('Enter a short reason before saving this model.');
      return;
    }
    if (!endpointFormValidation.valid) {
      setModalError(`Fix validation errors: ${endpointFormValidation.errors.join('; ')}`);
      return;
    }
    const ok = await postAdmin(
      `endpoint:upsert:${epEndpointId.trim()}`,
      '/api/admin/ai/endpoints',
      {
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
        stepUpConfirmed: epApprovalStatus === 'approved' ? epStepUp : false,
        reason: trimmed,
        exactEndpointSlug: epExactEndpointSlug.trim() || null,
        safetyRetention: epSafetyRetention,
        qualificationReceiptId: securityEditWillInvalidateQualification ? null : epQualificationReceiptId,
      },
      setModalError,
    );
    if (ok) {
      setEndpointModalOpen(false);
    }
  }

  async function handleConfirmPendingAction(payload: { readonly reason: string; readonly stepUpConfirmed: boolean }) {
    if (!pendingAction) return;
    if (pendingAction.kind === 'endpoint_status') {
      const ok = await postAdmin(
        `endpoint:${pendingAction.status}:${pendingAction.endpointId}`,
        `/api/admin/ai/endpoints/${encodeURIComponent(pendingAction.endpointId)}/status`,
        {
          approvalStatus: pendingAction.status,
          stepUpConfirmed: pendingAction.status === 'approved' ? payload.stepUpConfirmed : false,
          reason: payload.reason,
        },
        setModalError,
      );
      if (ok) setPendingAction(null);
      return;
    }
    if (pendingAction.kind === 'budget_freeze') {
      const ok = await postAdmin(
        'budget:freeze',
        '/api/admin/ai/budget',
        {
          periodKey: budget.periodKeyUtc,
          globalCapMicroUsd: 0,
          studentPoolMicroUsd: 0,
          sharedPoolMicroUsd: 0,
          defaultAccountCapMicroUsd: 0,
          stepUpConfirmed: false,
          reason: payload.reason,
        },
        setModalError,
      );
      if (ok) setPendingAction(null);
      return;
    }
    if (pendingAction.kind === 'reconcile') {
      const att = pendingAction.attempt;
      const draft = getDraft(att);
      const inTok = parseStrictNonNegInt(draft.inputTokens);
      const outTok = parseStrictNonNegInt(draft.outputTokens);
      if (!draft.receiptId.trim() || inTok === null || outTok === null) {
        setModalError('Provide a valid receipt ID and verified non-negative integer token counts.');
        return;
      }
      const ok = await postAdmin(
        `reconcile:${att.attemptId}`,
        `/api/admin/ai/reconciliation/${att.attemptId}`,
        {
          receiptId: draft.receiptId.trim(),
          finalState: draft.finalState,
          inputTokens: inTok,
          outputTokens: outTok,
          stepUpConfirmed: payload.stepUpConfirmed,
          reason: payload.reason,
        },
        setModalError,
      );
      if (ok) setPendingAction(null);
    }
  }

  const fieldClass =
    'mt-2 w-full h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-base text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none transition-colors';

  const confirmModalSpec = useMemo(() => {
    if (!pendingAction) return null;
    if (pendingAction.kind === 'endpoint_status') {
      if (pendingAction.status === 'approved') {
        return {
          title: `Approve ${pendingAction.endpointId}`,
          description: 'Marks this model endpoint as approved for validated routing configurations.',
          confirmLabel: 'Approve Model',
          tone: 'emerald' as const,
          requireStepUp: true,
          placeholder: 'e.g. Verified ZDR host and pricing',
        };
      }
      if (pendingAction.status === 'quarantined') {
        return {
          title: `Quarantine ${pendingAction.endpointId}`,
          description: 'Immediately blocks new traffic to this model while keeping its record for review.',
          confirmLabel: 'Quarantine Model',
          tone: 'danger' as const,
          requireStepUp: false,
          placeholder: 'e.g. Latency spike or provider outage',
        };
      }
      return {
        title: `Revoke ${pendingAction.endpointId}`,
        description: 'Permanently blocks this model endpoint from routing.',
        confirmLabel: 'Revoke Model',
        tone: 'danger' as const,
        requireStepUp: false,
        placeholder: 'e.g. Model deprecated or policy revoked',
      };
    }
    if (pendingAction.kind === 'budget_freeze') {
      return {
        title: 'Freeze Monthly Cap to $0.00',
        description: `Sets all spend caps for ${budget.periodKeyUtc} to $0.00 immediately. External AI calls will stop.`,
        confirmLabel: 'Freeze to $0.00',
        tone: 'danger' as const,
        requireStepUp: false,
        placeholder: 'e.g. Emergency spend freeze',
      };
    }
    return {
      title: `Settle Attempt ${pendingAction.attempt.attemptId}`,
      description: `Records final settlement (${getDraft(pendingAction.attempt).finalState}) and releases held budget/slots.`,
      confirmLabel: 'Confirm Settlement',
      tone: 'default' as const,
      requireStepUp: true,
      placeholder: 'e.g. Matched OpenRouter receipt',
    };
  }, [pendingAction, budget.periodKeyUtc, reconcileDrafts]);

  return (
    <div className="font-jakarta space-y-5">
      {statusMessage && (
        <p
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={
            statusMessage.kind === 'ok'
              ? 'rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-5 py-4 text-base font-semibold text-emerald-200'
              : 'rounded-xl border border-red-500/35 bg-red-500/10 px-5 py-4 text-base font-semibold text-red-200'
          }
        >
          {statusMessage.text}
        </p>
      )}

      {/* ==================== MODELS TAB ==================== */}
      {view === 'models' && (() => {
        const isFramed = true;
        const isSplit = false;
        const sectionWrapCls =
          'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';
        const headerCls =
          'px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4';
        const selectedEp =
          filteredEndpoints.find(ep => ep.endpointId === selectedEndpointId) ?? filteredEndpoints[0] ?? null;

        const modelsContent = (
          <div className="space-y-9">
            <section aria-labelledby="endpoints-heading" className={sectionWrapCls}>
              <div className={headerCls}>
                <div>
                  <h2 id="endpoints-heading" className="text-[24px] font-extrabold tracking-[-0.02em] text-white">
                    Registered Models <span className="font-num text-zinc-300 ml-1">{endpoints.length}</span>
                  </h2>
                  <div className="flex flex-wrap items-center gap-3 text-[15px] font-bold font-num text-zinc-300 mt-1">
                    <span className={routingReadyCount > 0 ? 'text-emerald-400' : ''}>
                      {routingReadyCount} routing-ready
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{endpoints.filter(e => e.approvalStatus === 'approved').length} approved</span>
                  </div>
                </div>

                {canApproveEndpoint && (
                  <button
                    type="button"
                    onClick={openNewEndpointModal}
                    className="inline-flex items-center gap-2 h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black transition-colors cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Add Model</span>
                  </button>
                )}
              </div>

              {endpoints.length > 0 && (
                <div
                  className={`${
                    isFramed ? 'px-6 py-4 bg-[#000000] border-b border-white/[0.08]' : 'pb-4'
                  } flex flex-wrap items-center justify-between gap-4`}
                >
                  <div className="relative flex-1 min-w-[220px] max-w-md">
                    <Search className="w-[18px] h-[18px] text-zinc-400 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      aria-label="Filter registered models"
                      value={endpointSearch}
                      onChange={e => setEndpointSearch(e.target.value)}
                      placeholder="Filter by ID, provider, or slug..."
                      className="w-full h-11 rounded-full border border-white/[0.14] bg-[#000000] pl-11 pr-4 text-[15px] text-white placeholder:text-zinc-500 focus:border-white/45 focus:outline-none"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter models by status">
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
                        className={`rounded-full border px-4 py-2 text-[14px] font-bold transition-colors cursor-pointer ${
                          endpointFilter === opt.id
                            ? 'border-white bg-white text-black'
                            : 'border-white/[0.14] bg-[#000000] text-zinc-300 hover:border-white/30 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {endpoints.length === 0 ? (
                <div className="px-6 py-10 flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <p className="text-[18px] font-bold text-white">No external models registered</p>
                    <p className="text-[15.5px] text-zinc-400">
                      GetStudy currently runs in local search-only mode ($0 spend).
                    </p>
                  </div>
                  {canApproveEndpoint && (
                    <button
                      type="button"
                      onClick={openNewEndpointModal}
                      className="inline-flex items-center gap-2 rounded-full border border-white/[0.18] bg-[#000000] hover:bg-white/[0.08] px-5 py-2.5 text-[15px] font-bold text-white transition-colors cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                      <span>Register First Model</span>
                    </button>
                  )}
                </div>
              ) : filteredEndpoints.length === 0 ? (
                <p className="px-6 py-10 text-[16px] text-zinc-400">
                  No registered models match the current filter.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                        <th className="py-3.5 px-5">Model</th>
                        <th className="py-3.5 px-5">Provider</th>
                        {!isSplit && <th className="py-3.5 px-5 text-right">Est. / 1k Turns</th>}
                        <th className="py-3.5 px-5">Status</th>
                        {!isSplit && (canDisable || canApproveEndpoint) && (
                          <th className="py-3.5 px-5 text-right">Actions</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.08]">
                      {filteredEndpoints.map(ep => {
                        const routingEval = evaluatePrimaryRoutingEligibility(ep, fetchedAtUtc);
                        const activeRow = isSplit && selectedEp?.endpointId === ep.endpointId;
                        return (
                          <tr
                            key={ep.endpointId}
                            onClick={isSplit ? () => setSelectedEndpointId(ep.endpointId) : undefined}
                            className={`${isSplit ? 'cursor-pointer' : ''} ${
                              activeRow ? 'bg-white/[0.07]' : 'hover:bg-white/[0.03]'
                            } transition-colors`}
                          >
                            <td className="py-4 px-5">
                              <div className="flex items-center gap-3.5 min-w-0">
                                <ModelProviderBadge provider={ep.provider} modelRevision={ep.modelRevision} size="sm" />
                                <div className="min-w-0">
                                  <div className="text-[16px] font-bold text-white truncate">{ep.endpointId}</div>
                                  <div className="font-mono text-[13.5px] text-zinc-400 truncate">
                                    {ep.modelRevision}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="py-4 px-5 text-[15px] text-zinc-200 whitespace-nowrap">
                              <div>{ep.provider}</div>
                              <div className="text-[13.5px] text-zinc-400">{ep.region}</div>
                            </td>
                            {!isSplit && (
                              <td className="py-4 px-5 text-right tabular-nums whitespace-nowrap">
                                <div className="text-[15.5px] font-bold text-white">
                                  {formatCostPerThousandTurns(ep.inputNanoUsdPerToken, ep.outputNanoUsdPerToken)}
                                </div>
                                <div className="text-[13.5px] text-zinc-400">
                                  {formatNanoUsdPerMillion(ep.inputNanoUsdPerToken)} /{' '}
                                  {formatNanoUsdPerMillion(ep.outputNanoUsdPerToken)}
                                </div>
                              </td>
                            )}
                            <td className="py-4 px-5 whitespace-nowrap">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`inline-flex rounded-full border px-3 py-1 text-[13.5px] font-bold capitalize ${getEndpointStatusBadge(ep.approvalStatus)}`}
                                >
                                  {ep.approvalStatus}
                                </span>
                                {routingEval.eligible && (
                                  <span className="inline-flex rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3 py-1 text-[13.5px] font-bold text-emerald-300">
                                    Routing Ready
                                  </span>
                                )}
                              </div>
                            </td>
                            {!isSplit && (canDisable || canApproveEndpoint) && (
                              <td className="py-4 px-5 text-right whitespace-nowrap">
                                <div className="inline-flex items-center gap-2">
                                  {canApproveEndpoint && (
                                    <button
                                      type="button"
                                      disabled={busyKey !== null}
                                      onClick={() => openEditEndpointModal(ep)}
                                      className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-[14px] font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      <Edit3 className="w-3.5 h-3.5" />
                                      <span>Edit</span>
                                    </button>
                                  )}
                                  {canApproveEndpoint && ep.approvalStatus !== 'approved' && (
                                    <button
                                      type="button"
                                      disabled={busyKey !== null}
                                      onClick={() => {
                                        setModalError(null);
                                        setPendingAction({
                                          kind: 'endpoint_status',
                                          endpointId: ep.endpointId,
                                          status: 'approved',
                                        });
                                      }}
                                      className="rounded-full border border-emerald-500/35 bg-emerald-500/12 hover:bg-emerald-500/20 px-3.5 py-1.5 text-[14px] font-bold text-emerald-300 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      Approve
                                    </button>
                                  )}
                                  {canDisable && ep.approvalStatus !== 'quarantined' && (
                                    <button
                                      type="button"
                                      disabled={busyKey !== null}
                                      onClick={() => {
                                        setModalError(null);
                                        setPendingAction({
                                          kind: 'endpoint_status',
                                          endpointId: ep.endpointId,
                                          status: 'quarantined',
                                        });
                                      }}
                                      className="rounded-full border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 px-3.5 py-1.5 text-[14px] font-bold text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      Quarantine
                                    </button>
                                  )}
                                  {canDisable && ep.approvalStatus !== 'revoked' && (
                                    <button
                                      type="button"
                                      disabled={busyKey !== null}
                                      onClick={() => {
                                        setModalError(null);
                                        setPendingAction({
                                          kind: 'endpoint_status',
                                          endpointId: ep.endpointId,
                                          status: 'revoked',
                                        });
                                      }}
                                      className="rounded-full border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 px-3.5 py-1.5 text-[14px] font-bold text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      Revoke
                                    </button>
                                  )}
                                </div>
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

            {/* V8.3 RESEARCH CANDIDATES — Organized Table */}
            <section
              aria-labelledby="v83-candidates-heading"
              data-testid="v83-candidates-list"
              className={sectionWrapCls}
            >
              <div className={headerCls}>
                <div>
                  <h2 id="v83-candidates-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                    V8.3 Research Candidates ({candidateModels.length})
                  </h2>
                  <p className="text-[15px] text-zinc-400 mt-0.5">
                    Target model roles for STEM solving, independent verification, OCR, and embeddings.
                  </p>
                </div>
                <span className="rounded-full border border-white/[0.14] bg-[#000000] px-3.5 py-1 text-[13.5px] font-semibold text-zinc-300">
                  Blueprint
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                      <th className="py-3.5 px-5">Model</th>
                      <th className="py-3.5 px-5">Provider</th>
                      <th className="py-3.5 px-5">Role</th>
                      <th className="py-3.5 px-5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.08]">
                    {candidateModels.map(m => (
                      <tr key={m.templateId} className="hover:bg-white/[0.03] transition-colors">
                        <td className="py-4 px-5 text-[16px] font-bold text-white">{m.label}</td>
                        <td className="py-4 px-5 text-[15.5px] text-zinc-300">{m.provider}</td>
                        <td className="py-4 px-5 text-[15px] text-zinc-300">{humanizeRole(m.role)}</td>
                        <td className="py-4 px-5 text-right whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1 text-[13.5px] font-bold ${
                              m.selectable
                                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                                : 'border-white/[0.14] bg-[#000000] text-zinc-400'
                            }`}
                          >
                            {m.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                            <span>{m.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        );

        if (!isSplit) return modelsContent;

        const selectedEval = selectedEp ? evaluatePrimaryRoutingEligibility(selectedEp, fetchedAtUtc) : null;
        return (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">
            <div className="xl:col-span-8">{modelsContent}</div>
            <aside className="xl:col-span-4 rounded-2xl border border-white/[0.12] bg-[#050507] p-6 space-y-5 sticky top-6">
              {selectedEp ? (
                <>
                  <div className="flex items-start gap-3.5">
                    <ModelProviderBadge provider={selectedEp.provider} modelRevision={selectedEp.modelRevision} />
                    <div className="min-w-0">
                      <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                        Selected Model
                      </p>
                      <h3 className="text-[20px] font-bold text-white truncate mt-0.5">
                        {selectedEp.endpointId}
                      </h3>
                    </div>
                  </div>

                  <dl className="divide-y divide-white/[0.08] text-[15px]">
                    <div className="py-3 flex justify-between gap-3">
                      <dt className="text-zinc-400">Provider</dt>
                      <dd className="font-semibold text-white">{selectedEp.provider}</dd>
                    </div>
                    <div className="py-3 flex justify-between gap-3">
                      <dt className="text-zinc-400">Model Slug</dt>
                      <dd className="font-mono text-[13.5px] text-zinc-200 truncate max-w-[200px]">
                        {selectedEp.modelRevision}
                      </dd>
                    </div>
                    <div className="py-3 flex justify-between gap-3">
                      <dt className="text-zinc-400">Cost / 1k Turns</dt>
                      <dd className="font-bold text-white tabular-nums">
                        {formatCostPerThousandTurns(selectedEp.inputNanoUsdPerToken, selectedEp.outputNanoUsdPerToken)}
                      </dd>
                    </div>
                    <div className="py-3 flex justify-between gap-3">
                      <dt className="text-zinc-400">Region</dt>
                      <dd className="text-zinc-200">{selectedEp.region}</dd>
                    </div>
                    <div className="py-3 flex justify-between gap-3">
                      <dt className="text-zinc-400">Routing</dt>
                      <dd className={selectedEval?.eligible ? 'font-bold text-emerald-400' : 'text-zinc-400'}>
                        {selectedEval?.eligible ? 'Eligible' : selectedEval?.reasons[0] ?? 'Not Eligible'}
                      </dd>
                    </div>
                  </dl>

                  {(canApproveEndpoint || canDisable) && (
                    <div className="flex flex-wrap gap-2.5 pt-2">
                      {canApproveEndpoint && (
                        <button
                          type="button"
                          onClick={() => openEditEndpointModal(selectedEp)}
                          className="flex-1 rounded-full bg-white hover:bg-zinc-200 py-2.5 px-4 text-[14.5px] font-bold text-black cursor-pointer"
                        >
                          Edit Model
                        </button>
                      )}
                      {canApproveEndpoint && selectedEp.approvalStatus !== 'approved' && (
                        <button
                          type="button"
                          onClick={() => {
                            setModalError(null);
                            setPendingAction({ kind: 'endpoint_status', endpointId: selectedEp.endpointId, status: 'approved' });
                          }}
                          className="flex-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 hover:bg-emerald-500/20 py-2.5 px-4 text-[14.5px] font-bold text-emerald-300 cursor-pointer"
                        >
                          Approve
                        </button>
                      )}
                      {canDisable && selectedEp.approvalStatus !== 'revoked' && (
                        <button
                          type="button"
                          onClick={() => {
                            setModalError(null);
                            setPendingAction({ kind: 'endpoint_status', endpointId: selectedEp.endpointId, status: 'revoked' });
                          }}
                          className="w-full rounded-full border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 py-2.5 px-4 text-[14.5px] font-bold text-rose-300 cursor-pointer"
                        >
                          Revoke Model
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-4">
                  <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">Quick Register</p>
                  <h3 className="text-[20px] font-bold text-white">Add Your First Model</h3>
                  <p className="text-[15px] text-zinc-400 leading-relaxed">
                    Start from a pinned Zero-Data-Retention preset. Models save safely as Draft until approved.
                  </p>
                  <div className="space-y-2.5">
                    {MODEL_ENDPOINT_PRESETS.slice(0, 3).map(preset => (
                      <button
                        key={preset.endpointId}
                        type="button"
                        disabled={!canApproveEndpoint}
                        onClick={() => {
                          openNewEndpointModal();
                          applyPreset(preset);
                        }}
                        className="w-full text-left rounded-xl border border-white/[0.12] bg-[#000000] hover:border-white/[0.3] px-4 py-3.5 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <div className="text-[15px] font-bold text-white">{preset.label}</div>
                        <div className="text-[13.5px] text-zinc-400 mt-0.5">{preset.provider}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </aside>
          </div>
        );
      })()}

      {/* ==================== BUDGETS & SETTLEMENTS ==================== */}
      {view === 'budgets' && (() => {
        const isFramed = true;
        const isSplit = false;
        const sectionWrapCls =
          'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';
        const headerCls =
          'px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4';

        const budgetSection = (
          <section aria-labelledby="budget-ops-heading" className={sectionWrapCls}>
            <div className={headerCls}>
              <div>
                <h2 id="budget-ops-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                  Monthly Budget Caps ({budget.periodKeyUtc})
                </h2>
                <p className="text-[15px] text-zinc-400 mt-0.5">
                  Exact USD caps enforced on the server before every AI call.
                </p>
              </div>
              {canManageBudget && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => {
                    setModalError(null);
                    setPendingAction({ kind: 'budget_freeze' });
                  }}
                  className="rounded-full border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 px-5 py-2.5 text-[15px] font-bold text-rose-200 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  Freeze to $0.00
                </button>
              )}
            </div>

            <div className={isFramed ? 'p-6' : 'pt-2'}>
              {canManageBudget ? (
                <div className="space-y-6">
                  <div className={`grid gap-5 ${isSplit ? 'sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-4'}`}>
                    <label className="text-[15.5px] font-semibold text-zinc-200">
                      Global Cap ($)
                      <input
                        type="text"
                        inputMode="decimal"
                        value={globalCapUsd}
                        onChange={e => setGlobalCapUsd(e.target.value)}
                        placeholder="5.00"
                        className={`${fieldClass} font-mono`}
                      />
                    </label>
                    <label className="text-[15.5px] font-semibold text-zinc-200">
                      Student Pool ($)
                      <input
                        type="text"
                        inputMode="decimal"
                        value={studentPoolUsd}
                        onChange={e => setStudentPoolUsd(e.target.value)}
                        placeholder="4.00"
                        className={`${fieldClass} font-mono`}
                      />
                    </label>
                    <label className="text-[15.5px] font-semibold text-zinc-200">
                      Shared Pool ($)
                      <input
                        type="text"
                        inputMode="decimal"
                        value={sharedPoolUsd}
                        onChange={e => setSharedPoolUsd(e.target.value)}
                        placeholder="1.00"
                        className={`${fieldClass} font-mono`}
                      />
                    </label>
                    <label className="text-[15.5px] font-semibold text-zinc-200">
                      Per-Account Cap ($)
                      <input
                        type="text"
                        inputMode="decimal"
                        value={defaultAccountCapUsd}
                        onChange={e => setDefaultAccountCapUsd(e.target.value)}
                        placeholder="0.50"
                        className={`${fieldClass} font-mono`}
                      />
                    </label>
                  </div>

                  <div className="grid gap-4 md:grid-cols-[1fr_auto_auto] items-end">
                    <div>
                      <label htmlFor="studio-budget-reason" className="block text-[15.5px] font-semibold text-zinc-200">
                        Reason (required)
                      </label>
                      <input
                        id="studio-budget-reason"
                        type="text"
                        maxLength={500}
                        value={budgetReason}
                        onChange={e => setBudgetReason(e.target.value)}
                        placeholder="e.g. Monthly pilot budget update"
                        className={fieldClass}
                      />
                    </div>
                    <label className="flex items-center gap-2.5 h-12 rounded-xl border border-white/[0.14] bg-[#000000] px-4 text-[15px] font-bold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={budgetStepUp}
                        onChange={e => setBudgetStepUp(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      <span>MFA</span>
                    </label>
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => {
                        const trimmed = budgetReason.trim();
                        if (!trimmed) {
                          setStatusMessage({ kind: 'error', text: 'Enter a short reason before updating budget caps.' });
                          return;
                        }
                        const g = parseExactDollarsToMicroUsd(globalCapUsd);
                        const sp = parseExactDollarsToMicroUsd(studentPoolUsd);
                        const sh = parseExactDollarsToMicroUsd(sharedPoolUsd);
                        const ac = parseExactDollarsToMicroUsd(defaultAccountCapUsd);
                        if (g === null || sp === null || sh === null || ac === null) {
                          setStatusMessage({
                            kind: 'error',
                            text: 'All dollar caps must be non-negative numbers with at most 6 decimal places.',
                          });
                          return;
                        }
                        void postAdmin('budget:set', '/api/admin/ai/budget', {
                          periodKey: budget.periodKeyUtc,
                          globalCapMicroUsd: g,
                          studentPoolMicroUsd: sp,
                          sharedPoolMicroUsd: sh,
                          defaultAccountCapMicroUsd: ac,
                          stepUpConfirmed: budgetStepUp,
                          reason: trimmed,
                        }).then(ok => {
                          if (ok) {
                            setBudgetReason('');
                            setBudgetStepUp(false);
                          }
                        });
                      }}
                      className="h-12 rounded-full bg-white hover:bg-zinc-200 px-6 text-[15px] font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      {busyKey === 'budget:set' ? 'Updating...' : 'Apply Caps'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-4 text-[16px] text-zinc-400">
                  <span>
                    Current cap: <strong className="text-white">{formatExactDisplayUsd(budget.globalCapMicroUsd)}</strong>
                  </span>
                  <span>
                    Read-only for role <strong className="text-white">{actorRole}</strong>.
                  </span>
                </div>
              )}
            </div>
          </section>
        );

        const settlementsSection =
          uncertainAttempts.length === 0 ? (
            <div className="rounded-2xl border border-white/[0.12] bg-[#050507] px-6 py-5 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                <div>
                  <div className="text-[16px] font-bold text-white">All provider calls settled</div>
                  <div className="text-[14.5px] text-zinc-400">No timed-out charges holding budget or slots.</div>
                </div>
              </div>
              <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-1 text-[13.5px] font-bold text-emerald-300 shrink-0">
                0 pending
              </span>
            </div>
          ) : (
            <section
              aria-labelledby="reconcile-heading"
              className="rounded-2xl bg-[#050507] border border-rose-500/40 overflow-hidden"
            >
              <div className="px-6 py-5 bg-[#0a0a0d] border-b border-white/[0.10] flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <h2 id="reconcile-heading" className="text-[22px] font-bold tracking-[-0.02em] text-rose-400">
                    Pending Settlements ({uncertainAttempts.length})
                  </h2>
                  <p className="text-[15px] text-zinc-400">
                    Timed-out attempts hold budget until reconciled with verified receipts.
                  </p>
                </div>
              </div>

              {!canReconcile ? (
                <p className="px-6 py-7 text-[16px] text-zinc-400">
                  Owner role required to reconcile timed-out attempts.
                </p>
              ) : (
                <div className="divide-y divide-white/[0.08]">
                  {uncertainAttempts.map(att => {
                    const draft = getDraft(att);
                    return (
                      <div key={att.attemptId} className="p-6 space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[15px]">
                          <span className="font-mono font-bold text-white">{att.attemptId}</span>
                          <span className="font-mono text-zinc-400">
                            {att.endpointId} · Reserved {formatMicroUsd(att.reservedMicroUsd)} · HTTP{' '}
                            {att.httpStatus ?? 'timeout'}
                          </span>
                        </div>
                        <div className="grid gap-3.5 md:grid-cols-[1fr_auto_auto_auto_auto] items-end">
                          <label className="text-[15px] font-semibold text-zinc-200">
                            Receipt ID
                            <input
                              type="text"
                              value={draft.receiptId}
                              onChange={e => updateDraft(att, { receiptId: e.target.value })}
                              placeholder="gen-..."
                              className={`${fieldClass} font-mono`}
                            />
                          </label>
                          <div className="text-[15px] font-semibold text-zinc-200">
                            <span className="block mb-2">Outcome</span>
                            <AdminDropdown
                              ariaLabel="Settlement outcome"
                              value={draft.finalState}
                              onChange={v =>
                                updateDraft(att, {
                                  finalState: v === 'settled' ? 'settled' : 'failed_unbilled',
                                })
                              }
                              options={[
                                { value: 'failed_unbilled', label: 'Unbilled' },
                                { value: 'settled', label: 'Settled' },
                              ]}
                              menuMinWidthClass="min-w-[160px]"
                              roundedClass="rounded-xl"
                            />
                          </div>
                          <label className="text-[15px] font-semibold text-zinc-200">
                            In Tokens
                            <input
                              type="text"
                              inputMode="numeric"
                              value={draft.inputTokens}
                              placeholder={draft.finalState === 'settled' ? 'Receipt in' : '0'}
                              onChange={e => updateDraft(att, { inputTokens: e.target.value })}
                              className="mt-2 w-28 h-12 rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 font-mono text-[16px] text-white focus:border-white/45 focus:outline-none"
                            />
                          </label>
                          <label className="text-[15px] font-semibold text-zinc-200">
                            Out Tokens
                            <input
                              type="text"
                              inputMode="numeric"
                              value={draft.outputTokens}
                              placeholder={draft.finalState === 'settled' ? 'Receipt out' : '0'}
                              onChange={e => updateDraft(att, { outputTokens: e.target.value })}
                              className="mt-2 w-28 h-12 rounded-xl border border-white/[0.14] bg-[#000000] px-3.5 font-mono text-[16px] text-white focus:border-white/45 focus:outline-none"
                            />
                          </label>
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => {
                              setModalError(null);
                              setPendingAction({ kind: 'reconcile', attempt: att });
                            }}
                            className="h-12 rounded-full bg-white hover:bg-zinc-200 px-6 text-[15px] font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                          >
                            Settle
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );

        if (isSplit) {
          return (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">
              <div className="xl:col-span-7">{budgetSection}</div>
              <div className="xl:col-span-5 space-y-5 sticky top-6">
                <div className="rounded-2xl border border-white/[0.12] bg-[#050507] p-6 space-y-4">
                  <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                    Active Policy Summary
                  </p>
                  <dl className="divide-y divide-white/[0.08] text-[15.5px] tabular-nums">
                    <div className="py-3 flex justify-between">
                      <dt className="text-zinc-400">Global Cap</dt>
                      <dd className="font-bold text-white">{formatExactDisplayUsd(budget.globalCapMicroUsd)}</dd>
                    </div>
                    <div className="py-3 flex justify-between">
                      <dt className="text-zinc-400">Student Pool</dt>
                      <dd className="font-bold text-white">{formatExactDisplayUsd(budget.studentPoolMicroUsd)}</dd>
                    </div>
                    <div className="py-3 flex justify-between">
                      <dt className="text-zinc-400">Shared Pool</dt>
                      <dd className="font-bold text-white">{formatExactDisplayUsd(budget.sharedPoolMicroUsd)}</dd>
                    </div>
                    <div className="py-3 flex justify-between">
                      <dt className="text-zinc-400">Default Per-Account</dt>
                      <dd className="font-bold text-white">
                        {formatExactDisplayUsd(budget.defaultAccountCapMicroUsd)}
                      </dd>
                    </div>
                  </dl>
                </div>
                {settlementsSection}
              </div>
            </div>
          );
        }

        return (
          <div className="space-y-8">
            {budgetSection}
            {settlementsSection}
          </div>
        );
      })()}

      {/* ==================== PORTALED ADD / EDIT MODEL MODAL ==================== */}
      {endpointModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={isEditingExistingEndpoint ? `Edit ${epEndpointId}` : 'Register Model Endpoint'}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => {
                if (busyKey === null) setEndpointModalOpen(false);
              }}
              aria-hidden="true"
            />
            <div className="font-jakarta relative z-10 w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)]">
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4 sticky top-0 z-10">
                <div className="flex items-center gap-3.5">
                  <ModelProviderBadge provider={epProvider} modelRevision={epModelRevision} size="sm" />
                  <h2 className="text-[22px] font-extrabold tracking-[-0.02em] text-white">
                    {isEditingExistingEndpoint
                      ? `Update Model (${epEndpointId})`
                      : 'Register Model Endpoint'}
                  </h2>
                </div>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => setEndpointModalOpen(false)}
                  aria-label="Close model dialog"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSubmitEndpoint} className="p-7 space-y-6">
                {modalError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3.5 text-base font-semibold text-red-200"
                  >
                    {modalError}
                  </div>
                )}

                {!isEditingExistingEndpoint && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <span className="text-lg font-bold text-white">Pinned Model Presets</span>
                        <span className="block sm:inline sm:ml-3 text-[15px] text-zinc-400">
                          Prefills safely as Draft ($0 until approved)
                        </span>
                      </div>
                      <div className="flex items-center gap-2" role="group" aria-label="Preset category">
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
                            className={`rounded-full border px-4 py-1.5 text-sm font-bold transition-colors cursor-pointer ${
                              presetCategoryFilter === cat.id
                                ? 'border-white bg-white text-black'
                                : 'border-white/[0.14] bg-black text-zinc-300 hover:border-white/30 hover:text-white'
                            }`}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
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
                            className={`text-left rounded-xl border p-4 transition-colors cursor-pointer flex flex-col justify-between gap-3 ${
                              isSelected
                                ? 'border-white/50 bg-white/[0.06]'
                                : 'border-white/[0.10] bg-black hover:border-white/25 hover:bg-white/[0.03]'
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
                                  <span className="text-base font-bold text-white truncate">{preset.label}</span>
                                  <span className="rounded-md border border-white/[0.10] bg-[#09090b] px-2.5 py-0.5 text-sm font-semibold text-zinc-300 shrink-0">
                                    {preset.provider}
                                  </span>
                                </div>
                                <p className="mt-1 font-mono text-sm text-zinc-400 truncate">
                                  {preset.modelRevision}
                                </p>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-white/[0.08] text-sm font-jakarta tabular-nums">
                              <span className="text-zinc-400">
                                {formatNanoUsdPerMillion(inNum)} / {formatNanoUsdPerMillion(outNum)}
                              </span>
                              <span className="font-bold text-white">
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

                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label htmlFor="endpoint-id-input" className="block text-base font-semibold text-zinc-200">
                      Endpoint ID
                    </label>
                    <input
                      id="endpoint-id-input"
                      type="text"
                      required
                      value={epEndpointId}
                      onChange={e => setEpEndpointId(e.target.value)}
                      placeholder="openrouter-gpt-4-1-mini"
                      className={`${fieldClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label htmlFor="endpoint-provider-input" className="block text-base font-semibold text-zinc-200">
                      Upstream Provider
                    </label>
                    <input
                      id="endpoint-provider-input"
                      type="text"
                      list="openrouter-provider-suggestions"
                      required
                      value={epProvider}
                      onChange={e => setEpProvider(e.target.value)}
                      placeholder="OpenAI"
                      className={fieldClass}
                    />
                    <datalist id="openrouter-provider-suggestions">
                      {UPSTREAM_PROVIDER_SUGGESTIONS.map(host => (
                        <option key={host} value={host} />
                      ))}
                    </datalist>
                  </div>
                  <div>
                    <label htmlFor="endpoint-model-revision-input" className="block text-base font-semibold text-zinc-200">
                      Pinned Model Slug
                    </label>
                    <input
                      id="endpoint-model-revision-input"
                      type="text"
                      required
                      value={epModelRevision}
                      onChange={e => setEpModelRevision(e.target.value)}
                      placeholder="openai/gpt-4.1-mini-2025-04-14"
                      className={`${fieldClass} font-mono`}
                    />
                  </div>
                </div>

                {endpointFormWarnings.length > 0 && (
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-4 py-3 text-[15px] font-medium text-rose-200">
                    {endpointFormWarnings.join(' ')}
                  </div>
                )}

                {securityEditWillInvalidateQualification && (
                  <div
                    role="alert"
                    className="rounded-xl border border-amber-500/40 bg-amber-500/12 px-4 py-3 text-[14.5px] font-semibold text-amber-200"
                  >
                    Security-relevant edit detected (F12): modifying provider, exact slug, model revision, pricing, or retention policy will clear the existing qualification receipt until re-qualified via the 3-probe matrix.
                  </div>
                )}

                {/* Exact OpenRouter ZDR Slug & Live 3-Probe Qualification Bar (F11 / F15) */}
                <div className="rounded-xl border border-white/[0.12] bg-black/70 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-sm font-bold text-white">
                        Exact ZDR Endpoint Slug &amp; 3-Probe Qualification
                      </span>
                      <p className="text-xs text-zinc-400">
                        {epQualificationReceiptId
                          ? `Bound receipt ${epQualificationReceiptId.slice(0, 8)}…${epQualificationExpiresAt ? ` (expires ${epQualificationExpiresAt.slice(0, 10)})` : ''}`
                          : 'Unqualified — inspect ZDR catalog (free) and run 3-probe matrix before Production GO.'}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => void handleInspectZdrCatalog()}
                        className="rounded-lg border border-white/[0.16] bg-[#0a0a0d] hover:bg-white/[0.08] px-3 py-1.5 text-xs font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {busyKey === 'endpoint:inspect' ? 'Inspecting…' : 'Inspect ZDR Catalog (Free)'}
                      </button>
                      {isEditingExistingEndpoint && (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleRunThreeProbeMatrix()}
                          className="rounded-lg border border-emerald-500/40 bg-emerald-500/12 hover:bg-emerald-500/20 px-3 py-1.5 text-xs font-bold text-emerald-200 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          {busyKey === 'endpoint:qualify' ? 'Running 3 Probes…' : 'Run 3-Probe Matrix'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div>
                      <label htmlFor="endpoint-exact-slug-input" className="block text-xs font-semibold text-zinc-300">
                        Exact OpenRouter Endpoint Tag / Slug (e.g. azure, google-vertex/global)
                      </label>
                      <input
                        id="endpoint-exact-slug-input"
                        type="text"
                        value={epExactEndpointSlug}
                        onChange={e => setEpExactEndpointSlug(e.target.value)}
                        placeholder="openai or google-vertex/global"
                        className="mt-1 w-full h-10 rounded-lg border border-white/[0.14] bg-black px-3 text-sm font-mono text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
                      />
                    </div>
                    <label className="flex items-center gap-2.5 h-10 mt-auto rounded-lg border border-white/[0.12] bg-black px-3 text-xs font-semibold text-zinc-300 cursor-pointer">
                      <input
                        id="endpoint-safety-retention"
                        type="checkbox"
                        checked={epSafetyRetention === true}
                        onChange={e =>
                          setEpSafetyRetention(
                            e.target.checked
                              ? true
                              : epSafetyRetention === true
                                ? false
                                : null,
                          )
                        }
                        className="h-4 w-4 accent-white"
                      />
                      <span>
                        Upstream reports safety-retention caveat
                        {epSafetyRetention === null ? ' (unset)' : ''}
                      </span>
                    </label>
                  </div>
                  {qualifyNotice && (
                    <p
                      role={qualifyNotice.kind === 'error' ? 'alert' : 'status'}
                      className={`text-xs font-semibold ${
                        qualifyNotice.kind === 'error'
                          ? 'text-red-300'
                          : qualifyNotice.kind === 'warn'
                            ? 'text-amber-200'
                            : 'text-emerald-300'
                      }`}
                    >
                      {qualifyNotice.text}
                    </p>
                  )}
                </div>

                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label htmlFor="endpoint-input-price" className="block text-base font-semibold text-zinc-200">
                      Input Price ($ / 1M tok)
                    </label>
                    <input
                      id="endpoint-input-price"
                      type="text"
                      inputMode="decimal"
                      value={epInputUsdPerM}
                      onChange={e => setEpInputUsdPerM(e.target.value)}
                      placeholder="0.40"
                      className={`${fieldClass} font-mono`}
                    />
                    <span className="mt-1.5 block text-sm text-zinc-400 tabular-nums">
                      {endpointFormValidation.inPrice !== null
                        ? `${endpointFormValidation.inPrice} nano-USD/tok`
                        : 'Up to 3 decimal places'}
                    </span>
                  </div>

                  <div>
                    <label htmlFor="endpoint-output-price" className="block text-base font-semibold text-zinc-200">
                      Output Price ($ / 1M tok)
                    </label>
                    <input
                      id="endpoint-output-price"
                      type="text"
                      inputMode="decimal"
                      value={epOutputUsdPerM}
                      onChange={e => setEpOutputUsdPerM(e.target.value)}
                      placeholder="1.60"
                      className={`${fieldClass} font-mono`}
                    />
                    <span className="mt-1.5 block text-sm text-zinc-400 tabular-nums">
                      {endpointFormValidation.outPrice !== null && endpointFormValidation.inPrice !== null && epModality === 'text'
                        ? formatCostPerThousandTurns(endpointFormValidation.inPrice, endpointFormValidation.outPrice)
                        : endpointFormValidation.outPrice !== null
                          ? `${endpointFormValidation.outPrice} nano-USD/tok`
                          : 'Up to 3 decimal places'}
                    </span>
                  </div>

                  <div>
                    <label htmlFor="endpoint-status-select" className="block text-base font-semibold text-zinc-200">
                      Initial Status
                    </label>
                    <select
                      id="endpoint-status-select"
                      value={epApprovalStatus}
                      onChange={e => setEpApprovalStatus(e.target.value as StudioEndpointStatus)}
                      className={fieldClass}
                    >
                      <option value="draft">Draft (safe default)</option>
                      <option value="approved">Approved (requires MFA)</option>
                      <option value="quarantined">Quarantined</option>
                      <option value="revoked">Revoked</option>
                    </select>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-[1fr_auto] items-end">
                  <div>
                    <label htmlFor="studio-ops-reason" className="block text-base font-semibold text-zinc-200">
                      Audit Reason (required)
                    </label>
                    <input
                      id="studio-ops-reason"
                      type="text"
                      maxLength={500}
                      value={epReason}
                      onChange={e => setEpReason(e.target.value)}
                      placeholder="e.g. Register OpenRouter ZDR draft endpoint"
                      className={fieldClass}
                    />
                  </div>

                  {(epApprovalStatus === 'approved' || isEditingExistingEndpoint) && (
                    <label className="flex items-center gap-2.5 h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-[15px] font-bold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={epStepUp}
                        onChange={e => setEpStepUp(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      <span>MFA (aal2)</span>
                    </label>
                  )}
                </div>

                <div className="border-t border-white/[0.08] pt-4">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedEndpoint(prev => !prev)}
                    aria-expanded={showAdvancedEndpoint}
                    className="inline-flex items-center gap-2 text-[15px] font-bold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-[18px] h-[18px] transition-transform ${showAdvancedEndpoint ? 'rotate-180' : ''}`}
                    />
                    <span>Advanced limits, region &amp; privacy settings</span>
                  </button>

                  {showAdvancedEndpoint && (
                    <div className="mt-4 space-y-4">
                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div>
                          <label htmlFor="endpoint-modality-select" className="block text-base font-semibold text-zinc-200">
                            Modality
                          </label>
                          <select
                            id="endpoint-modality-select"
                            value={epModality}
                            onChange={e => setEpModality(e.target.value as StudioModality)}
                            className={fieldClass}
                          >
                            {STUDIO_MODALITIES.map(m => (
                              <option key={m} value={m}>{m}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label htmlFor="endpoint-capability-select" className="block text-base font-semibold text-zinc-200">
                            Capability
                          </label>
                          <select
                            id="endpoint-capability-select"
                            value={epCapabilityClass}
                            onChange={e => setEpCapabilityClass(e.target.value as StudioCapabilityClass)}
                            className={fieldClass}
                          >
                            {STUDIO_CAPABILITY_CLASSES.map(c => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label htmlFor="endpoint-region-input" className="block text-base font-semibold text-zinc-200">
                            Region
                          </label>
                          <input
                            id="endpoint-region-input"
                            type="text"
                            required
                            value={epRegion}
                            onChange={e => setEpRegion(e.target.value)}
                            className={fieldClass}
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-retention-input" className="block text-base font-semibold text-zinc-200">
                            Retention Policy
                          </label>
                          <input
                            id="endpoint-retention-input"
                            type="text"
                            required
                            value={epRetentionPolicy}
                            onChange={e => setEpRetentionPolicy(e.target.value)}
                            className={fieldClass}
                          />
                        </div>
                      </div>

                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div>
                          <label htmlFor="endpoint-max-rpm" className="block text-base font-semibold text-zinc-200">
                            Max RPM
                          </label>
                          <input
                            id="endpoint-max-rpm"
                            type="text"
                            inputMode="numeric"
                            value={epMaxRpm}
                            onChange={e => setEpMaxRpm(e.target.value)}
                            placeholder="60"
                            className={`${fieldClass} font-mono`}
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-max-tpm" className="block text-base font-semibold text-zinc-200">
                            Max TPM
                          </label>
                          <input
                            id="endpoint-max-tpm"
                            type="text"
                            inputMode="numeric"
                            value={epMaxTpm}
                            onChange={e => setEpMaxTpm(e.target.value)}
                            placeholder="60000"
                            className={`${fieldClass} font-mono`}
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-max-concurrency" className="block text-base font-semibold text-zinc-200">
                            Max Concurrency
                          </label>
                          <input
                            id="endpoint-max-concurrency"
                            type="text"
                            inputMode="numeric"
                            value={epMaxConcurrency}
                            onChange={e => setEpMaxConcurrency(e.target.value)}
                            placeholder="4"
                            className={`${fieldClass} font-mono`}
                          />
                        </div>
                        <div>
                          <label htmlFor="endpoint-expires-at-input" className="block text-base font-semibold text-zinc-200">
                            Expiry (ISO UTC)
                          </label>
                          <input
                            id="endpoint-expires-at-input"
                            type="text"
                            required
                            value={epExpiresAt}
                            onChange={e => setEpExpiresAt(e.target.value)}
                            className={`${fieldClass} font-mono`}
                          />
                        </div>
                      </div>

                      <label className="flex items-center gap-3 rounded-xl border border-white/[0.14] bg-black px-4 py-3.5 text-base font-medium text-zinc-200 cursor-pointer">
                        <input
                          id="endpoint-private-data-approved"
                          type="checkbox"
                          checked={epPrivateDataApproved}
                          onChange={e => setEpPrivateDataApproved(e.target.checked)}
                          className="h-4 w-4 accent-white"
                        />
                        <span>Private student data approved (Zero Data Retention verified)</span>
                      </label>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.08] pt-5">
                  <div className="flex items-center gap-2.5 text-base">
                    {epEndpointId.trim() === '' && epModelRevision.trim() === '' ? (
                      <span className="text-zinc-400">Pick a preset or enter a pinned model slug.</span>
                    ) : endpointFormValidation.valid ? (
                      <>
                        <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                        <span className="font-semibold text-emerald-300">Valid model definition</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
                        <span className="font-semibold text-red-300">{endpointFormValidation.errors[0]}</span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setEndpointModalOpen(false)}
                      className="inline-flex items-center gap-2 rounded-full border border-white/[0.16] px-5 py-2.5 text-[15px] font-bold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Cancel</span>
                    </button>
                    <button
                      type="submit"
                      disabled={busyKey !== null || !endpointFormValidation.valid}
                      className="rounded-lg bg-white hover:bg-zinc-200 px-5 py-2.5 text-[14px] font-semibold text-black transition-colors duration-150 active:scale-[0.98] disabled:opacity-45 cursor-pointer"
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
            </div>
          </div>,
          document.body,
        )}

      {/* REUSABLE CONFIRMATION MODAL FOR STATUS / FREEZE / SETTLE ACTIONS */}
      {confirmModalSpec && (
        <AiStudioConfirmModal
          open={pendingAction !== null}
          title={confirmModalSpec.title}
          description={confirmModalSpec.description}
          confirmLabel={confirmModalSpec.confirmLabel}
          tone={confirmModalSpec.tone}
          requireStepUp={confirmModalSpec.requireStepUp}
          reasonPlaceholder={confirmModalSpec.placeholder}
          busy={busyKey !== null}
          errorText={modalError}
          onClose={() => {
            setPendingAction(null);
            setModalError(null);
          }}
          onConfirm={handleConfirmPendingAction}
        />
      )}
    </div>
  );
}
