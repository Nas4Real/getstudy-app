'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Lock,
  Power,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import {
  formatMicroUsd,
  type AdminOverviewPayload,
  type AiStudioSectionId,
  type ModelsRoutingSubTab,
  type SpendUsageSubTab,
  type StudioRevisionItem,
} from './aiStudioTypes';
import {
  AI_PROFILE_IDS,
  DEFAULT_STUDIO_PREVIEW_LEAVES,
  buildSimulatedQualifiedV83Graph,
  buildStudioProfilePlanFlags,
  buildStudioV83ProfileView,
  formatMicroUsdBigInt,
  previewStudioPlanCostDiff,
  type AiProfileId,
  type StudioFeatureSwitchCard,
} from './aiStudioV83Helpers';

export type StudioPageVariant = 'executive' | 'command' | 'ledger';

interface AiStudioOverviewCleanProps {
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly activeRouting: {
    readonly routineTutorEndpointId: string | null;
    readonly routineTutorBackupEndpointId: string | null;
  } | null;
  readonly externalBlocked: boolean;
  readonly onNavigate: (
    hub: AiStudioSectionId,
    opts?: { modelsTab?: ModelsRoutingSubTab; spendTab?: SpendUsageSubTab; revisionId?: string },
  ) => void;
}

type StudioSubTab = 'workflow' | 'deciders' | 'candidates' | 'cost_diff';

interface WorkflowStageDef {
  readonly id: string;
  readonly stepNumber: number;
  readonly shortTitle: string;
  readonly title: string;
  readonly goal: string;
  readonly featureIds: readonly string[];
  readonly deciderIds: readonly string[];
}

const WORKFLOW_STAGES: readonly WorkflowStageDef[] = [
  {
    id: 'understand',
    stepNumber: 1,
    shortTitle: 'Understand',
    title: 'Understand Request',
    goal: 'Detects intent, matches your subject, and compacts long chats.',
    featureIds: ['workspace.intent', 'context.compact', 'memory.extract'],
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    shortTitle: 'Read & Search',
    title: 'Read & Search Courses',
    goal: 'Reads PDFs or diagrams and pulls exact course passages to cite.',
    featureIds: ['retrieval.query', 'document.ocr'],
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    shortTitle: 'Study & Solve',
    title: 'Explain, Quiz, or Solve',
    goal: 'Runs the right study mode and model for explanations, hints, or step-by-step solving.',
    featureIds: ['study.explain', 'study.hint', 'study.summary', 'study.quiz', 'study.solve', 'study.verify'],
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    shortTitle: 'Verify',
    title: 'Independent Verification',
    goal: 'Cross-checks math, diagrams, and proofs with a separate verifier family before publishing.',
    featureIds: ['verify.v2', 'verify.visual_fidelity', 'verify.v3'],
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
    shortTitle: 'Actions',
    title: 'Workspace Actions',
    goal: 'Drafts tasks, sessions, exams, and flashcards for one-click confirmation.',
    featureIds: [
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'workspace.revision_plan',
      'learning.observe',
    ],
    deciderIds: ['tools'],
  },
];

const SHORT_PROFILE_LABEL: Readonly<Record<AiProfileId, string>> = {
  lean: 'Lean',
  affordable: 'Affordable',
  premium: 'Premium',
  adaptive: 'Adaptive',
  custom: 'Custom',
};

const CONTROL_COPY: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  external_inference_disabled: {
    title: 'External AI Models',
    description: 'Allows GetStudy to send questions to approved AI models (Qwen, DeepSeek, etc.).',
  },
  global_ai_disabled: {
    title: 'Global AI System',
    description: 'Master switch for all AI features across the workspace.',
  },
  ingestion_disabled: {
    title: 'Document Indexing',
    description: 'Allows uploaded PDFs to be processed and indexed for course search.',
  },
};

const FEATURE_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  'retrieval.query': { title: 'Course Evidence Search', summary: 'Searches indexed PDFs and notes to ground answers.' },
  'document.ocr': { title: 'PDF & Diagram Reading', summary: 'Reads equations, handwriting, tables, and graphs.' },
  'verify.v2': { title: 'Independent V2 Check', summary: 'Verifies calculations and proof steps with a second model family.' },
  'verify.visual_fidelity': { title: 'Visual Figure Check', summary: 'Confirms numbers read from diagrams match the source image.' },
  'verify.v3': { title: 'Deep Proof Audit (V3)', summary: 'Escalates hard or disputed proofs to a stronger verifier.' },
  'context.compact': { title: 'Long Chat Compaction', summary: 'Summarizes long chats to keep replies focused and low-cost.' },
  'workspace.intent': { title: 'Action Detection', summary: 'Recognizes requests to create or edit tasks, sessions, exams, or cards.' },
  'workspace.create_task': { title: 'Create Tasks', summary: 'Drafts new study tasks for explicit confirmation.' },
  'workspace.refine_task': { title: 'Refine Tasks', summary: 'Suggests cleaner titles, dates, or notes without silent edits.' },
  'workspace.decompose_task': { title: 'Break Down Tasks', summary: 'Splits large assignments into concrete subtasks.' },
  'workspace.create_session': { title: 'Schedule Sessions', summary: 'Proposes calendar revision blocks around classes and exams.' },
  'workspace.create_exam': { title: 'Add Exams', summary: 'Drafts exam entries with subject, coefficient, and materials.' },
  'workspace.create_flashcard': { title: 'Generate Flashcards', summary: 'Creates spaced-repetition flashcards with formulas.' },
  'workspace.revision_plan': { title: 'Revision Planner', summary: 'Builds an adaptive exam countdown schedule.' },
  'study.explain': { title: 'Concept Explanations', summary: 'Explains theorems and chapters grounded in your notes.' },
  'study.hint': { title: 'Guided Hints', summary: 'Gives progressive nudges without spoiling the solution.' },
  'study.summary': { title: 'Chapter Summaries', summary: 'Condenses chapters into key takeaways and formula sheets.' },
  'study.quiz': { title: 'Practice Quizzes', summary: 'Creates quick recall questions before exams.' },
  'study.solve': { title: 'Checked STEM Solver', summary: 'Solves exercises step-by-step with mandatory V2 verification.' },
  'study.verify': { title: 'Check My Work', summary: 'Reviews your attempted solution line-by-line.' },
  'memory.extract': { title: 'Study Preferences', summary: 'Remembers explanation style with instant privacy reset.' },
  'learning.observe': { title: 'Mastery Insights', summary: 'Tracks weak chapters from verified practice.' },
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

const CARD_SURFACE =
  'bg-[#060609] border border-white/[0.09] rounded-2xl shadow-[0_14px_32px_-16px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.05)]';

function humanizeId(raw: string): string {
  return raw
    .replace(/[._-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(part => {
      const upper = part.toUpperCase();
      if (['AI', 'OCR', 'PDF', 'RAG', 'V1', 'V2', 'V3', 'DAG', 'FSRS', 'MCQ', 'API'].includes(upper)) {
        return upper;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function getFeatureMeta(id: string) {
  return FEATURE_META[id] ?? { title: humanizeId(id), summary: 'Controlled by the selected AI profile.' };
}

function getDeciderMeta(id: string) {
  return DECIDER_META[id] ?? { title: humanizeId(id), summary: 'Automated routing rule for this step.' };
}

function formatSimpleDollars(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (usd === 0) return '$0.00';
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return formatMicroUsd(microUsd);
}

function formatCompactBigIntUsd(microUsd: bigint): string {
  if (microUsd === 0n) return '$0.00';
  return formatMicroUsdBigInt(microUsd);
}

function formatReasonLabel(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Enabled';
    case 'emergency_stopped':
      return 'Paused';
    case 'unqualified':
      return 'Not live';
    case 'unimplemented':
      return 'Planned';
    case 'blocked_dependency':
      return 'Needs earlier step';
    case 'not_entitled':
      return 'Not in mode';
    case 'budget_blocked':
      return 'Cap reached';
    default:
      return 'Off';
  }
}

function explainLockReason(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Included and ready to run in this profile.';
    case 'emergency_stopped':
      return 'External AI Models are paused in AI Power. Turn them on to allow live responses.';
    case 'unqualified':
      return 'Implemented in code, held off until a model is approved and live. Flip "Preview active" to simulate live mode.';
    case 'unimplemented':
      return 'Deferred until real usage justifies enabling it.';
    case 'blocked_dependency':
      return 'Activates automatically once its required earlier workflow step is enabled.';
    case 'not_entitled':
      return 'Excluded from this lighter mode to keep answers fast and affordable.';
    default:
      return 'Off under the current safety settings.';
  }
}

function friendlyApiError(code: unknown): string {
  const s = typeof code === 'string' ? code : '';
  if (s.includes('mfa') || s.includes('aal2') || s.includes('step_up')) {
    return 'Turning AI back on requires 2-factor authentication (TOTP) on your owner account.';
  }
  if (s.includes('forbidden')) {
    return 'Only an Owner account can change live AI Power switches.';
  }
  return s ? `Could not update switch: ${s}` : 'Could not update switch. Please try again.';
}

export function AiStudioOverviewClean({
  overview,
  revisions,
  activeRouting,
  externalBlocked,
  onNavigate,
}: AiStudioOverviewCleanProps) {
  const router = useRouter();
  const [pageVariant, setPageVariant] = useState<StudioPageVariant>('executive');
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subTab, setSubTab] = useState<StudioSubTab>('workflow');
  const [openStageId, setOpenStageId] = useState<string>(WORKFLOW_STAGES[0].id);
  const [expandedFeatureId, setExpandedFeatureId] = useState<string | null>(null);
  const [expandedDeciderId, setExpandedDeciderId] = useState<string | null>(null);
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);

  // Real Power Switch Quick-Control Modal state
  const [powerModalOpen, setPowerModalOpen] = useState(false);
  const [switchReason, setSwitchReason] = useState('Owner update from AI Studio Overview');
  const [stepUpChecked, setStepUpChecked] = useState(true);
  const [busySwitchKey, setBusySwitchKey] = useState<string | null>(null);
  const [switchFeedback, setSwitchFeedback] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(null);

  const canDisable = canRolePerform(overview.actorRole, 'ai.emergency.disable');
  const canReenable = canRolePerform(overview.actorRole, 'ai.config.publish');
  const canTogglePower = canDisable || canReenable;

  useEffect(() => {
    if (!powerModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPowerModalOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [powerModalOpen]);

  async function toggleEmergencyControl(controlKey: string, nextDisabled: boolean) {
    setBusySwitchKey(controlKey);
    setSwitchFeedback(null);
    try {
      const res = await fetch('/api/admin/ai/controls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          controlKey,
          disabled: nextDisabled,
          stepUpConfirmed: nextDisabled ? false : stepUpChecked,
          reason: switchReason.trim() || 'Owner update from AI Studio Overview',
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.error) {
        setSwitchFeedback({ kind: 'error', text: friendlyApiError(data?.error ?? res.status) });
        return;
      }
      const label = CONTROL_COPY[controlKey]?.title ?? humanizeId(controlKey);
      setSwitchFeedback({ kind: 'ok', text: `${label} is now ${nextDisabled ? 'Paused' : 'Live'}.` });
      router.refresh();
    } catch {
      setSwitchFeedback({ kind: 'error', text: 'Network error while updating switch.' });
    } finally {
      setBusySwitchKey(null);
    }
  }

  const approvedEndpoints = overview.endpoints.filter(e => e.approvalStatus === 'approved');

  const profileViews = useMemo(() => {
    const previewGraph = simulateQualifiedPreview ? buildSimulatedQualifiedV83Graph() : undefined;
    const map = {} as Record<AiProfileId, ReturnType<typeof buildStudioV83ProfileView>>;
    for (const profileId of AI_PROFILE_IDS) {
      map[profileId] = buildStudioV83ProfileView({
        profileId,
        nowIsoUtc: overview.fetchedAtUtc,
        graph: previewGraph,
        emergencyStopped: simulateQualifiedPreview ? false : externalBlocked,
        allowPilotOnly: simulateQualifiedPreview,
      });
    }
    return map;
  }, [overview.fetchedAtUtc, externalBlocked, simulateQualifiedPreview]);

  const currentView = profileViews[selectedProfile];
  const leanBaselineView = profileViews.lean;

  const featureById = useMemo(
    () => new Map<string, StudioFeatureSwitchCard>(currentView.featureSwitches.map(sw => [sw.featureId, sw] as const)),
    [currentView.featureSwitches],
  );

  const costDiffPreview = useMemo(() => {
    const baseFlags = buildStudioProfilePlanFlags(leanBaselineView);
    const candFlags = buildStudioProfilePlanFlags(currentView);
    return previewStudioPlanCostDiff(
      DEFAULT_STUDIO_PREVIEW_LEAVES,
      baseFlags,
      candFlags,
      fundingFeeBps,
    );
  }, [leanBaselineView, currentView, fundingFeeBps]);

  const selectedStage = WORKFLOW_STAGES.find(s => s.id === openStageId) ?? WORKFLOW_STAGES[0];

  const openPowerModal = () => {
    setSwitchFeedback(null);
    setPowerModalOpen(true);
  };

  // Shared Secondary Views (Deciders, 2026 Candidates, Cost Diff) — proportional, crisp, objective
  const renderDecidersList = (flat = false) => (
    <div
      className={flat ? 'border-y border-white/[0.08] divide-y divide-white/[0.07]' : `${CARD_SURFACE} divide-y divide-white/[0.07]`}
      data-testid="v83-deciders-grid"
    >
      {currentView.deciders.map(d => {
        const meta = getDeciderMeta(d.deciderId);
        const stage = WORKFLOW_STAGES.find(s => s.deciderIds.includes(d.deciderId));
        const isOpen = expandedDeciderId === d.deciderId;
        return (
          <div key={d.deciderId}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setExpandedDeciderId(isOpen ? null : d.deciderId)}
              className={`w-full ${flat ? 'px-2' : 'px-6'} py-4 text-left flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.025] transition-colors cursor-pointer`}
            >
              <div className="space-y-0.5 min-w-0 max-w-2xl">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-base font-semibold text-white">{meta.title}</span>
                  {stage && <span className="text-[13px] font-medium text-zinc-500">Step {stage.stepNumber}</span>}
                </div>
                <p className="text-sm text-zinc-400">{meta.summary}</p>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className={`text-sm font-semibold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                  {d.enabled ? 'Active' : 'Off'}
                </span>
                {isOpen ? <ChevronUp className="w-4 h-4 text-white" /> : <ChevronDown className="w-4 h-4 text-zinc-500" />}
              </div>
            </button>
            {isOpen && (
              <div className={`${flat ? 'px-2' : 'px-6'} pb-4 pt-2 flex flex-wrap gap-8 text-sm text-zinc-300 border-t border-white/[0.05]`}>
                <span>
                  Threshold: <strong className="font-space text-white tabular-nums">{d.threshold.toFixed(2)}</strong>
                </span>
                <span>
                  Max retries: <strong className="font-space text-white tabular-nums">{d.maxEscalations}</strong>
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderCandidatesList = (flat = false) => (
    <div
      className={flat ? 'border-y border-white/[0.08] divide-y divide-white/[0.07]' : `${CARD_SURFACE} divide-y divide-white/[0.07]`}
      data-testid="v83-candidates-list"
    >
      {currentView.candidateModels.map(m => (
        <div key={m.templateId} className={`${flat ? 'px-2' : 'px-6'} py-4 flex flex-wrap items-center justify-between gap-4`}>
          <div className="space-y-0.5 min-w-0 max-w-2xl">
            <div className="text-base font-semibold text-white">{m.label}</div>
            <div className="text-sm text-zinc-400">
              {m.provider} · {humanizeId(m.role)}
            </div>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 text-sm font-semibold shrink-0 ${
              m.selectable ? 'text-emerald-400' : 'text-amber-300'
            }`}
          >
            {m.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
            <span>{m.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
          </span>
        </div>
      ))}
    </div>
  );

  const renderCostDiff = (flat = false) => (
    <div className="space-y-4" data-testid="v83-cost-diff-preview">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-base font-semibold text-white">
          Per-Question Estimate ({currentView.label})
        </div>
        <div className="inline-flex items-center rounded-xl border border-white/[0.12] bg-[#060609] p-1 gap-1">
          {([550, 800] as const).map(bps => (
            <button
              key={bps}
              type="button"
              aria-pressed={fundingFeeBps === bps}
              onClick={() => setFundingFeeBps(bps)}
              className={`rounded-lg px-3.5 py-1 text-sm font-semibold tabular-nums transition-colors cursor-pointer ${
                fundingFeeBps === bps ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              {(bps / 100).toFixed(1)}% fee
            </button>
          ))}
        </div>
      </div>

      <div className={flat ? 'border-y border-white/[0.08] divide-y divide-white/[0.07]' : `${CARD_SURFACE} divide-y divide-white/[0.07]`}>
        <div className={`${flat ? 'px-2' : 'px-6'} py-4 flex items-center justify-between gap-4`}>
          <div>
            <div className="text-base font-semibold text-white">Baseline (Lean)</div>
            <div className="text-sm text-zinc-400 tabular-nums">
              Provider fee: {formatCompactBigIntUsd(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
            </div>
          </div>
          <div className="text-xl font-bold font-space text-white tabular-nums">
            {formatCompactBigIntUsd(costDiffPreview.diff.baselineMicroUsd)}
          </div>
        </div>

        <div className={`${flat ? 'px-2' : 'px-6'} py-4 flex items-center justify-between gap-4`}>
          <div>
            <div className="text-base font-semibold text-white">{currentView.label}</div>
            <div className="text-sm text-zinc-400 tabular-nums">
              With fee: {formatCompactBigIntUsd(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
            </div>
          </div>
          <div className="text-xl font-bold font-space text-white tabular-nums">
            {formatCompactBigIntUsd(costDiffPreview.diff.candidateMicroUsd)}
          </div>
        </div>

        <div className={`${flat ? 'px-2' : 'px-6'} py-4 flex items-center justify-between gap-4`}>
          <div>
            <div className="text-base font-semibold text-white">Extra vs Lean</div>
            <div className="text-sm text-zinc-400 tabular-nums">
              {costDiffPreview.diff.addedLeafIds.length} additional stages
            </div>
          </div>
          <div className="text-xl font-bold font-space text-[#38bdf8] tabular-nums">
            {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
            {formatCompactBigIntUsd(costDiffPreview.diff.deltaMicroUsd)}
          </div>
        </div>
      </div>
    </div>
  );

  // =========================================================================
  // VARIANT 1: EXECUTIVE — Balanced 4-Card Row (Not Too Big!) + 5-Step Flow
  // =========================================================================
  const renderExecutiveVariant = () => (
    <div className="space-y-9">
      {/* Compact, Balanced 4-Card Row (p-5, 26px values — crisp, zero bloat) */}
      <section aria-label="Key AI status" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className={`${CARD_SURFACE} p-5 flex flex-col justify-between gap-3.5 min-w-0`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-400">AI Power</span>
            <span className={`text-xs font-bold ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
              {externalBlocked ? 'Kill Switch Active' : 'Running'}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className={`text-[26px] font-extrabold tracking-tight ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
              {externalBlocked ? 'Paused' : 'Live'}
            </span>
            {canTogglePower && (
              <button
                type="button"
                onClick={openPowerModal}
                className="rounded-full bg-white hover:bg-zinc-200 px-3.5 py-1 text-xs font-bold text-black transition-colors cursor-pointer shrink-0"
              >
                {externalBlocked ? 'Turn On' : 'Controls'}
              </button>
            )}
          </div>
          <p className="text-sm text-zinc-400 truncate">
            {externalBlocked ? 'External models blocked ($0)' : 'External models allowed'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className={`${CARD_SURFACE} p-5 text-left hover:border-white/25 transition-colors group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-400">Monthly Budget</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-[26px] font-extrabold font-space text-white tracking-tight tabular-nums">
            {overview.budget.policyConfigured ? formatSimpleDollars(overview.budget.globalCapMicroUsd) : '$0.00'}
          </div>
          <p className="text-sm text-zinc-400 truncate">
            {overview.budget.policyConfigured
              ? `${formatSimpleDollars(overview.budget.totalExposureMicroUsd)} used`
              : 'No spending limit set yet'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className={`${CARD_SURFACE} p-5 text-left hover:border-white/25 transition-colors group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-400">Active Models</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-[26px] font-extrabold font-space text-white tracking-tight tabular-nums">
            {approvedEndpoints.length} {approvedEndpoints.length === 1 ? 'Model' : 'Models'}
          </div>
          <p className="text-sm text-zinc-400 truncate">
            {approvedEndpoints.length > 0 ? approvedEndpoints[0].provider : 'Add & approve a model'}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className={`${CARD_SURFACE} p-5 text-left hover:border-white/25 transition-colors group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-400">Live Setup</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-[26px] font-extrabold text-white tracking-tight truncate">
            {overview.activeConfig.versionNumber !== null ? `Version ${overview.activeConfig.versionNumber}` : 'Local Only'}
          </div>
          <p className="text-sm text-zinc-400 truncate">
            {activeRouting?.routineTutorEndpointId ?? 'Configure tutor routing'}
          </p>
        </button>
      </section>

      {/* V8.3 Architecture & Workflow */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div
            role="group"
            aria-label="AI profiles"
            className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-white/[0.09] bg-[#060609] p-1"
          >
            {AI_PROFILE_IDS.map(profileId => {
              const view = profileViews[profileId];
              const active = selectedProfile === profileId;
              return (
                <button
                  key={profileId}
                  type="button"
                  aria-label={view.label}
                  aria-pressed={active}
                  onClick={() => {
                    setSelectedProfile(profileId);
                    setExpandedFeatureId(null);
                  }}
                  className={`rounded-lg px-3.5 py-1.5 text-sm font-bold transition-colors cursor-pointer ${
                    active ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
                  }`}
                >
                  {SHORT_PROFILE_LABEL[profileId]}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={simulateQualifiedPreview}
            onClick={() => setSimulateQualifiedPreview(prev => !prev)}
            className="inline-flex items-center gap-2.5 text-sm font-semibold text-zinc-300 hover:text-white cursor-pointer"
          >
            <span
              className={`w-9 h-5 rounded-full p-0.5 transition-colors flex items-center ${
                simulateQualifiedPreview ? 'bg-emerald-500 justify-end' : 'bg-white/[0.15] justify-start'
              }`}
              aria-hidden="true"
            >
              <span className="w-4 h-4 rounded-full bg-white" />
            </span>
            <span>Preview active mode</span>
          </button>
        </div>

        <p className="text-[15px] text-zinc-300 leading-relaxed max-w-3xl">
          <strong className="text-white">{currentView.label}:</strong> {currentView.description}{' '}
          <span className={currentView.availableFeatureCount > 0 ? 'text-emerald-400 font-semibold' : 'text-zinc-400'}>
            ({currentView.availableFeatureCount}/{currentView.featureSwitches.length} active
            {simulateQualifiedPreview ? ' in preview' : ''})
          </span>
        </p>

        <div className="border-b border-white/[0.08] flex flex-wrap items-center gap-x-7 gap-y-2">
          {(
            [
              { id: 'workflow', label: 'AI Workflow' },
              { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
              { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})` },
              { id: 'cost_diff', label: 'Cost Diff' },
            ] as const
          ).map(tab => {
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSubTab(tab.id)}
                className={`relative pb-3 text-[15px] tracking-tight transition-colors cursor-pointer whitespace-nowrap ${
                  active ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white transition-opacity ${
                    active ? 'opacity-100' : 'opacity-0'
                  }`}
                />
              </button>
            );
          })}
        </div>

        {subTab === 'workflow' && (
          <div className={`${CARD_SURFACE} divide-y divide-white/[0.08] overflow-hidden`}>
            {WORKFLOW_STAGES.map(stage => {
              const stageFeatures = stage.featureIds
                .map(id => featureById.get(id))
                .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
              const onCount = stageFeatures.filter(f => f.effectiveStatus === 'available').length;
              const isOpen = openStageId === stage.id;
              return (
                <div key={stage.id}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => {
                      setOpenStageId(isOpen ? '' : stage.id);
                      setExpandedFeatureId(null);
                    }}
                    className={`w-full px-6 py-4.5 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                      isOpen ? 'bg-white/[0.03]' : 'hover:bg-white/[0.02]'
                    }`}
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      <span
                        className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-sm font-bold font-space shrink-0 ${
                          isOpen
                            ? 'bg-white text-black'
                            : onCount > 0
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-white/[0.07] text-zinc-300'
                        }`}
                      >
                        {stage.stepNumber}
                      </span>
                      <div className="min-w-0">
                        <div className="text-base sm:text-[17px] font-bold text-white">{stage.title}</div>
                        <p className="text-sm text-zinc-400 truncate">{stage.goal}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className={`text-sm font-semibold tabular-nums ${onCount > 0 ? 'text-emerald-400' : 'text-zinc-400'}`}>
                        {onCount}/{stageFeatures.length} on
                      </span>
                      {isOpen ? <ChevronUp className="w-4 h-4 text-white" /> : <ChevronDown className="w-4 h-4 text-zinc-500" />}
                    </div>
                  </button>

                  {isOpen && (
                    <div className="border-t border-white/[0.06] bg-black/45 divide-y divide-white/[0.06]" data-testid="v83-feature-switches-grid">
                      {stageFeatures.map(sw => {
                        const meta = getFeatureMeta(sw.featureId);
                        const isActive = sw.effectiveStatus === 'available';
                        const showWhy = expandedFeatureId === sw.featureId;
                        return (
                          <div key={sw.featureId} className="px-6 sm:pl-[68px] py-3.5 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="min-w-0 max-w-2xl">
                                <div className="flex items-center gap-2">
                                  <span className={`w-2 h-2 rounded-full shrink-0 ${isActive ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                                  <span className="text-[15px] font-semibold text-white">{meta.title}</span>
                                </div>
                                <p className="text-sm text-zinc-400 pl-4">{meta.summary}</p>
                              </div>
                              <div className="flex items-center gap-3 shrink-0 pl-4 sm:pl-0">
                                <span className={`text-sm font-semibold ${isActive ? 'text-emerald-400' : 'text-zinc-400'}`}>
                                  {formatReasonLabel(sw.reasonCode)}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setExpandedFeatureId(showWhy ? null : sw.featureId)}
                                  className="text-sm font-semibold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
                                >
                                  {showWhy ? 'Hide' : 'Why?'}
                                </button>
                              </div>
                            </div>
                            {showWhy && (
                              <p className="ml-4 text-sm text-zinc-300 bg-[#060609] border border-white/[0.08] rounded-xl px-4 py-2.5">
                                {explainLockReason(sw.reasonCode)}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {subTab === 'deciders' && renderDecidersList(false)}
        {subTab === 'candidates' && renderCandidatesList(false)}
        {subTab === 'cost_diff' && renderCostDiff(false)}
      </section>
    </div>
  );

  // =========================================================================
  // VARIANT 2: COMMAND BAR — Slim Status Ribbon + 2-Column V8.3 Workspace
  // =========================================================================
  const renderCommandVariant = () => {
    const stageFeatures = selectedStage.featureIds
      .map(id => featureById.get(id))
      .filter((x): x is StudioFeatureSwitchCard => Boolean(x));

    return (
      <div className="space-y-8">
        {/* Ultra-Slim Single-Row Status Ribbon (zero bulky boxes!) */}
        <section
          aria-label="Key AI status"
          className={`${CARD_SURFACE} px-6 py-4 flex flex-wrap items-center justify-between gap-5`}
        >
          <div className="flex flex-wrap items-center gap-x-7 gap-y-3">
            <div className="flex items-center gap-2.5">
              <span className={`w-2.5 h-2.5 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`} />
              <span className="text-sm text-zinc-400">AI Power:</span>
              <span className={`text-base font-bold ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
                {externalBlocked ? 'Paused' : 'Live'}
              </span>
            </div>

            <button
              type="button"
              onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
              className="flex items-center gap-2 text-sm hover:text-white transition-colors cursor-pointer"
            >
              <span className="text-zinc-400">Budget:</span>
              <span className="text-base font-bold font-space text-white tabular-nums">
                {overview.budget.policyConfigured ? formatSimpleDollars(overview.budget.globalCapMicroUsd) : '$0.00'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
              className="flex items-center gap-2 text-sm hover:text-white transition-colors cursor-pointer"
            >
              <span className="text-zinc-400">Models:</span>
              <span className="text-base font-bold font-space text-white tabular-nums">
                {approvedEndpoints.length} active
              </span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
              className="flex items-center gap-2 text-sm hover:text-white transition-colors cursor-pointer"
            >
              <span className="text-zinc-400">Setup:</span>
              <span className="text-base font-bold text-white">
                {overview.activeConfig.versionNumber !== null ? `v${overview.activeConfig.versionNumber}` : 'Local Only'}
              </span>
            </button>
          </div>

          {canTogglePower && (
            <button
              type="button"
              onClick={openPowerModal}
              className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-4 py-2 text-sm font-bold text-black transition-colors cursor-pointer shrink-0"
            >
              <Power className="w-4 h-4" />
              <span>{externalBlocked ? 'Turn On AI' : 'Power Controls'}</span>
            </button>
          )}
        </section>

        {/* Clean 2-Column V8.3 Command Grid (Click-Only, Zero Hover Jitter) */}
        <div className="grid lg:grid-cols-12 gap-7 items-start">
          {/* Left 8 cols: 5-Step Pipeline Selector + Selected Step Features */}
          <div className="lg:col-span-8 space-y-5">
            <div className="border-b border-white/[0.08] flex flex-wrap items-center gap-x-6 gap-y-2">
              {(
                [
                  { id: 'workflow', label: '5-Step Pipeline' },
                  { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
                  { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})` },
                  { id: 'cost_diff', label: 'Cost Diff' },
                ] as const
              ).map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`relative pb-3 text-[15px] cursor-pointer whitespace-nowrap ${
                    subTab === tab.id ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
                  }`}
                >
                  {tab.label}
                  <span className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white ${subTab === tab.id ? 'opacity-100' : 'opacity-0'}`} />
                </button>
              ))}
            </div>

            {subTab === 'workflow' && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-2">
                  {WORKFLOW_STAGES.map(stage => {
                    const active = stage.id === selectedStage.id;
                    return (
                      <button
                        key={stage.id}
                        type="button"
                        onClick={() => setOpenStageId(stage.id)}
                        className={`rounded-xl border px-3.5 py-2 text-sm font-bold transition-colors cursor-pointer ${
                          active
                            ? 'border-[#38bdf8] bg-sky-500/10 text-white'
                            : 'border-white/[0.09] bg-[#060609] text-zinc-300 hover:border-white/25 hover:text-white'
                        }`}
                      >
                        {stage.stepNumber}. {stage.shortTitle}
                      </button>
                    );
                  })}
                </div>

                <div className={`${CARD_SURFACE} overflow-hidden`}>
                  <div className="px-6 py-4 border-b border-white/[0.08]">
                    <h3 className="text-lg font-bold text-white">{selectedStage.title}</h3>
                    <p className="text-sm text-zinc-400 mt-0.5">{selectedStage.goal}</p>
                  </div>
                  <div className="divide-y divide-white/[0.06]">
                    {stageFeatures.map(sw => {
                      const meta = getFeatureMeta(sw.featureId);
                      const isActive = sw.effectiveStatus === 'available';
                      return (
                        <div key={sw.featureId} className="px-6 py-4 flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            <div className="text-[15px] font-semibold text-white">{meta.title}</div>
                            <div className="text-sm text-zinc-400">{meta.summary}</div>
                          </div>
                          <span className={`text-sm font-bold shrink-0 ${isActive ? 'text-emerald-400' : 'text-zinc-400'}`}>
                            {formatReasonLabel(sw.reasonCode)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {subTab === 'deciders' && renderDecidersList(false)}
            {subTab === 'candidates' && renderCandidatesList(false)}
            {subTab === 'cost_diff' && renderCostDiff(false)}
          </div>

          {/* Right 4 cols: V8.3 System Snapshot (Profile, Lead Model Pair, Cost) */}
          <aside className="lg:col-span-4 space-y-4">
            <div className={`${CARD_SURFACE} p-5 space-y-4`}>
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-white">AI Mode</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={simulateQualifiedPreview}
                  onClick={() => setSimulateQualifiedPreview(prev => !prev)}
                  className="text-xs font-semibold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
                >
                  {simulateQualifiedPreview ? 'Preview: ON' : 'Preview: OFF'}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {AI_PROFILE_IDS.map(profileId => (
                  <button
                    key={profileId}
                    type="button"
                    aria-label={profileViews[profileId].label}
                    onClick={() => setSelectedProfile(profileId)}
                    className={`rounded-lg px-3 py-2 text-sm font-bold transition-colors cursor-pointer text-left ${
                      selectedProfile === profileId
                        ? 'bg-white text-black'
                        : 'border border-white/[0.09] bg-black text-zinc-300 hover:text-white'
                    }`}
                  >
                    {SHORT_PROFILE_LABEL[profileId]}
                  </button>
                ))}
              </div>
              <p className="text-sm text-zinc-400 leading-relaxed">
                {currentView.availableFeatureCount} of {currentView.featureSwitches.length} capabilities active.
              </p>
            </div>

            <div className={`${CARD_SURFACE} p-5 space-y-3`}>
              <div className="text-sm font-bold text-white">V8.3 Qualified Model Pair</div>
              <div className="space-y-2.5 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-400">Primary Solver</span>
                  <span className="font-semibold text-white">Qwen4 35B A3B</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-400">V2 Critic</span>
                  <span className="font-semibold text-white">DeepSeek V4.1</span>
                </div>
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.07]">
                  <span className="text-zinc-400">Est. / question</span>
                  <span className="font-space font-bold text-[#38bdf8] tabular-nums">
                    {formatCompactBigIntUsd(costDiffPreview.diff.candidateMicroUsd)}
                  </span>
                </div>
              </div>
            </div>
          </aside>
        </div>
      </div>
    );
  };

  // =========================================================================
  // VARIANT 3: MINIMALIST LEDGER — Zero Heavy Boxes, Crisp Hairlines
  // =========================================================================
  const renderLedgerVariant = () => (
    <div className="space-y-10">
      {/* Pure Typographic KPI Row — No heavy cards, clean vertical hairlines */}
      <section
        aria-label="Key AI status"
        className="border-y border-white/[0.09] py-6 grid grid-cols-2 lg:grid-cols-4 gap-6 lg:gap-0 lg:divide-x lg:divide-white/[0.08]"
      >
        <div className="lg:pr-6 space-y-1.5">
          <div className="text-sm font-medium text-zinc-400">AI Power</div>
          <div className="flex items-center gap-3">
            <span className={`text-2xl font-bold tracking-tight ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
              {externalBlocked ? 'Paused' : 'Live'}
            </span>
            {canTogglePower && (
              <button
                type="button"
                onClick={openPowerModal}
                className="text-sm font-semibold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
              >
                {externalBlocked ? 'Turn on' : 'Switch'}
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className="lg:px-6 text-left space-y-1.5 group cursor-pointer"
        >
          <div className="text-sm font-medium text-zinc-400">Monthly Budget</div>
          <div className="text-2xl font-bold font-space text-white tabular-nums group-hover:text-[#38bdf8] transition-colors">
            {overview.budget.policyConfigured ? formatSimpleDollars(overview.budget.globalCapMicroUsd) : '$0.00'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className="lg:px-6 text-left space-y-1.5 group cursor-pointer"
        >
          <div className="text-sm font-medium text-zinc-400">Active Models</div>
          <div className="text-2xl font-bold font-space text-white tabular-nums group-hover:text-[#38bdf8] transition-colors">
            {approvedEndpoints.length} active
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className="lg:pl-6 text-left space-y-1.5 group cursor-pointer"
        >
          <div className="text-sm font-medium text-zinc-400">Live Setup</div>
          <div className="text-2xl font-bold text-white group-hover:text-[#38bdf8] transition-colors">
            {overview.activeConfig.versionNumber !== null ? `Version ${overview.activeConfig.versionNumber}` : 'Local Only'}
          </div>
        </button>
      </section>

      {/* Single Combined Toolbar: Tabs (left) + Profile Select & Preview (right) */}
      <section className="space-y-6">
        <div className="border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4 pb-3">
          <div className="flex flex-wrap items-center gap-6">
            {(
              [
                { id: 'workflow', label: 'AI Workflow' },
                { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
                { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})` },
                { id: 'cost_diff', label: 'Cost Diff' },
              ] as const
            ).map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`text-base cursor-pointer transition-colors ${
                  subTab === tab.id ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-medium'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Select AI profile"
              value={selectedProfile}
              onChange={e => setSelectedProfile(e.target.value as AiProfileId)}
              className="rounded-lg border border-white/[0.14] bg-[#060609] px-3 py-1.5 text-sm font-semibold text-white cursor-pointer"
            >
              {AI_PROFILE_IDS.map(id => (
                <option key={id} value={id}>
                  {profileViews[id].label}
                </option>
              ))}
            </select>
            <button
              type="button"
              role="switch"
              aria-checked={simulateQualifiedPreview}
              onClick={() => setSimulateQualifiedPreview(prev => !prev)}
              className={`rounded-lg border px-3 py-1.5 text-sm font-semibold cursor-pointer transition-colors ${
                simulateQualifiedPreview
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-white/[0.12] bg-[#060609] text-zinc-300 hover:text-white'
              }`}
            >
              {simulateQualifiedPreview ? 'Preview: Active' : 'Preview Active'}
            </button>
          </div>
        </div>

        {subTab === 'workflow' && (
          <div className="divide-y divide-white/[0.08]">
            {WORKFLOW_STAGES.map(stage => {
              const stageFeatures = stage.featureIds
                .map(id => featureById.get(id))
                .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
              const onCount = stageFeatures.filter(f => f.effectiveStatus === 'available').length;
              const isOpen = openStageId === stage.id;
              return (
                <div key={stage.id}>
                  <button
                    type="button"
                    onClick={() => setOpenStageId(isOpen ? '' : stage.id)}
                    className="w-full py-4 px-2 text-left flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors cursor-pointer"
                  >
                    <div className="flex items-baseline gap-4 min-w-0">
                      <span className="font-space text-sm font-bold text-zinc-500 tabular-nums">0{stage.stepNumber}</span>
                      <div className="min-w-0">
                        <span className="text-[17px] font-bold text-white">{stage.title}</span>
                        <span className="hidden md:inline text-sm text-zinc-400 ml-3">{stage.goal}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className={`text-sm font-semibold tabular-nums ${onCount > 0 ? 'text-emerald-400' : 'text-zinc-500'}`}>
                        {onCount}/{stageFeatures.length}
                      </span>
                      {isOpen ? <ChevronUp className="w-4 h-4 text-white" /> : <ChevronDown className="w-4 h-4 text-zinc-500" />}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="pb-4 pl-10 pr-2 divide-y divide-white/[0.06]">
                      {stageFeatures.map(sw => {
                        const meta = getFeatureMeta(sw.featureId);
                        const isActive = sw.effectiveStatus === 'available';
                        return (
                          <div key={sw.featureId} className="py-3 flex items-center justify-between gap-4">
                            <div>
                              <div className="text-[15px] font-semibold text-zinc-100">{meta.title}</div>
                              <div className="text-sm text-zinc-400">{meta.summary}</div>
                            </div>
                            <span className={`text-sm font-semibold shrink-0 ${isActive ? 'text-emerald-400' : 'text-zinc-500'}`}>
                              {formatReasonLabel(sw.reasonCode)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {subTab === 'deciders' && renderDecidersList(true)}
        {subTab === 'candidates' && renderCandidatesList(true)}
        {subTab === 'cost_diff' && renderCostDiff(true)}
      </section>
    </div>
  );

  return (
    <div className="pb-14" data-testid="ai-studio-v83-policy-panel">
      {pageVariant === 'executive' && renderExecutiveVariant()}
      {pageVariant === 'command' && renderCommandVariant()}
      {pageVariant === 'ledger' && renderLedgerVariant()}

      {/* Clean Bottom Whole-Page Variant Chooser */}
      <div
        role="region"
        aria-label="Choose AI Studio layout variant"
        className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 max-w-[95vw] rounded-full border border-white/[0.16] bg-[#060609]/95 backdrop-blur-md px-3.5 py-2 shadow-[0_24px_60px_-10px_rgba(0,0,0,0.95)] flex flex-wrap items-center justify-center gap-1.5"
      >
        <span className="hidden md:inline-flex items-center gap-1.5 pl-2 pr-1 text-sm font-bold text-zinc-200">
          <Sparkles className="w-4 h-4 text-[#38bdf8]" aria-hidden="true" />
          <span>Layout</span>
        </span>
        {(
          [
            { id: 'executive', label: '1 · Executive' },
            { id: 'command', label: '2 · Command Bar' },
            { id: 'ledger', label: '3 · Minimalist Ledger' },
          ] as const
        ).map(opt => (
          <button
            key={opt.id}
            type="button"
            aria-pressed={pageVariant === opt.id}
            onClick={() => setPageVariant(opt.id)}
            className={`rounded-full px-4 py-1.5 text-sm font-bold transition-all cursor-pointer ${
              pageVariant === opt.id ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.08]'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Real Working AI Power Controls Modal */}
      {powerModalOpen && (
        <div role="dialog" aria-modal="true" aria-label="AI Power Controls" className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm" onClick={() => setPowerModalOpen(false)} aria-hidden="true" />
          <div className="relative z-10 w-full max-w-2xl rounded-2xl border border-white/[0.14] bg-[#060609] shadow-[0_32px_70px_-16px_rgba(0,0,0,0.95)] overflow-hidden">
            <div className="px-7 py-5 border-b border-white/[0.08] flex items-start justify-between gap-4">
              <div>
                <h3 className="text-xl font-bold text-white tracking-tight">AI Power Controls</h3>
                <p className="mt-1 text-sm text-zinc-400">
                  Turn core AI systems on or off immediately. Changes are logged automatically.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPowerModalOpen(false)}
                aria-label="Close AI Power Controls"
                className="w-9 h-9 rounded-full border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-7 space-y-5">
              {switchFeedback && (
                <div
                  role={switchFeedback.kind === 'error' ? 'alert' : 'status'}
                  className={`rounded-xl border px-4 py-3 text-sm font-semibold ${
                    switchFeedback.kind === 'error'
                      ? 'border-red-500/35 bg-red-500/10 text-red-200'
                      : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  }`}
                >
                  {switchFeedback.text}
                </div>
              )}

              <div className="divide-y divide-white/[0.08] rounded-xl border border-white/[0.09] bg-black/50">
                {overview.emergencyControls.map(ctrl => {
                  const copy = CONTROL_COPY[ctrl.controlKey] ?? {
                    title: humanizeId(ctrl.controlKey),
                    description: ctrl.reason,
                  };
                  const nextDisabled = !ctrl.disabled;
                  const allowed = nextDisabled ? canDisable : canReenable;
                  const isBusy = busySwitchKey === ctrl.controlKey;
                  return (
                    <div key={ctrl.controlKey} className="p-4.5 flex flex-wrap items-center justify-between gap-4">
                      <div className="space-y-0.5 max-w-md">
                        <div className="flex items-center gap-2">
                          <span className={`w-2 h-2 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`} />
                          <span className="text-base font-bold text-white">{copy.title}</span>
                        </div>
                        <p className="text-sm text-zinc-400 pl-4">{copy.description}</p>
                      </div>

                      {allowed ? (
                        <button
                          type="button"
                          disabled={busySwitchKey !== null}
                          onClick={() => void toggleEmergencyControl(ctrl.controlKey, nextDisabled)}
                          className={`rounded-full px-4 py-1.5 text-sm font-bold transition-colors disabled:opacity-50 cursor-pointer shrink-0 ${
                            nextDisabled
                              ? 'border border-red-500/40 bg-red-500/15 hover:bg-red-500/25 text-red-200'
                              : 'bg-white hover:bg-zinc-200 text-black'
                          }`}
                        >
                          {isBusy ? 'Saving...' : nextDisabled ? 'Turn Off' : 'Turn On'}
                        </button>
                      ) : (
                        <span className="text-sm text-zinc-500">Owner only</span>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="space-y-3">
                <label className="block text-sm font-semibold text-zinc-300">
                  Short note (audit log)
                  <input
                    type="text"
                    value={switchReason}
                    onChange={e => setSwitchReason(e.target.value)}
                    maxLength={200}
                    className="mt-1.5 w-full h-10 rounded-xl border border-white/[0.14] bg-black px-3.5 text-sm text-white focus:border-white/40"
                  />
                </label>

                {canReenable && (
                  <label className="inline-flex items-center gap-2.5 text-sm text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={stepUpChecked}
                      onChange={e => setStepUpChecked(e.target.checked)}
                      className="h-4 w-4 rounded border-white/25 bg-black accent-white"
                    />
                    <span>Confirm owner security check when turning switches back on</span>
                  </label>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
