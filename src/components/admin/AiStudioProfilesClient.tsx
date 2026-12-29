'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Cpu,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { canRolePerform, validateStudioConfig, type StudioConfigPayload } from '@/lib/ai/studio';
import { DEFAULT_DECIDER_POLICIES, type DeciderPolicy } from '@/lib/ai/policy-compiler';
import { AiStudioConfirmModal } from './AiStudioConfirmModal';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import { AdminSlideDrawer } from './AdminSlideDrawer';
import { AdminDropdown } from './AdminDropdown';
import {
  AI_PROFILE_IDS,
  OPERATION_BLUEPRINTS,
  PROFILE_DEFINITIONS,
  STUDIO_AVAILABLE_SKILLS,
  STUDIO_MODEL_POOL,
  STUDIO_STAGES,
  computeProfileLatencyAndCost,
  formatLatencyMs,
  type AiProfileId,
  type OperationBlueprint,
} from './aiStudioV83Helpers';
import {
  DEFAULT_LOCAL_DRAFT_CONFIG,
  normalizeStudioConfig,
  parseStrictPosInt,
  type StudioEndpointItem,
  type StudioRevisionItem,
} from './aiStudioTypes';

interface AiStudioProfilesClientProps {
  readonly variant?: AdminLayoutVariant;
  readonly actorRole: string;
  readonly environment: string;
  readonly fetchedAtUtc: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly revisions: readonly StudioRevisionItem[];
  readonly externalBlocked: boolean;
  readonly initialEditRevisionId?: string;
  readonly onClearEditTarget?: () => void;
  readonly onSavedDraft?: (revisionId?: string) => void;
}

interface OperationOverride {
  readonly prompt: string;
  readonly skills: readonly string[];
  readonly primaryModel: string;
  readonly fallbackModels: readonly string[];
  readonly reasoning: 'none' | 'low' | 'medium' | 'high';
  readonly maxOutputTokens: number;
}

const DECIDER_LABELS: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: { title: 'Intent Detection', summary: 'Decides study question vs workspace action.' },
  scope: { title: 'Course Matching', summary: 'Pins search to the exact subject & chapter.' },
  difficulty_risk: { title: 'Difficulty Check', summary: 'Flags hard STEM problems for stricter checks.' },
  skill: { title: 'Study Mode Picker', summary: 'Selects explanation, hint, quiz, or solve mode.' },
  model: { title: 'Model Selector', summary: 'Chooses primary or fallback model within budget.' },
  read_extract: { title: 'PDF Reader Mode', summary: 'Fast text parser vs visual diagram OCR.' },
  retrieve: { title: 'Passage Finder', summary: 'Finds highest-signal course passages.' },
  rerank_recover: { title: 'Evidence Recovery', summary: 'Runs a second search if citations look weak.' },
  verify: { title: 'Accuracy Verifier', summary: 'Audits math, units, and proof obligations.' },
  repair: { title: 'Auto-Repair', summary: 'Fixes flagged errors in a bounded retry.' },
  memory_extract_use: { title: 'Preference Filter', summary: 'Applies saved preferences honoring privacy resets.' },
  tools: { title: 'Action Drafter', summary: 'Builds one-click confirmation drafts.' },
  long_job: { title: 'Background Runner', summary: 'Routes heavy multi-step problems to workers.' },
};

function formatCompactUsd(microUsd: bigint): string {
  if (microUsd <= 0n) return '$0.00';
  const dollars = Number(microUsd) / 1_000_000;
  if (dollars >= 0.01) return `$${dollars.toFixed(2)}`;
  if (dollars >= 0.0001) return `$${dollars.toFixed(4)}`;
  return '<$0.0001';
}

function formatPer1kTurnsUsd(microUsd: bigint): string {
  if (microUsd <= 0n) return '$0.00 / 1k turns';
  const per1k = (Number(microUsd) / 1_000_000) * 1000;
  return `$${per1k.toFixed(2)} / 1k turns`;
}

function buildDefaultProfileActiveSet(profileId: AiProfileId): Set<string> {
  return new Set(PROFILE_DEFINITIONS[profileId].allowedFeatures);
}

function buildDefaultOverrides(): Record<string, OperationOverride> {
  const out: Record<string, OperationOverride> = {};
  for (const op of OPERATION_BLUEPRINTS) {
    out[op.operationId] = {
      prompt: op.defaultPrompt,
      skills: [op.defaultSkill],
      primaryModel: op.defaultModel,
      fallbackModels: [...op.defaultFallbacks],
      reasoning: op.defaultReasoning,
      maxOutputTokens: op.defaultMaxOutputTokens,
    };
  }
  return out;
}

export function AiStudioProfilesClient({
  variant = 'editorial',
  actorRole,
  environment,
  endpoints,
  revisions,
  externalBlocked,
  initialEditRevisionId,
  onClearEditTarget,
  onSavedDraft,
}: AiStudioProfilesClientProps) {
  const router = useRouter();
  const opsMode: number = 1;
  const canEdit = canRolePerform(actorRole, 'ai.config.edit');

  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [activeFeatures, setActiveFeatures] = useState<Set<string>>(() => buildDefaultProfileActiveSet('affordable'));
  const [overrides, setOverrides] = useState<Record<string, OperationOverride>>(() => buildDefaultOverrides());
  const [deciderPolicies, setDeciderPolicies] = useState<Record<string, DeciderPolicy>>(() => ({
    ...DEFAULT_DECIDER_POLICIES,
  }));
  const [customized, setCustomized] = useState(false);

  // Sage-style Table Filter & Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [stageFilter, setStageFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'on' | 'off'>('all');

  // Layer / Operation Editor Modal state (also drives inline inspector in Split mode)
  const [editingOpId, setEditingOpId] = useState<string | null>(null);
  const [selectedOpId, setSelectedOpId] = useState<string>(OPERATION_BLUEPRINTS[0]?.operationId ?? '');
  const [modalTab, setModalTab] = useState<'prompt' | 'model' | 'rules'>('prompt');
  const [newSkillInput, setNewSkillInput] = useState('');
  const [newFallbackChoice, setNewFallbackChoice] = useState('');

  // Save Draft Confirm Modal & Live V1 Tutor Routing drawer
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [engineRulesOpen, setEngineRulesOpen] = useState(false);
  const [memoryTokenBudget, setMemoryTokenBudget] = useState<64 | 128 | 256>(128);
  const [dagMaxParts, setDagMaxParts] = useState('24');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Live V1 Tutor Routing (collapsed under Advanced unless editing an existing revision from Releases)
  const [showLiveRouting, setShowLiveRouting] = useState(false);
  const [editingRevisionId, setEditingRevisionId] = useState<string | null>(null);
  const [primaryEndpointId, setPrimaryEndpointId] = useState('');
  const [backupEndpointId, setBackupEndpointId] = useState('');
  const [rrfKInput, setRrfKInput] = useState(String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.rrfK));
  const [maxSpansInput, setMaxSpansInput] = useState(String(DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.maxEvidenceSpans));
  const [routingReason, setRoutingReason] = useState('');

  const editingRevision = useMemo(
    () =>
      editingRevisionId
        ? revisions.find(
            r => r.revisionId === editingRevisionId && (r.status === 'draft' || r.status === 'validated'),
          ) ?? null
        : null,
    [editingRevisionId, revisions],
  );

  const selectedPrimaryEp = useMemo(
    () => (primaryEndpointId ? endpoints.find(e => e.endpointId === primaryEndpointId) ?? null : null),
    [endpoints, primaryEndpointId],
  );

  const consumedEditRevisionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initialEditRevisionId || consumedEditRevisionRef.current === initialEditRevisionId) return;
    const rev = revisions.find(
      r => r.revisionId === initialEditRevisionId && (r.status === 'draft' || r.status === 'validated'),
    );
    if (!rev) return;
    consumedEditRevisionRef.current = initialEditRevisionId;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const cfg = normalizeStudioConfig(rev.configJson);
      setEditingRevisionId(rev.revisionId);
      setPrimaryEndpointId(cfg.routing.routineTutorEndpointId ?? '');
      setBackupEndpointId(cfg.routing.routineTutorBackupEndpointId ?? '');
      setRrfKInput(String(cfg.retrieval.rrfK));
      setMaxSpansInput(String(cfg.retrieval.maxEvidenceSpans));
      setShowLiveRouting(true);
      setFeedback({ kind: 'ok', text: `Loaded draft v${rev.versionNumber} into Live Routing below.` });
      onClearEditTarget?.();
    });
    return () => {
      active = false;
    };
  }, [initialEditRevisionId, revisions, onClearEditTarget]);

  useEffect(() => {
    if (!editingOpId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setEditingOpId(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [editingOpId]);

  const modelOptions = useMemo(() => {
    const registered = endpoints.map(ep => ({
      id: ep.endpointId,
      label: `${ep.endpointId} (${ep.approvalStatus})`,
      family: ep.provider.toLowerCase(),
      isLiveRegistered: true,
    }));
    const pool = STUDIO_MODEL_POOL.map(m => ({
      id: m.id,
      label: m.label,
      family: m.family,
      isLiveRegistered: false,
    }));
    return [...registered, ...pool];
  }, [endpoints]);

  const modelLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of modelOptions) map.set(m.id, m.label);
    return map;
  }, [modelOptions]);

  function selectProfile(profileId: AiProfileId) {
    setSelectedProfile(profileId);
    setActiveFeatures(buildDefaultProfileActiveSet(profileId));
    setCustomized(false);
    setFeedback(null);
  }

  function toggleFeature(opId: string) {
    setActiveFeatures(prev => {
      const next = new Set(prev);
      if (next.has(opId)) {
        next.delete(opId);
        if (opId === 'verify.v2') {
          next.delete('study.solve');
          next.delete('study.verify');
        }
      } else {
        next.add(opId);
        const bp = OPERATION_BLUEPRINTS.find(o => o.operationId === opId);
        if (bp?.requiresV2) {
          next.add('verify.v2');
        }
      }
      return next;
    });
    setCustomized(true);
  }

  function toggleWholeStage(stageId: string, turnOn: boolean) {
    const stageOps = OPERATION_BLUEPRINTS.filter(op => op.stageId === stageId);
    setActiveFeatures(prev => {
      const next = new Set(prev);
      for (const op of stageOps) {
        if (turnOn) {
          next.add(op.operationId);
          if (op.requiresV2) next.add('verify.v2');
        } else {
          next.delete(op.operationId);
          if (op.operationId === 'verify.v2') {
            next.delete('study.solve');
            next.delete('study.verify');
          }
        }
      }
      return next;
    });
    setCustomized(true);
  }

  const profileSummaries = useMemo(() => {
    return AI_PROFILE_IDS.map(id => {
      const set = id === selectedProfile ? activeFeatures : buildDefaultProfileActiveSet(id);
      const metrics = computeProfileLatencyAndCost(set);
      return {
        id,
        label: PROFILE_DEFINITIONS[id].label.replace(' (Local-First)', ''),
        costDisplay: formatCompactUsd(metrics.totalMicroUsd),
        latencyDisplay: formatLatencyMs(metrics.totalLatencyMs),
      };
    });
  }, [selectedProfile, activeFeatures]);

  const liveMetrics = useMemo(() => computeProfileLatencyAndCost(activeFeatures), [activeFeatures]);
  const activeCount = useMemo(
    () => liveMetrics.perStage.reduce((sum, st) => sum + st.activeCount, 0),
    [liveMetrics],
  );
  const totalCount = OPERATION_BLUEPRINTS.length;

  const filteredOperations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return OPERATION_BLUEPRINTS.filter(op => {
      if (stageFilter !== 'all' && op.stageId !== stageFilter) return false;
      const isOn = activeFeatures.has(op.operationId);
      if (statusFilter === 'on' && !isOn) return false;
      if (statusFilter === 'off' && isOn) return false;
      if (!q) return true;
      const ov = overrides[op.operationId];
      const modelLabel = (modelLabelMap.get(ov?.primaryModel ?? op.defaultModel) ?? op.defaultModel).toLowerCase();
      return (
        op.title.toLowerCase().includes(q) ||
        op.summary.toLowerCase().includes(q) ||
        op.operationId.toLowerCase().includes(q) ||
        modelLabel.includes(q) ||
        (ov?.skills.some(s => s.toLowerCase().includes(q)) ?? false)
      );
    });
  }, [searchQuery, stageFilter, statusFilter, activeFeatures, overrides, modelLabelMap]);

  const editingOp: OperationBlueprint | null = editingOpId
    ? OPERATION_BLUEPRINTS.find(op => op.operationId === editingOpId) ?? null
    : null;
  const editingOverride = editingOp ? overrides[editingOp.operationId] : null;
  const editingStage = editingOp ? STUDIO_STAGES.find(s => s.id === editingOp.stageId) ?? null : null;

  function updateOverride(opId: string, patch: Partial<OperationOverride>) {
    setOverrides(prev => ({
      ...prev,
      [opId]: { ...prev[opId], ...patch },
    }));
    setCustomized(true);
  }

  async function saveProfileAsDraft(payload: { readonly reason: string; readonly forceLocalOnly?: boolean }) {
    setBusy(true);
    setSaveError(null);
    setFeedback(null);
    try {
      const rrfK = parseStrictPosInt(rrfKInput, 200) ?? 60;
      const maxSpans = parseStrictPosInt(maxSpansInput, 12) ?? 6;
      const primary = payload.forceLocalOnly ? null : primaryEndpointId.trim() || null;
      const backup =
        !payload.forceLocalOnly && primary !== null && backupEndpointId.trim() && backupEndpointId !== primary
          ? backupEndpointId.trim()
          : null;

      const sourceRev =
        editingRevision ?? revisions.find((r) => r.status === 'published') ?? null;
      const preservedBase = sourceRev
        ? normalizeStudioConfig(sourceRev.configJson)
        : DEFAULT_LOCAL_DRAFT_CONFIG;
      const preservedEnabledBuiltins = preservedBase.skills.enabledBuiltins;
      const effectivePrimary =
        payload.forceLocalOnly || selectedProfile === 'lean'
          ? null
          : primary ?? preservedBase.routing.routineTutorEndpointId;
      const effectiveBackup =
        effectivePrimary !== null
          ? (backup ??
            (preservedBase.routing.routineTutorBackupEndpointId &&
            preservedBase.routing.routineTutorBackupEndpointId !== effectivePrimary
              ? preservedBase.routing.routineTutorBackupEndpointId
              : null))
          : null;
      const preservedEscPrimary =
        selectedProfile === 'adaptive' || selectedProfile === 'custom'
          ? (preservedBase.routing.escalationTutorEndpointId ?? null)
          : null;
      const preservedEscBackup =
        preservedEscPrimary !== null
          ? (preservedBase.routing.escalationTutorBackupEndpointId ?? null)
          : null;

      const config: StudioConfigPayload & { readonly v83Policy: unknown } = {
        schemaVersion: 'ai-studio-config-v1',
        routing: {
          routineTutorEndpointId: effectivePrimary,
          routineTutorBackupEndpointId: effectiveBackup,
          ...(preservedEscPrimary !== null
            ? { escalationTutorEndpointId: preservedEscPrimary }
            : {}),
          ...(preservedEscBackup !== null
            ? { escalationTutorBackupEndpointId: preservedEscBackup }
            : {}),
        },
        retrieval: {
          embeddingSpaceId: 'e5-small-v1',
          denseFallbackEnabled: preservedBase.retrieval.denseFallbackEnabled,
          rrfK,
          maxEvidenceSpans: maxSpans,
        },
        prompts: {
          courseExplainerVersion: preservedBase.prompts.courseExplainerVersion,
        },
        skills: {
          enabledBuiltins: preservedEnabledBuiltins,
        },
        cachePolicy: {
          privateResponseCacheEnabled: false,
          retrievalEpochCacheEnabled: preservedBase.cachePolicy.retrievalEpochCacheEnabled,
        },
        deferredCapabilities: {
          accountWritesEnabled: false,
          deepRouteEnabled: false,
          visualRouteEnabled: false,
          voiceEnabled: false,
          memoryEnabled: false,
        },
        v83Policy: {
          ...(preservedBase.v83Policy ?? {}),
          activeProfile: selectedProfile,
          deciders: deciderPolicies,
        },
      };

      const check = validateStudioConfig(config);
      if (!check.valid) {
        const msg = check.errors.join('; ');
        setSaveError(msg);
        setFeedback({ kind: 'error', text: msg });
        return;
      }

      const isUpdate = !payload.forceLocalOnly && Boolean(editingRevision);
      const url = isUpdate
        ? `/api/admin/ai/drafts/${encodeURIComponent(editingRevision!.revisionId)}`
        : '/api/admin/ai/drafts';
      const body = isUpdate
        ? { expectedDraftRevision: editingRevision!.draftRevision, config, reason: payload.reason }
        : { environment, config, reason: payload.reason };

      const res = await fetch(url, {
        method: isUpdate ? 'PATCH' : 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg = `Rejected (${typeof data.error === 'string' ? data.error : res.status})`;
        setSaveError(msg);
        setFeedback({ kind: 'error', text: msg });
        return;
      }
      setSaveModalOpen(false);
      setCustomized(false);
      setEditingRevisionId(null);
      setFeedback({
        kind: 'ok',
        text: isUpdate
          ? `Updated draft v${editingRevision!.versionNumber}. Validate and publish under Models → Releases.`
          : 'Saved new configuration draft. Validate and publish under Models → Releases.',
      });
      router.refresh();
      onSavedDraft?.(typeof data.revisionId === 'string' ? data.revisionId : editingRevision?.revisionId);
    } catch {
      setSaveError('Network error saving profile draft.');
    } finally {
      setBusy(false);
    }
  }

  const selectedStageObj = stageFilter !== 'all' ? STUDIO_STAGES.find(s => s.id === stageFilter) ?? null : null;
  const v2Enabled = activeFeatures.has('verify.v2');

  const selectedOp = useMemo(
    () => OPERATION_BLUEPRINTS.find(op => op.operationId === selectedOpId) ?? OPERATION_BLUEPRINTS[0],
    [selectedOpId],
  );
  const selectedOpOverride = selectedOp ? overrides[selectedOp.operationId] : null;

  const profileKpis: readonly AdminMetricItem[] = [
    {
      label: 'Cost / Question',
      value: formatCompactUsd(liveMetrics.totalMicroUsd),
      note: formatPer1kTurnsUsd(liveMetrics.totalMicroUsd),
    },
    {
      label: 'Turn Speed',
      value: formatLatencyMs(liveMetrics.totalLatencyMs),
      note: 'All 5 stages combined',
    },
    {
      label: 'Active Layers',
      value: `${activeCount} / ${totalCount}`,
      note: customized ? 'Customized draft' : `${PROFILE_DEFINITIONS[selectedProfile].label.split(' ')[0]} preset`,
    },
    {
      label: 'STEM Verification',
      value: externalBlocked ? 'Off' : v2Enabled ? 'On' : 'Off',
      note: externalBlocked ? 'AI system paused' : v2Enabled ? 'V2 math checks active' : 'STEM solvers paused',
      tone: externalBlocked || !v2Enabled ? 'red' : 'green',
    },
  ];

  return (
    <div className="font-jakarta space-y-5" data-testid="ai-studio-profiles-page">
      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border px-5 py-3.5 text-[15px] font-semibold flex items-center gap-2.5 ${
            feedback.kind === 'ok'
              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-200'
              : 'border-rose-500/35 bg-rose-500/12 text-rose-200'
          }`}
        >
          {feedback.kind === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* 1. COMPACT PROFILE DROPDOWN + ENGINE RULES + SAVE CTA */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="ai-profile-dropdown" className="text-[15px] font-bold text-zinc-200">
            Active Profile
          </label>
          <AdminDropdown
            id="ai-profile-dropdown"
            ariaLabel="Select AI Profile preset"
            value={selectedProfile}
            onChange={v => selectProfile(v as AiProfileId)}
            menuMinWidthClass="min-w-[330px]"
            options={profileSummaries.map(p => ({
              value: p.id,
              label: p.label,
              meta: `${p.latencyDisplay} · ${p.costDisplay}`,
            }))}
          />
          {customized && (
            <span className="rounded-full border border-white/[0.18] bg-white/[0.08] px-3 py-1 text-[13px] font-bold text-white">
              Edited
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setEngineRulesOpen(true)}
            className="inline-flex items-center gap-2 h-11 rounded-xl border border-white/[0.16] bg-[#07070A] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-100 hover:text-white cursor-pointer transition-colors"
          >
            <SlidersHorizontal className="w-4 h-4" />
            <span>Engine Rules (13)</span>
          </button>
          {customized && (
            <button
              type="button"
              onClick={() => {
                setActiveFeatures(buildDefaultProfileActiveSet(selectedProfile));
                setOverrides(buildDefaultOverrides());
                setDeciderPolicies({ ...DEFAULT_DECIDER_POLICIES });
                setCustomized(false);
              }}
              className="inline-flex items-center gap-1.5 h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-200 hover:text-white cursor-pointer transition-colors"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Reset</span>
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSaveError(null);
                setSaveModalOpen(true);
              }}
              className="inline-flex items-center gap-2 h-11 rounded-xl bg-white hover:bg-zinc-200 px-6 text-[15.5px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
            >
              <span>Save Draft</span>
            </button>
          )}
        </div>
      </section>

      {/* 2. 4-KPI LIVE IMPACT STRIP */}
      <AdminMetricStrip items={profileKpis} title="Profile Impact" />

      {/* 3. SEAMLESS SEARCH + STAGE DROPDOWN + STATUS FILTER */}
      <div className="rounded-2xl border border-white/[0.11] bg-[#040406] flex flex-wrap lg:flex-nowrap items-stretch">
        <div className="flex-1 min-w-[240px] flex items-center px-5 py-3.5 gap-3">
          <Search className="w-5 h-5 text-white shrink-0 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Search operations, models, or skills..."
            aria-label="Search AI operations"
            className="flex-1 bg-transparent text-[17px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none min-w-0"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="border-t lg:border-t-0 lg:border-l border-white/[0.08] px-5 py-3 flex flex-wrap items-center gap-3 shrink-0">
          <AdminDropdown
            ariaLabel="Filter by AI stage"
            value={stageFilter}
            onChange={setStageFilter}
            roundedClass="rounded-xl"
            menuMinWidthClass="min-w-[300px]"
            options={[
              {
                value: 'all',
                label: 'All Stages',
                meta: `${OPERATION_BLUEPRINTS.length} ops`,
              },
              ...STUDIO_STAGES.map(stage => {
                const stat = liveMetrics.perStage.find(s => s.stageId === stage.id);
                return {
                  value: stage.id,
                  label: `0${stage.stepNumber} ${stage.title}`,
                  meta: `${stat?.activeCount ?? 0}/${stat?.totalCount ?? 0}`,
                };
              }),
            ]}
          />

          {selectedStageObj && (
            <div className="inline-flex items-center gap-2">
              <button
                type="button"
                onClick={() => toggleWholeStage(selectedStageObj.id, true)}
                className="h-10 rounded-xl border border-emerald-400/45 bg-emerald-500/20 hover:bg-emerald-500/30 px-3.5 text-[14px] font-extrabold text-emerald-200 cursor-pointer"
              >
                Stage On
              </button>
              <button
                type="button"
                onClick={() => toggleWholeStage(selectedStageObj.id, false)}
                className="h-10 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-3.5 text-[14px] font-extrabold text-red-200 cursor-pointer"
              >
                Stage Off
              </button>
            </div>
          )}

          <div className="inline-flex items-center rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 text-[14.5px]">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'on', label: 'On' },
                { id: 'off', label: 'Off' },
              ] as const
            ).map(st => (
              <button
                key={st.id}
                type="button"
                onClick={() => setStatusFilter(st.id)}
                className={`px-3.5 py-1.5 rounded-lg font-extrabold transition-colors cursor-pointer ${
                  statusFilter === st.id ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                }`}
              >
                {st.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 4. OPERATIONS VIEW — 3 BESPOKE AI STUDIO PARADIGMS (Pipeline | Workbench | Catalog) */}
      {opsMode === 2 ? (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
          <div className="xl:col-span-7 divide-y divide-white/[0.10] border-y border-white/[0.12]">
            {filteredOperations.map(op => {
              const isOn = activeFeatures.has(op.operationId);
              const isSelected = selectedOp?.operationId === op.operationId;
              return (
                <div
                  key={op.operationId}
                  onClick={() => setSelectedOpId(op.operationId)}
                  className={`relative py-4 pl-5 pr-4 flex items-center justify-between gap-4 cursor-pointer transition-colors ${
                    isSelected ? 'bg-white/[0.08]' : 'hover:bg-white/[0.03]'
                  }`}
                >
                  {isSelected && <span className="absolute left-0 top-2 bottom-2 w-1 rounded-r-full bg-white" />}
                  <div className="min-w-0">
                    <div className="text-[16px] font-bold text-white truncate">{op.title}</div>
                    <div className="text-[14px] text-zinc-400 tabular-nums">
                      ~{formatLatencyMs(op.estLatencyMs)} · {formatCompactUsd(op.estMicroUsd)}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isOn}
                    aria-label={`Toggle ${op.title}`}
                    onClick={e => {
                      e.stopPropagation();
                      toggleFeature(op.operationId);
                    }}
                    className={`rounded-full px-4 py-1.5 text-[14px] font-bold shrink-0 cursor-pointer ${
                      isOn
                        ? 'bg-emerald-500 text-black'
                        : 'border border-rose-500/40 bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {isOn ? 'On' : 'Off'}
                  </button>
                </div>
              );
            })}
          </div>

          <aside className="xl:col-span-5 rounded-2xl border border-white/[0.12] bg-[#09090b] p-7 space-y-5 sticky top-6">
            {selectedOp && selectedOpOverride && (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-[20px] font-bold text-white">{selectedOp.title}</h3>
                    <p className="text-[14.5px] text-zinc-400 mt-1">{selectedOp.summary}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingOpId(selectedOp.operationId);
                      setModalTab('prompt');
                    }}
                    className="rounded-full border border-white/[0.16] hover:bg-white hover:text-black px-3.5 py-1.5 text-[13.5px] font-bold text-white shrink-0 cursor-pointer"
                  >
                    Full Editor
                  </button>
                </div>

                <div>
                  <label htmlFor="split-inline-prompt" className="block text-[14.5px] font-semibold text-zinc-200">
                    Pre-Prompt
                  </label>
                  <textarea
                    id="split-inline-prompt"
                    rows={4}
                    value={selectedOpOverride.prompt}
                    onChange={e => updateOverride(selectedOp.operationId, { prompt: e.target.value })}
                    className="mt-2 w-full rounded-xl border border-white/[0.15] bg-[#000000] p-3.5 text-[15px] text-white leading-relaxed focus:border-white/50 focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="split-inline-model" className="block text-[14.5px] font-semibold text-zinc-200">
                    Primary Model
                  </label>
                  <select
                    id="split-inline-model"
                    value={selectedOpOverride.primaryModel}
                    onChange={e =>
                      updateOverride(selectedOp.operationId, {
                        primaryModel: e.target.value,
                        fallbackModels: selectedOpOverride.fallbackModels.filter(f => f !== e.target.value),
                      })
                    }
                    className="mt-2 w-full h-12 rounded-xl border border-white/[0.15] bg-[#000000] px-4 text-[15px] text-white focus:border-white/50 focus:outline-none"
                  >
                    {modelOptions.map(m => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {selectedOpOverride.skills.map(sk => (
                    <span
                      key={sk}
                      className="rounded-full border border-white/[0.14] bg-[#000000] px-3.5 py-1 text-[13.5px] font-semibold text-zinc-200"
                    >
                      {sk}
                    </span>
                  ))}
                  {selectedOpOverride.fallbackModels.length > 0 && (
                    <span className="rounded-full border border-white/[0.14] px-3.5 py-1 text-[13.5px] font-semibold text-zinc-400">
                      +{selectedOpOverride.fallbackModels.length} fallback
                    </span>
                  )}
                </div>
              </>
            )}
          </aside>
        </div>
      ) : opsMode === 1 ? (
        /* 5-Stage Grouped Execution Pipeline */
        <section className="space-y-6">
          {STUDIO_STAGES.map((stage, idx) => {
            const stageOps = filteredOperations.filter(op => op.stageId === stage.id);
            if (stageOps.length === 0) return null;
            const activeInStage = stageOps.filter(op => activeFeatures.has(op.operationId)).length;
            const stageLatency = stageOps
              .filter(op => activeFeatures.has(op.operationId))
              .reduce((acc, op) => acc + op.estLatencyMs, 0);
            return (
              <div
                key={stage.id}
                className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
              >
                <div className="px-7 py-4 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-baseline gap-3.5">
                    <span className="font-num text-[16px] font-extrabold text-zinc-400 shrink-0">
                      0{idx + 1}
                    </span>
                    <div className="text-[20px] font-extrabold text-white">{stage.title}</div>
                  </div>
                  <div className="flex items-center gap-4 font-num">
                    <span className="text-[15.5px] font-extrabold text-emerald-400">
                      {activeInStage} / {stageOps.length} active
                    </span>
                    <span className="text-[16px] font-extrabold text-white">
                      {formatLatencyMs(stageLatency)}
                    </span>
                  </div>
                </div>

                <div className="divide-y divide-white/[0.08]">
                  {stageOps.map(op => {
                    const isOn = activeFeatures.has(op.operationId);
                    const ov = overrides[op.operationId];
                    const modelName = modelLabelMap.get(ov.primaryModel) ?? ov.primaryModel;
                    return (
                      <div
                        key={op.operationId}
                        className="px-7 py-5 flex flex-wrap lg:flex-nowrap items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-baseline gap-3">
                            <span className="text-[18.5px] font-extrabold text-white">{op.title}</span>
                            <span className="text-[14.5px] font-bold text-zinc-300">{modelName}</span>
                          </div>
                          <p className="text-[15px] font-medium text-zinc-300 leading-snug">{op.summary}</p>
                        </div>
                        <div className="flex items-center gap-3 shrink-0 font-num">
                          <span className="text-[15.5px] font-bold text-zinc-200 whitespace-nowrap mr-1">
                            {formatLatencyMs(op.estLatencyMs)} · {formatCompactUsd(op.estMicroUsd)}
                          </span>
                          <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                if (!isOn) toggleFeature(op.operationId);
                              }}
                              className={`px-3.5 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer transition-colors ${
                                isOn ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                              }`}
                            >
                              On
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (isOn) toggleFeature(op.operationId);
                              }}
                              className={`px-3.5 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer transition-colors ${
                                !isOn ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                              }`}
                            >
                              Off
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingOpId(op.operationId);
                              setModalTab('prompt');
                            }}
                            className="h-10 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-white/[0.34] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-white transition-colors cursor-pointer"
                          >
                            Edit
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </section>
      ) : (
        <section
          className="rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden"
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className={`border-b border-white/[0.10] text-[14.5px] font-semibold text-zinc-400 ${variant === 'topnav' ? 'bg-[#0a0a0d]' : ''}`}>
                  <th className="px-5 py-3.5 whitespace-nowrap">Feature</th>
                  <th className="px-4 py-3.5 whitespace-nowrap">Model &amp; Skills</th>
                  <th className="px-4 py-3.5 text-right whitespace-nowrap">Speed &amp; Cost</th>
                  <th className="px-5 py-3.5 text-right whitespace-nowrap">Status &amp; Edit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.08] text-[16px]">
                {filteredOperations.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-5 py-12 text-center text-zinc-400">
                      No features match your filter.
                    </td>
                  </tr>
                ) : (
                  filteredOperations.map(op => {
                    const isOn = activeFeatures.has(op.operationId);
                    const ov = overrides[op.operationId];
                    const modelName = modelLabelMap.get(ov.primaryModel) ?? ov.primaryModel;
                    return (
                      <tr
                        key={op.operationId}
                        className={`transition-colors ${isOn ? 'hover:bg-white/[0.03]' : 'opacity-65 hover:opacity-90'}`}
                      >
                        <td className="px-5 py-3.5">
                          <div className="font-bold text-white">{op.title}</div>
                          <p className="text-[14.5px] text-zinc-300 mt-0.5 leading-snug">{op.summary}</p>
                        </td>

                        <td className="px-4 py-3.5">
                          <div className="text-[15px] font-semibold text-zinc-100 whitespace-nowrap">
                            {modelName}
                          </div>
                          <div className="text-[13.5px] text-zinc-400 mt-0.5 whitespace-nowrap">
                            {ov.skills[0]}
                            {ov.fallbackModels.length > 0 ? ` · +${ov.fallbackModels.length} fallback` : ''}
                          </div>
                        </td>

                        <td className="px-4 py-3.5 text-right whitespace-nowrap tabular-nums">
                          <div className="font-bold text-white">~{formatLatencyMs(op.estLatencyMs)}</div>
                          <div className="text-[14px] text-zinc-400">
                            {formatCompactUsd(op.estMicroUsd)}
                          </div>
                        </td>

                        <td className="px-5 py-3.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={isOn}
                              aria-label={`Toggle ${op.title}`}
                              onClick={() => toggleFeature(op.operationId)}
                              className={`rounded-full px-4 py-1.5 text-[14px] font-bold transition-colors cursor-pointer ${
                                isOn
                                  ? 'bg-emerald-500 hover:bg-emerald-400 text-black'
                                  : 'border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300'
                              }`}
                            >
                              {isOn ? 'On' : 'Off'}
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setEditingOpId(op.operationId);
                                setModalTab('prompt');
                                setNewSkillInput('');
                                setNewFallbackChoice('');
                              }}
                              className="rounded-full border border-white/[0.16] hover:bg-white hover:text-black px-4 py-1.5 text-[14px] font-bold text-white transition-colors cursor-pointer"
                            >
                              Edit
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 4. QUIET ADVANCED DRAWER: LIVE PRODUCTION TUTOR ROUTING (Direct Draft Editor) */}
      {canEdit && (
        <section className="rounded-2xl border border-white/[0.08] bg-[#09090b] overflow-hidden">
          <button
            type="button"
            aria-expanded={showLiveRouting}
            onClick={() => setShowLiveRouting(prev => !prev)}
            className="w-full px-5 py-4 flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors cursor-pointer text-left"
          >
            <div>
              <div className="text-[15px] font-bold text-white">
                {editingRevision
                  ? `Advanced: Editing Live Draft v${editingRevision.versionNumber}`
                  : 'Advanced: Direct Live Tutor Routing & Retrieval'}
              </div>
              <p className="text-[15px] font-medium text-zinc-200 mt-1">
                Assign approved OpenRouter primary/backup endpoints or create a local-only config draft.
              </p>
            </div>
            <ChevronDown className={`w-4 h-4 text-zinc-400 transition-transform ${showLiveRouting ? 'rotate-180 text-white' : ''}`} />
          </button>

          {showLiveRouting && (
            <div className="px-5 pb-5 pt-3 border-t border-white/[0.07] space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <label htmlFor="draft-primary-endpoint" className="block text-xs font-semibold text-zinc-300">
                    Primary Tutor Model
                  </label>
                  <select
                    id="draft-primary-endpoint"
                    value={primaryEndpointId}
                    onChange={e => setPrimaryEndpointId(e.target.value)}
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white focus:border-white/50 focus:outline-none"
                  >
                    <option value="">None — Local Retrieval Only ($0)</option>
                    {endpoints.map(ep => (
                      <option key={ep.endpointId} value={ep.endpointId}>
                        {ep.endpointId} · {ep.modelRevision} ({ep.approvalStatus})
                      </option>
                    ))}
                  </select>
                  {selectedPrimaryEp && selectedPrimaryEp.approvalStatus !== 'approved' && (
                    <p className="mt-1.5 text-[14px] font-semibold text-rose-300">
                      Will fail validation: Status is {selectedPrimaryEp.approvalStatus}, not approved.
                    </p>
                  )}
                </div>
                <div>
                  <label htmlFor="draft-backup-endpoint" className="block text-xs font-semibold text-zinc-300">
                    Backup Fallback Model
                  </label>
                  <select
                    id="draft-backup-endpoint"
                    value={backupEndpointId}
                    disabled={!primaryEndpointId}
                    onChange={e => setBackupEndpointId(e.target.value)}
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white focus:border-white/50 focus:outline-none disabled:opacity-45"
                  >
                    <option value="">None (No Fallback)</option>
                    {endpoints
                      .filter(ep => ep.endpointId !== primaryEndpointId)
                      .map(ep => (
                        <option key={ep.endpointId} value={ep.endpointId}>
                          {ep.endpointId} · {ep.modelRevision} ({ep.approvalStatus})
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="draft-rrf-k" className="block text-xs font-semibold text-zinc-300">
                    RRF K (1–200)
                  </label>
                  <input
                    id="draft-rrf-k"
                    type="text"
                    inputMode="numeric"
                    value={rrfKInput}
                    onChange={e => setRrfKInput(e.target.value)}
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white"
                  />
                </div>
                <div>
                  <label htmlFor="draft-max-spans" className="block text-xs font-semibold text-zinc-300">
                    Max Evidence Spans (1–12)
                  </label>
                  <input
                    id="draft-max-spans"
                    type="text"
                    inputMode="numeric"
                    value={maxSpansInput}
                    onChange={e => setMaxSpansInput(e.target.value)}
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white"
                  />
                </div>
                <div>
                  <label htmlFor="studio-audit-reason" className="block text-xs font-semibold text-zinc-300">
                    Change Reason
                  </label>
                  <input
                    id="studio-audit-reason"
                    type="text"
                    value={routingReason}
                    onChange={e => setRoutingReason(e.target.value)}
                    placeholder="e.g. Local baseline draft"
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white placeholder:text-zinc-500"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const r = routingReason.trim();
                    if (!r) {
                      setFeedback({ kind: 'error', text: 'Enter a short Change Reason first.' });
                      return;
                    }
                    setPrimaryEndpointId('');
                    setBackupEndpointId('');
                    void saveProfileAsDraft({ reason: r, forceLocalOnly: true });
                  }}
                  className="rounded-lg border border-white/[0.14] bg-[#000000] hover:bg-white/[0.06] px-4 py-2 text-xs font-bold text-white cursor-pointer"
                >
                  Create Local-Only Draft
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const r = routingReason.trim();
                    if (!r) {
                      setFeedback({ kind: 'error', text: 'Enter a short Change Reason first.' });
                      return;
                    }
                    void saveProfileAsDraft({ reason: r });
                  }}
                  className="rounded-lg bg-white hover:bg-zinc-200 px-5 py-2.5 text-[14px] font-extrabold text-black cursor-pointer"
                >
                  {editingRevision ? `Update Draft v${editingRevision.versionNumber}` : 'Save Routing Draft'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ==================== PORTALED LAYER & PROMPT EDITOR MODAL ==================== */}
      {editingOp &&
        editingOverride &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ${editingOp.title}`}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setEditingOpId(null)}
              aria-hidden="true"
            />
            <div className="font-jakarta relative z-10 w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl border border-white/[0.18] bg-[#050507]">
              <div className="px-6 py-4 bg-[#0e0e11] border-b border-white/[0.08] flex items-start justify-between gap-4 sticky top-0 z-10">
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="text-lg font-bold text-white tracking-[-0.015em]">
                      {editingOp.title}
                    </h3>
                    <span className="rounded-md border border-white/[0.10] bg-[#000000] px-2 py-0.5 text-xs font-bold text-zinc-200 tabular-nums">
                      ~{formatLatencyMs(editingOp.estLatencyMs)}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-400 mt-0.5">{editingOp.summary}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingOpId(null)}
                  aria-label="Close editor"
                  className="w-9 h-9 rounded-lg border border-white/[0.10] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal 3 Clean Tabs */}
              <div className="px-6 border-b border-white/[0.08] flex items-center gap-6 bg-[#09090b]">
                {(
                  [
                    { id: 'prompt', label: 'Prompt & Skills', icon: Sparkles },
                    { id: 'model', label: 'Model & Fallbacks', icon: Cpu },
                    { id: 'rules', label: 'Rules & Limits', icon: SlidersHorizontal },
                  ] as const
                ).map(t => {
                  const Icon = t.icon;
                  const active = modalTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setModalTab(t.id)}
                      className={`relative py-3.5 inline-flex items-center gap-2 text-sm font-bold transition-colors cursor-pointer ${
                        active ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <span>{t.label}</span>
                      <span
                        className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white ${
                          active ? 'opacity-100' : 'opacity-0'
                        }`}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="p-6 space-y-5">
                {modalTab === 'prompt' && (
                  <div className="space-y-5">
                    <div>
                      <div className="flex items-center justify-between gap-3">
                        <label htmlFor="op-preprompt-textarea" className="text-sm font-bold text-white">
                          Pre-Prompt Instruction
                        </label>
                        <button
                          type="button"
                          onClick={() => updateOverride(editingOp.operationId, { prompt: editingOp.defaultPrompt })}
                          className="text-xs font-semibold text-zinc-400 hover:text-white cursor-pointer"
                        >
                          Reset default
                        </button>
                      </div>
                      <textarea
                        id="op-preprompt-textarea"
                        rows={5}
                        value={editingOverride.prompt}
                        onChange={e => updateOverride(editingOp.operationId, { prompt: e.target.value })}
                        className="mt-2 w-full rounded-xl border border-white/[0.12] bg-[#000000] p-3.5 text-sm text-white leading-relaxed focus:border-white/50 focus:outline-none"
                      />
                    </div>

                    <div className="space-y-2.5">
                      <div className="text-sm font-bold text-white">Attached Skills</div>
                      <div className="flex flex-wrap gap-2">
                        {editingOverride.skills.map(sk => (
                          <span
                            key={sk}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#000000] px-3 py-1 text-xs font-bold text-white"
                          >
                            <span>{sk}</span>
                            {editingOverride.skills.length > 1 && (
                              <button
                                type="button"
                                aria-label={`Remove skill ${sk}`}
                                onClick={() =>
                                  updateOverride(editingOp.operationId, {
                                    skills: editingOverride.skills.filter(s => s !== sk),
                                  })
                                }
                                className="text-zinc-400 hover:text-red-400 cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </span>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <input
                          type="text"
                          list="studio-skills-list"
                          value={newSkillInput}
                          onChange={e => setNewSkillInput(e.target.value)}
                          placeholder="Add a skill (e.g. proof-review-v3)"
                          className="flex-1 min-w-[200px] h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:border-white/50 focus:outline-none"
                        />
                        <datalist id="studio-skills-list">
                          {STUDIO_AVAILABLE_SKILLS.map(s => (
                            <option key={s} value={s} />
                          ))}
                        </datalist>
                        <button
                          type="button"
                          onClick={() => {
                            const cleaned = newSkillInput.trim().toLowerCase().replace(/\s+/g, '-');
                            if (!cleaned || editingOverride.skills.includes(cleaned)) return;
                            updateOverride(editingOp.operationId, {
                              skills: [...editingOverride.skills, cleaned],
                            });
                            setNewSkillInput('');
                          }}
                          className="inline-flex items-center gap-1.5 h-10 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[14px] font-extrabold text-black cursor-pointer"
                        >
                          <Plus className="w-4 h-4" />
                          <span>Add Skill</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {modalTab === 'model' && (
                  <div className="space-y-5">
                    <div>
                      <label htmlFor="op-primary-model" className="block text-sm font-bold text-white">
                        Primary Model
                      </label>
                      <select
                        id="op-primary-model"
                        value={editingOverride.primaryModel}
                        onChange={e =>
                          updateOverride(editingOp.operationId, {
                            primaryModel: e.target.value,
                            fallbackModels: editingOverride.fallbackModels.filter(f => f !== e.target.value),
                          })
                        }
                        className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm font-semibold text-white focus:border-white/50 focus:outline-none"
                      >
                        {modelOptions.map(m => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-2.5">
                      <div className="text-sm font-bold text-white">Backup / Fallback Models (in order)</div>
                      {editingOverride.fallbackModels.length === 0 ? (
                        <p className="text-xs text-zinc-400">No fallback models configured yet.</p>
                      ) : (
                        <div className="divide-y divide-white/[0.07] rounded-xl border border-white/[0.10] bg-[#000000] overflow-hidden">
                          {editingOverride.fallbackModels.map((fb, idx) => (
                            <div key={fb} className="px-4 py-2.5 flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2.5">
                                <span className="text-xs font-bold text-zinc-500 tabular-nums">#{idx + 1}</span>
                                <span className="text-sm font-semibold text-white">
                                  {modelLabelMap.get(fb) ?? fb}
                                </span>
                              </div>
                              <button
                                type="button"
                                aria-label={`Remove fallback ${fb}`}
                                onClick={() =>
                                  updateOverride(editingOp.operationId, {
                                    fallbackModels: editingOverride.fallbackModels.filter(x => x !== fb),
                                  })
                                }
                                className="p-1.5 text-zinc-400 hover:text-red-400 cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <select
                          aria-label="Choose fallback model to add"
                          value={newFallbackChoice}
                          onChange={e => setNewFallbackChoice(e.target.value)}
                          className="flex-1 min-w-[200px] h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 text-sm text-white focus:border-white/50 focus:outline-none"
                        >
                          <option value="">Choose a fallback model...</option>
                          {modelOptions
                            .filter(
                              m =>
                                m.id !== editingOverride.primaryModel &&
                                !editingOverride.fallbackModels.includes(m.id),
                            )
                            .map(m => (
                              <option key={m.id} value={m.id}>
                                {m.label}
                              </option>
                            ))}
                        </select>
                        <button
                          type="button"
                          disabled={!newFallbackChoice}
                          onClick={() => {
                            if (!newFallbackChoice) return;
                            updateOverride(editingOp.operationId, {
                              fallbackModels: [...editingOverride.fallbackModels, newFallbackChoice],
                            });
                            setNewFallbackChoice('');
                          }}
                          className="inline-flex items-center gap-1.5 h-10 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[14px] font-extrabold text-black disabled:opacity-40 cursor-pointer"
                        >
                          <Plus className="w-4 h-4" />
                          <span>Add Fallback</span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="text-sm font-bold text-white">Reasoning Effort</div>
                      <div className="flex flex-wrap gap-2">
                        {(['none', 'low', 'medium', 'high'] as const).map(level => (
                          <button
                            key={level}
                            type="button"
                            onClick={() => updateOverride(editingOp.operationId, { reasoning: level })}
                            className={`rounded-lg px-3.5 py-1.5 text-xs font-bold capitalize transition-colors cursor-pointer ${
                              editingOverride.reasoning === level
                                ? 'bg-white text-black'
                                : 'border border-white/[0.10] bg-[#000000] text-zinc-300 hover:text-white'
                            }`}
                          >
                            {level}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {modalTab === 'rules' && (
                  <div className="space-y-5">
                    <div>
                      <label htmlFor="op-max-tokens" className="block text-sm font-bold text-white">
                        Max Output Tokens
                      </label>
                      <input
                        id="op-max-tokens"
                        type="number"
                        min={100}
                        max={8000}
                        step={50}
                        value={editingOverride.maxOutputTokens}
                        onChange={e =>
                          updateOverride(editingOp.operationId, {
                            maxOutputTokens: Math.max(100, Number(e.target.value) || 500),
                          })
                        }
                        className="mt-1.5 w-40 h-10 rounded-xl border border-white/[0.12] bg-[#000000] px-3.5 font-mono text-sm text-white"
                      />
                    </div>

                    {editingStage && (
                      <div className="space-y-2.5">
                        <div className="text-sm font-bold text-white">
                          Stage 0{editingStage.stepNumber} Intelligent Deciders
                        </div>
                        <div className="divide-y divide-white/[0.07] rounded-xl border border-white/[0.10] bg-[#000000] overflow-hidden">
                          {editingStage.deciderIds.map(id => {
                            const d = deciderPolicies[id];
                            if (!d) return null;
                            const meta = DECIDER_LABELS[id] ?? { title: id, summary: '' };
                            return (
                              <div key={id} className="p-4 space-y-2.5">
                                <div className="flex items-center justify-between gap-3">
                                  <div>
                                    <div className="text-sm font-bold text-white">{meta.title}</div>
                                    <div className="text-xs text-zinc-400">{meta.summary}</div>
                                  </div>
                                  <span className="text-xs font-bold text-zinc-200 tabular-nums">
                                    {Math.round(d.threshold * 100)}% confidence
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-4">
                                  <input
                                    type="range"
                                    aria-label={`${meta.title} confidence threshold`}
                                    min={50}
                                    max={99}
                                    value={Math.round(d.threshold * 100)}
                                    onChange={e => {
                                      const nextVal = Number(e.target.value) / 100;
                                      setDeciderPolicies(prev => ({
                                        ...prev,
                                        [id]: { ...prev[id], threshold: nextVal },
                                      }));
                                      setCustomized(true);
                                    }}
                                    className="flex-1 accent-white cursor-pointer"
                                  />
                                  <label className="inline-flex items-center gap-2 text-xs text-zinc-300">
                                    <span>Max retries:</span>
                                    <select
                                      value={d.maxEscalations}
                                      onChange={e => {
                                        const nextRetries = Number(e.target.value);
                                        setDeciderPolicies(prev => ({
                                          ...prev,
                                          [id]: { ...prev[id], maxEscalations: nextRetries },
                                        }));
                                        setCustomized(true);
                                      }}
                                      className="h-8 rounded-lg border border-white/[0.12] bg-[#09090b] px-2 text-xs font-bold text-white"
                                    >
                                      <option value={0}>0</option>
                                      <option value={1}>1</option>
                                      <option value={2}>2</option>
                                      <option value={3}>3</option>
                                    </select>
                                  </label>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 pt-3 border-t border-white/[0.07]">
                  <span className="text-xs text-zinc-400">Changes apply to your working profile draft.</span>
                  <button
                    type="button"
                    onClick={() => setEditingOpId(null)}
                    className="rounded-lg bg-white hover:bg-zinc-200 px-6 py-2.5 text-[14px] font-extrabold text-black cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* ENGINE RULES SLIDE-OVER DRAWER (13 Deciders, Student Memory & 24-Part DAG) */}
      <AdminSlideDrawer
        open={engineRulesOpen}
        title="Advanced Engine Rules"
        subtitle="13 intelligent deciders, student memory budget, and 24-part synthesis DAG."
        onClose={() => setEngineRulesOpen(false)}
      >
        <div className="space-y-6">
          {/* Memory & Synthesis Limits */}
          <div className="pb-6 border-b border-white/[0.10] space-y-4">
            <div className="text-[16px] font-bold text-white">Student Memory &amp; Synthesis Caps</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="text-[14px] font-bold text-zinc-300 mb-2">Memory Context Budget</div>
                <div className="inline-flex rounded-full border border-white/[0.15] bg-[#000000] p-1 gap-1">
                  {([64, 128, 256] as const).map(tok => (
                    <button
                      key={tok}
                      type="button"
                      onClick={() => {
                        setMemoryTokenBudget(tok);
                        setCustomized(true);
                      }}
                      className={`rounded-full px-3.5 py-1 text-[13.5px] font-bold tabular-nums cursor-pointer ${
                        memoryTokenBudget === tok ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      {tok} tok
                    </button>
                  ))}
                </div>
              </div>
              <label className="text-[14px] font-bold text-zinc-300">
                Max Synthesis Sections
                <input
                  type="text"
                  inputMode="numeric"
                  value={dagMaxParts}
                  onChange={e => {
                    setDagMaxParts(e.target.value);
                    setCustomized(true);
                  }}
                  className="mt-2 w-full h-10 rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 font-mono text-[15px] text-white"
                />
              </label>
            </div>
          </div>

          {/* All 13 Intelligent Deciders */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-[16px] font-bold text-white">13 Intelligent Deciders</div>
              <span className="text-[13.5px] font-semibold text-zinc-400">Confidence &amp; retries</span>
            </div>
            <div className="divide-y divide-white/[0.08] border-t border-white/[0.10]">
              {Object.entries(DECIDER_LABELS).map(([id, meta]) => {
                const d = deciderPolicies[id];
                if (!d) return null;
                return (
                  <div key={id} className="py-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[15px] font-bold text-white">{meta.title}</div>
                        <div className="text-[13.5px] text-zinc-400">{meta.summary}</div>
                      </div>
                      <span className="text-[14px] font-bold text-white tabular-nums shrink-0">
                        {Math.round(d.threshold * 100)}%
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        aria-label={`${meta.title} confidence`}
                        min={50}
                        max={99}
                        value={Math.round(d.threshold * 100)}
                        onChange={e => {
                          const nextVal = Number(e.target.value) / 100;
                          setDeciderPolicies(prev => ({
                            ...prev,
                            [id]: { ...prev[id], threshold: nextVal },
                          }));
                          setCustomized(true);
                        }}
                        className="flex-1 accent-white cursor-pointer"
                      />
                      <select
                        aria-label={`${meta.title} max retries`}
                        value={d.maxEscalations}
                        onChange={e => {
                          const nextRetries = Number(e.target.value);
                          setDeciderPolicies(prev => ({
                            ...prev,
                            [id]: { ...prev[id], maxEscalations: nextRetries },
                          }));
                          setCustomized(true);
                        }}
                        className="h-8 rounded-lg border border-white/[0.14] bg-[#050507] px-2 text-[13.5px] font-bold text-white"
                      >
                        <option value={0}>0 retries</option>
                        <option value={1}>1 retry</option>
                        <option value={2}>2 retries</option>
                        <option value={3}>3 retries</option>
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </AdminSlideDrawer>

      {/* SAVE PROFILE DRAFT CONFIRM MODAL */}
      <AiStudioConfirmModal
        open={saveModalOpen}
        title={editingRevision ? `Update Draft v${editingRevision.versionNumber}` : 'Save AI Profile Draft'}
        description={`Saves the ${PROFILE_DEFINITIONS[selectedProfile].label} policy (${activeCount}/22 features) as a configuration draft. You can validate and publish it under Models → Releases.`}
        confirmLabel={editingRevision ? `Update Draft v${editingRevision.versionNumber}` : 'Save Draft'}
        reasonPlaceholder="e.g. Enable Affordable AI profile with V2 verification"
        busy={busy}
        errorText={saveError}
        onClose={() => setSaveModalOpen(false)}
        onConfirm={p => void saveProfileAsDraft({ reason: p.reason })}
      />
    </div>
  );
}
