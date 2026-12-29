'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Download,
  Lock,
  Plus,
  Power,
  RotateCcw,
  Search,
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
import { AiStudioConfirmModal } from './AiStudioConfirmModal';
import type { AdminLayoutVariant } from './AdminMetricStrip';
import {
  AI_PROFILE_IDS,
  buildStudioV83ProfileView,
  type AiProfileId,
} from './aiStudioV83Helpers';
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
  readonly safetySection?: 'switches' | 'logs';
  readonly variant?: AdminLayoutVariant;
  readonly actorRole: string;
  readonly environment: string;
  readonly fetchedAtUtc: string;
  readonly activeGeneration: number;
  readonly emergencyControls: readonly StudioEmergencyControlItem[];
  readonly revisions: readonly StudioRevisionItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly recentAudit: readonly AuditSummary[];
  readonly initialEditRevisionId?: string;
  readonly onClearEditTarget?: () => void;
  readonly onInspectRevision?: (revisionId: string) => void;
}

const DECIDER_GROUPS: readonly {
  readonly stepNumber: number;
  readonly title: string;
  readonly deciderIds: readonly string[];
}[] = [
  { stepNumber: 1, title: 'Understand Request', deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'] },
  { stepNumber: 2, title: 'Read & Search Courses', deciderIds: ['read_extract', 'retrieve', 'rerank_recover'] },
  { stepNumber: 3, title: 'Explain, Quiz, or Solve', deciderIds: ['skill', 'model', 'long_job'] },
  { stepNumber: 4, title: 'Independent Verification', deciderIds: ['verify', 'repair'] },
  { stepNumber: 5, title: 'Workspace Actions', deciderIds: ['tools'] },
];

const LIVE_DECIDER_IDS = new Set<string>([
  'difficulty_risk',
  'rerank_recover',
  'memory_extract_use',
  'tools',
]);

const PROFILE_ENVELOPE_PREVIEW: Readonly<
  Record<
    AiProfileId,
    {
      readonly label: string;
      readonly ceilingLabel: string;
      readonly estTurnCost: string;
      readonly summary: string;
    }
  >
> = {
  lean: {
    label: 'Lean',
    ceilingLabel: '0ms external (Local FTS only)',
    estTurnCost: '$0.00 / turn',
    summary: 'Hard-locked local retrieval only — zero external model calls or reserves.',
  },
  affordable: {
    label: 'Affordable',
    ceilingLabel: '15s hard ceiling · 2.5s settle reserve',
    estTurnCost: '~$0.0005 / turn',
    summary: 'Everyday qualified ZDR tutor with bounded output and lowest cost.',
  },
  premium: {
    label: 'Premium',
    ceilingLabel: '26s hard ceiling · 2.5s settle reserve',
    estTurnCost: '~$0.020 / turn',
    summary: 'Direct flagship reasoning endpoint on every eligible turn.',
  },
  adaptive: {
    label: 'Adaptive',
    ceilingLabel: '15s routine · 26s escalated STEM',
    estTurnCost: '~$0.0034 / turn (15% esc.)',
    summary: 'Routes routine turns to Affordable and hard STEM proofs to Escalation with F03 atomic downgrade.',
  },
  custom: {
    label: 'Custom',
    ceilingLabel: '15s routine · 26s escalated',
    estTurnCost: 'Policy-dependent',
    summary: 'Explicit custom routing and decider policy.',
  },
};

const DECIDER_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: { title: 'Intent Detection', summary: 'Routes between explanation, solving, or workspace actions.' },
  scope: { title: 'Course Matching', summary: 'Pins search to the exact subject, chapter, and files.' },
  difficulty_risk: { title: 'Difficulty Check', summary: 'Escalates hard STEM problems to stricter checks.' },
  skill: { title: 'Study Mode Picker', summary: 'Selects the matching prompt and output format.' },
  model: { title: 'Model Selector', summary: 'Picks the primary or backup model within budget.' },
  read_extract: { title: 'PDF Reader Mode', summary: 'Chooses fast text parsing vs visual diagram extraction.' },
  retrieve: { title: 'Passage Finder', summary: 'Pulls the highest-signal course passages and formulas.' },
  rerank_recover: { title: 'Evidence Recovery', summary: 'Runs a second search if initial citations look weak.' },
  verify: { title: 'Accuracy Verifier', summary: 'Checks calculations, units, and required proof obligations.' },
  repair: { title: 'Auto-Repair', summary: 'Fixes flagged mistakes in a bounded retry before answering.' },
  memory_extract_use: { title: 'Preference Filter', summary: 'Applies saved preferences while honoring privacy resets.' },
  tools: { title: 'Action Drafter', summary: 'Converts requests into explicit one-click confirmation drafts.' },
  long_job: { title: 'Background Runner', summary: 'Sends heavy multi-step problems to durable workers.' },
};

function humanControlTitle(controlKey: string): string {
  switch (controlKey) {
    case 'global_ai_disabled':
      return 'Global AI System';
    case 'external_inference_disabled':
      return 'External AI Models';
    case 'ingestion_disabled':
      return 'Document Indexing';
    default:
      return controlKey;
  }
}

function humanControlSummary(controlKey: string): string {
  switch (controlKey) {
    case 'global_ai_disabled':
      return 'Master power for all AI chat, solving, and smart features across GetStudy.';
    case 'external_inference_disabled':
      return 'Paid cloud model calls via OpenRouter (keeps local course search at $0 when Off).';
    case 'ingestion_disabled':
      return 'Automatic PDF reading, OCR extraction, and search indexing on uploaded files.';
    default:
      return 'System safety switch.';
  }
}

function humanAuditAction(action: string): string {
  switch (action) {
    case 'emergency.disable':
      return 'Paused AI Safety Switch';
    case 'emergency.enable':
      return 'Enabled AI Safety Switch';
    case 'config.draft.create':
      return 'Created Config Draft';
    case 'config.draft.update':
      return 'Updated Config Draft';
    case 'config.draft.validate':
      return 'Validated Config Draft';
    case 'config.publish':
      return 'Published Live Release';
    case 'config.rollback':
      return 'Rolled Back Release';
    case 'endpoint.upsert':
      return 'Registered or Updated Model';
    case 'endpoint.status':
      return 'Changed Model Status';
    case 'budget.set':
      return 'Updated Monthly Budget Caps';
    case 'reconciliation.settle':
      return 'Settled Timed-Out Call';
    case 'audit.export':
      return 'Exported Activity CSV';
    case 'usage.accounts.read':
      return 'Inspected Account Usage';
    case 'usage.accounts.export':
      return 'Exported Usage CSV';
    case 'account.quota.set':
      return 'Updated Account Quota';
    default:
      return action
        .replace(/[._-]+/g, ' ')
        .replace(/\b\w/g, ch => ch.toUpperCase());
  }
}

export function AiStudioControlsClient({
  view,
  safetySection,
  variant = 'editorial',
  actorRole,
  environment,
  fetchedAtUtc,
  emergencyControls,
  revisions,
  endpoints,
  recentAudit,
  initialEditRevisionId,
  onClearEditTarget,
  onInspectRevision,
}: AiStudioControlsClientProps) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [reason, setReason] = useState('');

  // Safety switch confirmation modal state & audit event modal
  const [pendingSwitch, setPendingSwitch] = useState<StudioEmergencyControlItem | null>(null);
  const [switchModalError, setSwitchModalError] = useState<string | null>(null);
  const [auditModalId, setAuditModalId] = useState<string | null>(null);

  useEffect(() => {
    if (!auditModalId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setAuditModalId(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [auditModalId]);

  // V8.3 Profile & Deciders state (moved cleanly from Overview)
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');

  // Draft Config Editor state
  const [editingRevisionId, setEditingRevisionId] = useState<string | null>(null);
  const [showAdvancedRetrieval, setShowAdvancedRetrieval] = useState(false);
  const [draftProfile, setDraftProfile] = useState<AiProfileId>('affordable');
  const [primaryEndpointId, setPrimaryEndpointId] = useState<string>('');
  const [backupEndpointId, setBackupEndpointId] = useState<string>('');
  const [escalationEndpointId, setEscalationEndpointId] = useState<string>('');
  const [escalationBackupEndpointId, setEscalationBackupEndpointId] = useState<string>('');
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
  const [auditQuery, setAuditQuery] = useState('');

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

  function loadRevisionIntoEditor(rev: StudioRevisionItem) {
    const cfg = normalizeStudioConfig(rev.configJson);
    const activeProf = cfg.v83Policy?.activeProfile;
    setEditingRevisionId(rev.revisionId);
    setDraftProfile(
      activeProf && AI_PROFILE_IDS.includes(activeProf as AiProfileId)
        ? (activeProf as AiProfileId)
        : 'affordable',
    );
    setPrimaryEndpointId(cfg.routing.routineTutorEndpointId ?? '');
    setBackupEndpointId(cfg.routing.routineTutorBackupEndpointId ?? '');
    setEscalationEndpointId(cfg.routing.escalationTutorEndpointId ?? '');
    setEscalationBackupEndpointId(cfg.routing.escalationTutorBackupEndpointId ?? '');
    setDenseFallbackEnabled(cfg.retrieval.denseFallbackEnabled);
    setRrfKInput(String(cfg.retrieval.rrfK));
    setMaxSpansInput(String(cfg.retrieval.maxEvidenceSpans));
    setPromptVersion(cfg.prompts.courseExplainerVersion);
    setEpochCacheEnabled(cfg.cachePolicy.retrievalEpochCacheEnabled);
    setShowAdvancedRetrieval(true);
    setStatusMessage({
      kind: 'ok',
      text: `Editing draft v${rev.versionNumber} (rev ${rev.draftRevision}). Adjust settings and save.`,
    });
  }

  useEffect(() => {
    if (!initialEditRevisionId) return;
    const target = revisions.find(
      rev =>
        rev.revisionId === initialEditRevisionId &&
        (rev.status === 'draft' || rev.status === 'validated'),
    );
    if (!target) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      loadRevisionIntoEditor(target);
      onClearEditTarget?.();
    });
    return () => {
      active = false;
    };
  }, [initialEditRevisionId, revisions, onClearEditTarget]);

  if (editingRevisionId && !editingRevision) {
    setEditingRevisionId(null);
  }

  const draftCandidate = useMemo(() => {
    const parsedRrfK = parseStrictPosInt(rrfKInput, 200);
    const parsedMaxSpans = parseStrictPosInt(maxSpansInput, 12);
    const primary = draftProfile === 'lean' ? null : primaryEndpointId.trim() || null;
    const backup = primary !== null && backupEndpointId.trim() ? backupEndpointId.trim() : null;
    const escPrimary =
      draftProfile === 'adaptive' || draftProfile === 'custom'
        ? escalationEndpointId.trim() || null
        : null;
    const escBackup =
      escPrimary !== null && escalationBackupEndpointId.trim() && escalationBackupEndpointId.trim() !== escPrimary
        ? escalationBackupEndpointId.trim()
        : null;

    const errors: string[] = [];
    if (parsedRrfK === null) errors.push('RRF K must be an integer between 1 and 200');
    if (parsedMaxSpans === null) errors.push('Max evidence spans must be an integer between 1 and 12');

    const sourceRevForPreserve =
      editingRevision ?? revisions.find((r) => r.status === 'published') ?? null;
    const preservedBase = sourceRevForPreserve
      ? normalizeStudioConfig(sourceRevForPreserve.configJson)
      : DEFAULT_LOCAL_DRAFT_CONFIG;
    const preservedEnabledBuiltins = preservedBase.skills.enabledBuiltins;
    const preservedV83 = preservedBase.v83Policy;

    const config: StudioConfigPayload = {
      schemaVersion: 'ai-studio-config-v1',
      routing: {
        routineTutorEndpointId: primary,
        routineTutorBackupEndpointId: backup,
        ...(escPrimary !== null ? { escalationTutorEndpointId: escPrimary } : {}),
        ...(escBackup !== null ? { escalationTutorBackupEndpointId: escBackup } : {}),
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
        enabledBuiltins: preservedEnabledBuiltins,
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
      v83Policy: {
        ...(preservedV83 ?? {}),
        activeProfile: draftProfile,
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
    draftProfile,
    primaryEndpointId,
    backupEndpointId,
    escalationEndpointId,
    escalationBackupEndpointId,
    denseFallbackEnabled,
    rrfKInput,
    maxSpansInput,
    promptVersion,
    epochCacheEnabled,
    editingRevision,
    revisions,
  ]);

  function applyOneClickProfilePreset(profileId: 'lean' | 'affordable' | 'premium' | 'adaptive') {
    setDraftProfile(profileId);
    setSelectedProfile(profileId);
    if (profileId === 'lean') {
      setPrimaryEndpointId('');
      setBackupEndpointId('');
      setEscalationEndpointId('');
      setEscalationBackupEndpointId('');
    }
  }

  function resetDraftEditor() {
    setEditingRevisionId(null);
    setDraftProfile('affordable');
    setPrimaryEndpointId('');
    setBackupEndpointId('');
    setEscalationEndpointId('');
    setEscalationBackupEndpointId('');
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

  async function callAdminJson(
    key: string,
    path: string,
    method: 'POST' | 'PATCH',
    body?: unknown,
    onModalError?: (msg: string) => void,
  ) {
    setBusyKey(key);
    setStatusMessage(null);
    setSwitchModalError(null);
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
        const msg = `Action rejected (${err}${detail})`;
        if (onModalError) onModalError(msg);
        else setStatusMessage({ kind: 'error', text: msg });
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
      setStatusMessage({ kind: 'ok', text: 'Saved. View refreshed.' });
      setReason('');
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
      if (ok) {
        setEditingRevisionId(null);
        onInspectRevision?.(editingRevision.revisionId);
      }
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

  const profileViews = useMemo(() => {
    const map = {} as Record<AiProfileId, ReturnType<typeof buildStudioV83ProfileView>>;
    for (const id of AI_PROFILE_IDS) {
      map[id] = buildStudioV83ProfileView({ profileId: id, nowIsoUtc: fetchedAtUtc });
    }
    return map;
  }, [fetchedAtUtc]);
  const activeProfileView = profileViews[selectedProfile];
  const deciderById = useMemo(
    () => new Map(activeProfileView.deciders.map(d => [d.deciderId, d] as const)),
    [activeProfileView.deciders],
  );

  const disabledSwitchesCount = emergencyControls.filter(c => c.disabled).length;
  const fieldClass =
    'mt-2 w-full h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-base text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none transition-colors';

  return (
    <div className="font-jakarta space-y-8">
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

      {/* ==================== PROFILES & ROUTING TAB ==================== */}
      {view === 'routing' && (
        <>
          {canEdit && (
            <section
              aria-labelledby="draft-editor-heading"
              className="rounded-2xl bg-[#050507] border border-white/[0.13] overflow-hidden"
            >
              <div className="px-6 py-5 bg-white/[0.015] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <h2
                    id="draft-editor-heading"
                    className="text-xl sm:text-[22px] font-bold tracking-[-0.02em] text-white"
                  >
                    {editingRevision
                      ? `Editing Draft v${editingRevision.versionNumber}`
                      : 'Live Tutor Routing & Drafts'}
                  </h2>
                  {editingRevision && (
                    <span className="rounded-full border border-white/[0.14] bg-black px-3 py-1 text-sm font-bold text-zinc-200">
                      Rev {editingRevision.draftRevision}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  {editingRevision && (
                    <button
                      type="button"
                      onClick={resetDraftEditor}
                      className="inline-flex items-center gap-2 rounded-full border border-white/[0.16] bg-black hover:bg-white/[0.08] px-4 py-2 text-[15px] font-bold text-white transition-colors cursor-pointer"
                    >
                      <X className="w-4 h-4" />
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
                    className="inline-flex items-center gap-2 rounded-full border border-white/[0.16] bg-black hover:bg-white/[0.08] px-5 py-2 text-[15px] font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>{busyKey === 'draft:create' ? 'Creating...' : 'Create Local-Only Draft'}</span>
                  </button>
                </div>
              </div>

              <form onSubmit={handleSubmitDraftEditor} className="p-6 space-y-6">
                {/* 1-Click Runtime Profile Presets with ExecutionEnvelope & Cost Preview */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-base font-semibold text-zinc-200">
                      1-Click Runtime Profile Preset
                    </span>
                    <span className="text-xs font-mono text-zinc-400">
                      {PROFILE_ENVELOPE_PREVIEW[draftProfile].ceilingLabel} ·{' '}
                      {PROFILE_ENVELOPE_PREVIEW[draftProfile].estTurnCost}
                    </span>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="Runtime profile presets">
                    {(['lean', 'affordable', 'premium', 'adaptive'] as const).map(presetId => {
                      const info = PROFILE_ENVELOPE_PREVIEW[presetId];
                      const active = draftProfile === presetId;
                      return (
                        <button
                          key={presetId}
                          type="button"
                          onClick={() => applyOneClickProfilePreset(presetId)}
                          aria-pressed={active}
                          className={`text-left rounded-xl border p-3.5 transition-colors cursor-pointer space-y-1 ${
                            active
                              ? 'border-white bg-white/[0.08] text-white'
                              : 'border-white/[0.12] bg-black text-zinc-300 hover:border-white/30'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-bold text-white">{info.label}</span>
                            <span className="text-xs font-mono text-zinc-300">{info.estTurnCost}</span>
                          </div>
                          <p className="text-xs text-zinc-400">{info.ceilingLabel}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {(draftProfile === 'adaptive' || draftProfile === 'custom') && (
                  <div className="grid gap-6 md:grid-cols-2 rounded-xl border border-white/[0.10] bg-black/60 p-4">
                    <div className="space-y-2">
                      <label htmlFor="draft-escalation-endpoint" className="block text-sm font-semibold text-zinc-200">
                        Escalation STEM Endpoint (Required for Adaptive)
                      </label>
                      <select
                        id="draft-escalation-endpoint"
                        value={escalationEndpointId}
                        onChange={e => setEscalationEndpointId(e.target.value)}
                        className="w-full h-11 rounded-xl border border-white/[0.14] bg-black px-3.5 text-sm font-medium text-white focus:border-white/40 focus:outline-none"
                      >
                        <option value="">Select approved escalation endpoint...</option>
                        {endpoints
                          .filter(ep => ep.modality === 'text' && ep.approvalStatus === 'approved')
                          .map(ep => (
                            <option key={ep.endpointId} value={ep.endpointId}>
                              {ep.endpointId} · {ep.modelRevision} ({ep.capabilityClass ?? 'routine_tutor'})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <label htmlFor="draft-escalation-backup-endpoint" className="block text-sm font-semibold text-zinc-200">
                        Escalation Backup Endpoint (Optional)
                      </label>
                      <select
                        id="draft-escalation-backup-endpoint"
                        value={escalationBackupEndpointId}
                        onChange={e => setEscalationBackupEndpointId(e.target.value)}
                        disabled={!escalationEndpointId}
                        className="w-full h-11 rounded-xl border border-white/[0.14] bg-black px-3.5 text-sm font-medium text-white focus:border-white/40 focus:outline-none disabled:opacity-50"
                      >
                        <option value="">None</option>
                        {endpoints
                          .filter(
                            ep =>
                              ep.modality === 'text' &&
                              ep.approvalStatus === 'approved' &&
                              ep.endpointId !== escalationEndpointId,
                          )
                          .map(ep => (
                            <option key={ep.endpointId} value={ep.endpointId}>
                              {ep.endpointId} · {ep.modelRevision}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>
                )}

                <div className="grid gap-6 md:grid-cols-2">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="draft-primary-endpoint" className="block text-base font-semibold text-zinc-200">
                        Primary Tutor Model
                      </label>
                      <span className="text-sm font-jakarta font-semibold text-zinc-400 tabular-nums">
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
                        className="flex-1 min-w-0 h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-base font-medium text-white focus:border-white/40 focus:outline-none transition-colors"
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

                    {selectedPrimaryEndpoint && primaryEligibility && (
                      <div
                        className={`rounded-xl border px-4 py-3 text-sm space-y-1 bg-black ${
                          primaryEligibility.eligible
                            ? 'border-emerald-500/30 text-emerald-200'
                            : 'border-rose-500/35 text-rose-200'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                          <span>
                            {selectedPrimaryEndpoint.provider} · {selectedPrimaryEndpoint.region}
                          </span>
                          <span className="tabular-nums font-bold">
                            {formatNanoUsdPerMillion(selectedPrimaryEndpoint.inputNanoUsdPerToken)} /{' '}
                            {formatNanoUsdPerMillion(selectedPrimaryEndpoint.outputNanoUsdPerToken)}
                          </span>
                        </div>
                        <p className="font-medium">
                          {primaryEligibility.eligible
                            ? 'Eligible for server validation.'
                            : `Will fail validation: ${primaryEligibility.reasons.join('; ')}`}
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="draft-backup-endpoint" className="block text-base font-semibold text-zinc-200">
                        Backup Fallback Model
                      </label>
                      {primaryEndpointId && (
                        <span className="text-sm font-jakarta font-semibold text-zinc-400 tabular-nums">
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
                        className="flex-1 min-w-0 h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-base font-medium text-white focus:border-white/40 focus:outline-none disabled:opacity-45 transition-colors"
                      >
                        <option value="">None (No Fallback)</option>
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

                    {selectedBackupEndpoint && backupEligibility && (
                      <div
                        className={`rounded-xl border px-4 py-3 text-sm space-y-1 bg-black ${
                          backupEligibility.eligible
                            ? 'border-emerald-500/30 text-emerald-200'
                            : 'border-red-500/35 text-red-200'
                        }`}
                      >
                        <p className="font-medium">
                          {backupEligibility.eligible
                            ? 'Parity verified (region, retention & capability match primary).'
                            : `Will fail validation: ${backupEligibility.reasons.join('; ')}`}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label htmlFor="studio-audit-reason" className="block text-base font-semibold text-zinc-200">
                    Change Reason (required)
                  </label>
                  <input
                    id="studio-audit-reason"
                    type="text"
                    maxLength={500}
                    value={reason}
                    onChange={e => setReason(e.target.value)}
                    placeholder="e.g. Assign primary model or create baseline local draft"
                    className={fieldClass}
                  />
                </div>

                <div className="border-t border-white/[0.08] pt-5">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedRetrieval(prev => !prev)}
                    aria-expanded={showAdvancedRetrieval}
                    className="inline-flex items-center gap-2 text-[15px] font-bold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                  >
                    <ChevronDown
                      className={`w-[18px] h-[18px] transition-transform ${showAdvancedRetrieval ? 'rotate-180' : ''}`}
                    />
                    <span>Advanced retrieval, prompt &amp; cache settings</span>
                  </button>

                  {showAdvancedRetrieval && (
                    <div className="mt-5 space-y-4">
                      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div>
                          <label htmlFor="draft-rrf-k" className="block text-base font-semibold text-zinc-200">
                            RRF K (1–200)
                          </label>
                          <input
                            id="draft-rrf-k"
                            type="text"
                            inputMode="numeric"
                            value={rrfKInput}
                            onChange={e => setRrfKInput(e.target.value)}
                            className={`${fieldClass} font-mono`}
                          />
                        </div>

                        <div>
                          <label htmlFor="draft-max-spans" className="block text-base font-semibold text-zinc-200">
                            Max Evidence Spans (1–12)
                          </label>
                          <input
                            id="draft-max-spans"
                            type="text"
                            inputMode="numeric"
                            value={maxSpansInput}
                            onChange={e => setMaxSpansInput(e.target.value)}
                            className={`${fieldClass} font-mono`}
                          />
                        </div>

                        <div>
                          <label htmlFor="draft-prompt-version" className="block text-base font-semibold text-zinc-200">
                            Prompt Version
                          </label>
                          <input
                            id="draft-prompt-version"
                            type="text"
                            maxLength={32}
                            value={promptVersion}
                            onChange={e => setPromptVersion(e.target.value)}
                            className={`${fieldClass} font-mono`}
                          />
                        </div>

                        <label className="flex items-center justify-between gap-3 h-12 rounded-xl border border-white/[0.14] bg-black px-4 self-end cursor-pointer">
                          <span className="text-base font-semibold text-zinc-200">Dense Fallback</span>
                          <input
                            id="draft-dense-fallback"
                            type="checkbox"
                            checked={denseFallbackEnabled}
                            onChange={e => setDenseFallbackEnabled(e.target.checked)}
                            className="h-4 w-4 accent-white"
                          />
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-400">
                        <label className="inline-flex items-center gap-2.5 rounded-lg border border-white/[0.10] bg-black px-3.5 py-2 text-zinc-200 cursor-pointer">
                          <input
                            id="draft-epoch-cache"
                            type="checkbox"
                            checked={epochCacheEnabled}
                            onChange={e => setEpochCacheEnabled(e.target.checked)}
                            className="h-4 w-4 accent-white"
                          />
                          <span>Epoch Cache</span>
                        </label>
                        <span className="inline-flex items-center gap-2 rounded-lg border border-white/[0.10] bg-black px-3.5 py-2">
                          <Lock className="w-4 h-4" /> Embedding: e5-small-v1
                        </span>
                        <span className="inline-flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-red-300 font-bold">
                          <Lock className="w-4 h-4" /> Private Response Cache: Locked OFF
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.08] pt-5">
                  <div className="flex items-center gap-2.5 text-base">
                    {draftCandidate.valid ? (
                      <>
                        <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                        <span className="font-semibold text-emerald-300">Ready to save</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
                        <span className="font-semibold text-red-300">{draftCandidate.errors[0]}</span>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={resetDraftEditor}
                      className="inline-flex items-center gap-2 rounded-full border border-white/[0.16] px-5 py-2.5 text-[15px] font-bold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Reset</span>
                    </button>
                    <button
                      type="submit"
                      disabled={busyKey !== null || !draftCandidate.valid}
                      className="rounded-lg bg-white hover:bg-zinc-200 px-5 py-2.5 text-[14px] font-semibold text-black transition-colors duration-150 active:scale-[0.98] disabled:opacity-45 cursor-pointer"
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

          {/* V8.3 PROFILES & 13 INTELLIGENT DECIDERS (Moved cleanly from Overview!) */}
          <section
            aria-labelledby="deciders-heading"
            className="rounded-2xl bg-[#050507] border border-white/[0.13] overflow-hidden"
          >
            <div className="px-6 py-5 bg-white/[0.015] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-3">
                  <h2 id="deciders-heading" className="text-xl sm:text-[22px] font-bold tracking-[-0.02em] text-white">
                    V8.3 Profiles &amp; Deciders (13)
                  </h2>
                  <span className="rounded-full border border-white/[0.12] bg-black px-3 py-0.5 text-sm font-semibold text-zinc-400">
                    Read-only policy blueprint
                  </span>
                </div>
                <p className="text-[15px] text-zinc-400">{activeProfileView.description}</p>
              </div>

              <select
                aria-label="Inspect V8.3 profile rules"
                value={selectedProfile}
                onChange={e => setSelectedProfile(e.target.value as AiProfileId)}
                className="h-11 rounded-xl border border-white/[0.16] bg-black px-4 text-base font-bold text-white focus:border-white/40 cursor-pointer"
              >
                {AI_PROFILE_IDS.map(id => (
                  <option key={id} value={id}>
                    {profileViews[id].label}
                  </option>
                ))}
              </select>
            </div>

            <div className="divide-y divide-white/[0.09]" data-testid="v83-deciders-grid">
              {DECIDER_GROUPS.map(group => (
                <div key={group.stepNumber} className="px-6 py-5 space-y-3">
                  <div className="flex items-center gap-3">
                    <span className="text-sm font-bold text-zinc-500 tabular-nums">0{group.stepNumber}</span>
                    <span className="text-base font-bold text-zinc-300">{group.title}</span>
                  </div>
                  <div className="divide-y divide-white/[0.07]">
                    {group.deciderIds.map(id => {
                      const d = deciderById.get(id as typeof activeProfileView.deciders[number]['deciderId']);
                      if (!d) return null;
                      const meta = DECIDER_META[d.deciderId] ?? { title: d.deciderId, summary: '' };
                      const isLiveDecider = LIVE_DECIDER_IDS.has(d.deciderId);
                      return (
                        <div
                          key={d.deciderId}
                          data-testid="v83-decider-row"
                          className="py-3.5 flex flex-wrap items-center justify-between gap-4"
                        >
                          <div className="space-y-0.5 max-w-2xl">
                            <div className="flex flex-wrap items-center gap-2.5">
                              <span className="text-lg font-bold text-white tracking-[-0.015em]">{meta.title}</span>
                              <span
                                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                                  isLiveDecider
                                    ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                                    : 'border-white/[0.14] bg-black text-zinc-400'
                                }`}
                              >
                                {isLiveDecider ? 'Live' : 'V8.3 Durable STEM (Planned)'}
                              </span>
                            </div>
                            <p className="text-[15px] text-zinc-400">{meta.summary}</p>
                          </div>
                          <div className="flex items-center gap-5 shrink-0 tabular-nums text-[15px]">
                            <span className="text-zinc-400">
                              Confidence <strong className="text-white">{Math.round(d.threshold * 100)}%</strong>
                            </span>
                            <span className="text-zinc-400">
                              Retries <strong className="text-white">{d.maxEscalations}</strong>
                            </span>
                            <span className={`font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                              {d.enabled ? 'Active' : 'Off'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      {/* ==================== SAFETY SWITCHES & ACTIVITY LOG ==================== */}
      {view === 'safety' && (() => {
        const showSwitches = !safetySection || safetySection === 'switches';
        const showLogs = !safetySection || safetySection === 'logs';

        const filteredAudit = recentAudit.filter(ev => {
          const q = auditQuery.trim().toLowerCase();
          if (!q) return true;
          return (
            humanAuditAction(ev.action).toLowerCase().includes(q) ||
            ev.action.toLowerCase().includes(q) ||
            ev.reason.toLowerCase().includes(q) ||
            ev.actorRole.toLowerCase().includes(q) ||
            ev.targetId.toLowerCase().includes(q)
          );
        });

        const modalAudit = auditModalId
          ? (recentAudit.find(ev => ev.eventId === auditModalId) ?? null)
          : null;

        return (
          <div className="space-y-9">
            {/* MASTER SAFETY SWITCHES */}
            {showSwitches && (
              <section aria-labelledby="controls-heading" className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-4">
                  <h2
                    id="controls-heading"
                    className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight"
                  >
                    Master Kill Switches
                  </h2>
                  <span
                    className={`text-[16.5px] font-extrabold ${
                      disabledSwitchesCount > 0 ? 'text-red-400' : 'text-emerald-400'
                    }`}
                  >
                    {disabledSwitchesCount > 0 ? `${disabledSwitchesCount} Paused` : 'All Systems On'}
                  </span>
                </div>

                <div className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden divide-y divide-white/[0.08]">
                  {emergencyControls.map(ctrl => {
                    const nextDisabled = !ctrl.disabled;
                    const allowed = nextDisabled ? canDisable : canPublish;
                    return (
                      <div
                        key={ctrl.controlKey}
                        className={`px-7 py-6 flex flex-wrap items-center justify-between gap-5 transition-colors ${
                          ctrl.disabled ? 'bg-[#0C0607]' : 'hover:bg-white/[0.02]'
                        }`}
                      >
                        <div className="space-y-1 min-w-0 max-w-2xl">
                          <div className="flex flex-wrap items-baseline gap-3">
                            <span className="text-[20px] font-extrabold text-white">
                              {humanControlTitle(ctrl.controlKey)}
                            </span>
                            <span
                              className={`text-[16px] font-extrabold ${
                                ctrl.disabled ? 'text-red-400' : 'text-emerald-400'
                              }`}
                            >
                              {ctrl.disabled ? 'Off' : 'On'}
                            </span>
                          </div>
                          <div className="text-[15.5px] font-medium text-zinc-200">
                            {humanControlSummary(ctrl.controlKey)}
                          </div>
                          {ctrl.reason && (
                            <div className="text-[14.5px] font-semibold text-zinc-400">
                              Last reason: {ctrl.reason}
                            </div>
                          )}
                        </div>

                        {(canDisable || canPublish) &&
                          (allowed ? (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => {
                                setSwitchModalError(null);
                                setPendingSwitch(ctrl);
                              }}
                              className={
                                nextDisabled
                                  ? 'h-11 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-200 transition-colors disabled:opacity-50 cursor-pointer shrink-0'
                                  : 'h-11 rounded-xl border border-emerald-400/45 bg-emerald-500/15 hover:bg-emerald-500/25 px-5 text-[15.5px] font-extrabold text-emerald-200 transition-colors disabled:opacity-50 cursor-pointer shrink-0'
                              }
                            >
                              {nextDisabled ? 'Turn Off' : 'Turn On'}
                            </button>
                          ) : (
                            <span className="text-[15px] font-bold text-zinc-400">Read-only</span>
                          ))}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* ACTIVITY LOG TABLE */}
            {showLogs && (
              <section aria-labelledby="audit-heading" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <h2
                      id="audit-heading"
                      className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight"
                    >
                      Activity Log
                    </h2>
                    <span className="text-[18px] font-bold font-num text-zinc-300">
                      {filteredAudit.length}
                    </span>
                  </div>

                  {canExport && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void handleExportAuditCsv()}
                      className="inline-flex items-center gap-2 h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      <Download className="w-4 h-4" />
                      <span>{busyKey === 'audit:export' ? 'Exporting...' : 'Export CSV'}</span>
                    </button>
                  )}
                </div>

                <div className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden">
                  <div className="border-b border-white/[0.08] bg-[#040406] flex items-center px-6 py-4 gap-3.5">
                    <Search className="w-5 h-5 text-white shrink-0 pointer-events-none" />
                    <input
                      type="text"
                      value={auditQuery}
                      onChange={e => setAuditQuery(e.target.value)}
                      placeholder="Search events, reasons, or roles..."
                      aria-label="Filter activity log"
                      className="flex-1 bg-transparent text-[17.5px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none min-w-0"
                    />
                    {auditQuery && (
                      <button
                        type="button"
                        onClick={() => setAuditQuery('')}
                        aria-label="Clear log search"
                        className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  {filteredAudit.length === 0 ? (
                    <p className="px-6 py-12 text-center text-[16.5px] font-semibold text-zinc-300">
                      {recentAudit.length === 0
                        ? 'No administrative actions recorded yet.'
                        : 'No events match your search.'}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                            <th className="py-4 px-6">Event</th>
                            <th className="py-4 px-4">Reason</th>
                            <th className="py-4 px-4">Role</th>
                            <th className="py-4 px-4 text-right whitespace-nowrap">Time (UTC)</th>
                            <th className="py-4 px-6 text-right">Details</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.08]">
                          {filteredAudit.map(ev => (
                            <tr
                              key={ev.eventId}
                              onClick={() => setAuditModalId(ev.eventId)}
                              className="group hover:bg-white/[0.03] transition-colors cursor-pointer"
                            >
                              <td className="py-5 px-6 text-[17px] font-extrabold text-white whitespace-nowrap">
                                {humanAuditAction(ev.action)}
                              </td>
                              <td className="py-5 px-4 text-[15.5px] font-medium text-zinc-200 max-w-md truncate">
                                {ev.reason}
                              </td>
                              <td className="py-5 px-4 whitespace-nowrap text-[15px] font-bold text-zinc-200 capitalize">
                                {ev.actorRole}
                              </td>
                              <td className="py-5 px-4 text-right font-num text-[15px] font-bold text-zinc-300 whitespace-nowrap">
                                {ev.createdAt.replace('T', ' ').slice(0, 19)}
                              </td>
                              <td className="py-5 px-6 text-right whitespace-nowrap">
                                <span className="inline-flex items-center gap-1 text-[15px] font-bold text-zinc-200 group-hover:text-white">
                                  <span>Inspect</span>
                                  <ArrowUpRight className="w-4 h-4" />
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* Portaled Audit Event Details Modal */}
            {modalAudit &&
              typeof document !== 'undefined' &&
              createPortal(
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label={`Audit event ${humanAuditAction(modalAudit.action)}`}
                  onClick={() => setAuditModalId(null)}
                  className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
                >
                  <div
                    onClick={e => e.stopPropagation()}
                    className="w-full max-w-[580px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
                  >
                    <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                      <div className="min-w-0 space-y-1">
                        <h3 className="text-[22px] font-extrabold text-white leading-none">
                          {humanAuditAction(modalAudit.action)}
                        </h3>
                        <div className="font-num text-[15px] font-bold text-zinc-300">
                          {modalAudit.createdAt.replace('T', ' ').slice(0, 19)} UTC
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setAuditModalId(null)}
                        aria-label="Close event details"
                        className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>

                    <div className="p-7 space-y-5">
                      <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                        <div className="px-5 py-4 space-y-1">
                          <div className="text-[14px] font-bold text-zinc-300">Reason</div>
                          <div className="text-[16.5px] font-semibold text-white leading-relaxed">
                            {modalAudit.reason}
                          </div>
                        </div>
                        <div className="grid grid-cols-2 divide-x divide-white/[0.08]">
                          <div className="px-5 py-4 space-y-1">
                            <div className="text-[14px] font-bold text-zinc-300">Actor Role</div>
                            <div className="text-[17px] font-extrabold text-white capitalize">
                              {modalAudit.actorRole}
                            </div>
                          </div>
                          <div className="px-5 py-4 space-y-1">
                            <div className="text-[14px] font-bold text-zinc-300">Event Key</div>
                            <div className="text-[16px] font-bold font-num text-zinc-200">
                              {modalAudit.action}
                            </div>
                          </div>
                        </div>
                        <div className="px-5 py-4 space-y-1">
                          <div className="text-[14px] font-bold text-zinc-300">Target</div>
                          <div className="text-[16px] font-bold font-num text-zinc-200 break-all">
                            {modalAudit.targetType}:{modalAudit.targetId}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex justify-end">
                      <button
                        type="button"
                        onClick={() => setAuditModalId(null)}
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
      })()}

      {/* SAFETY SWITCH CONFIRMATION MODAL (Instant Turn Off without MFA; Owner MFA on Turn On) */}
      {pendingSwitch && (
        <AiStudioConfirmModal
          open={true}
          title={`${pendingSwitch.disabled ? 'Turn On' : 'Turn Off'} ${humanControlTitle(pendingSwitch.controlKey)}`}
          description={
            pendingSwitch.disabled
              ? 'Re-enables this system immediately if approved models and budgets are configured.'
              : 'Immediately pauses new requests for this system. Manual workspace features stay unaffected.'
          }
          confirmLabel={pendingSwitch.disabled ? 'Turn On' : 'Turn Off Now'}
          tone={pendingSwitch.disabled ? 'emerald' : 'danger'}
          requireStepUp={pendingSwitch.disabled}
          reasonPlaceholder={
            pendingSwitch.disabled ? 'e.g. Authorized pilot launch' : 'e.g. Incident pause or cost stop'
          }
          busy={busyKey !== null}
          errorText={switchModalError}
          onClose={() => {
            setPendingSwitch(null);
            setSwitchModalError(null);
          }}
          onConfirm={async ({ reason: r, stepUpConfirmed: mfa }) => {
            const nextDisabled = !pendingSwitch.disabled;
            const ok = await callAdminJson(
              `control:${pendingSwitch.controlKey}`,
              '/api/admin/ai/controls',
              'POST',
              {
                controlKey: pendingSwitch.controlKey,
                disabled: nextDisabled,
                stepUpConfirmed: nextDisabled ? false : mfa,
                reason: r,
              },
              setSwitchModalError,
            );
            if (ok) setPendingSwitch(null);
          }}
        />
      )}
    </div>
  );
}
