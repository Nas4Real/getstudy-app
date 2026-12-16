'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  LayoutList,
  Lock,
  MessageSquare,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { ModelProviderBadge } from './ModelProviderIcon';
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
  type StudioCandidateModelCard,
  type StudioFeatureSwitchCard,
} from './aiStudioV83Helpers';
import type { DeciderPolicy } from '@/lib/ai/policy-compiler';

export type WorkflowUxVariant = 'pipeline' | 'flowmap' | 'board';

interface AiStudioWorkflowVariantsProps {
  readonly variant: WorkflowUxVariant;
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly activeRouting: {
    readonly routineTutorEndpointId: string | null;
    readonly routineTutorBackupEndpointId: string | null;
  } | null;
  readonly externalBlocked: boolean;
  readonly disabledControlsCount: number;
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
  readonly plainGoal: string;
  readonly icon: LucideIcon;
  readonly featureIds: readonly string[];
  readonly deciderIds: readonly string[];
}

const WORKFLOW_STAGES: readonly WorkflowStageDef[] = [
  {
    id: 'understand',
    stepNumber: 1,
    shortTitle: 'Understand',
    title: 'Understand the Request',
    plainGoal: 'Detects what the student wants, which subject applies, and keeps chat context clean.',
    icon: MessageSquare,
    featureIds: ['workspace.intent', 'context.compact', 'memory.extract'],
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    shortTitle: 'Read & Search',
    title: 'Read PDFs & Search Course Evidence',
    plainGoal: 'Extracts formulas or diagrams from PDFs and pulls the exact passages needed to ground the answer.',
    icon: BookOpen,
    featureIds: ['retrieval.query', 'document.ocr'],
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    shortTitle: 'Study & Solve',
    title: 'Explain, Quiz, or Solve Step-by-Step',
    plainGoal: 'Picks the right study prompt and AI model to explain concepts, give hints, or solve exercises.',
    icon: Cpu,
    featureIds: ['study.explain', 'study.hint', 'study.summary', 'study.quiz', 'study.solve', 'study.verify'],
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    shortTitle: 'Verify',
    title: 'Independent Scientific Verification',
    plainGoal: 'Cross-checks math, physics, diagrams, and proofs with an independent verifier before publishing.',
    icon: ShieldCheck,
    featureIds: ['verify.v2', 'verify.visual_fidelity', 'verify.v3'],
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
    shortTitle: 'Actions',
    title: 'Workspace Actions & Learning Progress',
    plainGoal: 'Drafts tasks, study sessions, exams, and flashcards for your one-click confirmation.',
    icon: Wrench,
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

const FEATURE_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  'retrieval.query': {
    title: 'Course Evidence Search',
    summary: 'Searches your indexed PDFs and notes to ground answers in your real course material.',
  },
  'document.ocr': {
    title: 'PDF & Diagram Reading',
    summary: 'Reads scanned pages, handwritten equations, tables, and graphs accurately.',
  },
  'verify.v2': {
    title: 'Independent Solution Check',
    summary: 'Checks every calculation, unit, and required step with a second, independent model family.',
  },
  'verify.visual_fidelity': {
    title: 'Visual Figure Check',
    summary: 'Confirms numbers, labels, and curves read from diagrams match the original image.',
  },
  'verify.v3': {
    title: 'Deep Proof Audit (V3)',
    summary: 'Escalates unusually hard or disputed proofs to a stronger scientific verifier.',
  },
  'context.compact': {
    title: 'Long Chat Compaction',
    summary: 'Compresses long conversations safely so answers stay focused and within budget.',
  },
  'workspace.intent': {
    title: 'Action Request Detection',
    summary: 'Spots when you ask the AI to organize tasks, sessions, exams, or flashcards.',
  },
  'workspace.create_task': {
    title: 'Propose New Tasks',
    summary: 'Drafts a task with due date and priority for you to confirm with one click.',
  },
  'workspace.refine_task': {
    title: 'Refine Existing Tasks',
    summary: 'Suggests cleaner titles, notes, or dates on existing tasks without silent edits.',
  },
  'workspace.decompose_task': {
    title: 'Break Down Big Tasks',
    summary: 'Splits large assignments into concrete smaller subtasks you can approve.',
  },
  'workspace.create_session': {
    title: 'Schedule Study Sessions',
    summary: 'Proposes revision blocks on your calendar around your classes and exams.',
  },
  'workspace.create_exam': {
    title: 'Add Upcoming Exams',
    summary: 'Drafts exam entries with subject, coefficient, and allowed materials.',
  },
  'workspace.create_flashcard': {
    title: 'Generate Flashcards',
    summary: 'Creates spaced-repetition flashcards with formulas directly from your study topic.',
  },
  'workspace.revision_plan': {
    title: 'Multi-Week Revision Plan',
    summary: 'Generates an adaptive countdown revision schedule across all subjects.',
  },
  'study.explain': {
    title: 'Concept Explanations',
    summary: 'Explains theorems and chapters clearly using your own course context.',
  },
  'study.hint': {
    title: 'Guided Exercise Hints',
    summary: 'Gives step-by-step hints so you solve exercises yourself without spoiling.',
  },
  'study.summary': {
    title: 'Chapter Summaries',
    summary: 'Condenses chapters into clean takeaways and key formula sheets.',
  },
  'study.quiz': {
    title: 'Practice Quizzes',
    summary: 'Builds quick multiple-choice and short-answer recall checks before exams.',
  },
  'study.solve': {
    title: 'Checked Step-by-Step Solver',
    summary: 'Solves STEM exercises with mandatory independent V2 verification.',
  },
  'study.verify': {
    title: 'Check My Work',
    summary: 'Audits your attempted solution line-by-line and pinpoints where a mistake happened.',
  },
  'memory.extract': {
    title: 'Study Style Preferences',
    summary: 'Remembers your preferred explanation style while honoring instant privacy resets.',
  },
  'learning.observe': {
    title: 'Mastery Progress Insights',
    summary: 'Tracks weak chapters from verified practice to guide what you review next.',
  },
};

const DECIDER_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: { title: 'Intent Classification', summary: 'Routes between concept explanation, solving, or workspace actions.' },
  scope: { title: 'Course & Document Scope', summary: 'Pins retrieval to the exact subject, chapter, and files.' },
  difficulty_risk: { title: 'Difficulty & Risk', summary: 'Escalates high-stakes STEM problems to stricter checks.' },
  skill: { title: 'Skill Selection', summary: 'Selects the specialized study prompt and formatting structure.' },
  model: { title: 'Model Routing', summary: 'Chooses the primary or backup model within the active budget.' },
  read_extract: { title: 'PDF Read & Extract', summary: 'Chooses fast text parsing vs multimodal page/diagram reading.' },
  retrieve: { title: 'Evidence Retrieval', summary: 'Selects the highest-signal course passages and equations.' },
  rerank_recover: { title: 'Rerank & Recovery', summary: 'Recovers missed citations if initial evidence looks incomplete.' },
  verify: { title: 'Scientific Verification', summary: 'Checks calculations, units, and proof obligations before publishing.' },
  repair: { title: 'Answer Repair', summary: 'Fixes flagged errors in a bounded retry before showing the answer.' },
  memory_extract_use: { title: 'Memory Policy', summary: 'Applies saved preferences while honoring privacy revocations.' },
  tools: { title: 'Workspace Action Tools', summary: 'Converts natural requests into explicit confirmation drafts.' },
  long_job: { title: 'Long-Running Jobs', summary: 'Sends heavy multi-step problems to durable background workers.' },
};

const CARD_SURFACE =
  'bg-[#060609] border border-white/[0.09] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)]';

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
  return FEATURE_META[id] ?? { title: humanizeId(id), summary: 'Controlled by the active AI Studio policy profile.' };
}

function getDeciderMeta(id: string) {
  return DECIDER_META[id] ?? { title: humanizeId(id), summary: 'Automated routing gate for this workflow step.' };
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
      return humanizeId(controlKey);
  }
}

function formatReasonLabel(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Active';
    case 'emergency_stopped':
      return 'Paused by safety switch';
    case 'unqualified':
      return 'Pending qualification';
    case 'unimplemented':
      return 'Planned';
    case 'blocked_dependency':
      return 'Waiting on earlier step';
    case 'not_entitled':
      return 'Not in this profile';
    case 'budget_blocked':
      return 'Budget cap reached';
    case 'stale_policy':
      return 'Needs refresh';
    case 'disabled_by_scope':
      return 'Disabled by scope';
    case 'invalid_limits':
      return 'Limit check failed';
    default:
      return humanizeId(reasonCode);
  }
}

function explainLockReason(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Enabled and ready to run in this profile.';
    case 'emergency_stopped':
      return 'External AI Models are switched off in Safety & Audit. Turn them on there when you want live responses.';
    case 'unqualified':
      return 'Built and tested locally, held off until qualified. Toggle "Preview unlocked" above to see the active workflow.';
    case 'unimplemented':
      return 'Deferred by design until real usage shows it is needed.';
    case 'blocked_dependency':
      return 'Stays paused automatically until its prerequisite steps earlier in the workflow are active.';
    case 'not_entitled':
      return 'Excluded from this lighter profile to keep answers fast and low-cost.';
    default:
      return 'Held off by the active safety policy.';
  }
}

type DrawerTarget =
  | { readonly kind: 'feature'; readonly item: StudioFeatureSwitchCard; readonly stage: WorkflowStageDef }
  | { readonly kind: 'decider'; readonly item: DeciderPolicy; readonly stage: WorkflowStageDef }
  | { readonly kind: 'candidate'; readonly item: StudioCandidateModelCard }
  | null;

export function AiStudioWorkflowVariants({
  variant,
  overview,
  revisions,
  activeRouting,
  externalBlocked,
  disabledControlsCount,
  onNavigate,
}: AiStudioWorkflowVariantsProps) {
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subTab, setSubTab] = useState<StudioSubTab>('workflow');
  const [selectedStageId, setSelectedStageId] = useState<string>(WORKFLOW_STAGES[0].id);
  const [expandedFeatureId, setExpandedFeatureId] = useState<string | null>(null);
  const [expandedDeciderId, setExpandedDeciderId] = useState<string | null>(null);
  const [expandedBoardId, setExpandedBoardId] = useState<string | null>(null);
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget>(null);
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);

  useEffect(() => {
    if (!drawerTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerTarget(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerTarget]);

  const approvedEndpoints = overview.endpoints.filter(e => e.approvalStatus === 'approved');

  const profileViews = useMemo(() => {
    const previewGraph = simulateQualifiedPreview ? buildSimulatedQualifiedV83Graph() : undefined;
    const map = {} as Record<AiProfileId, ReturnType<typeof buildStudioV83ProfileView>>;
    for (const profileId of AI_PROFILE_IDS) {
      map[profileId] = buildStudioV83ProfileView({
        profileId,
        nowIsoUtc: overview.fetchedAtUtc,
        graph: previewGraph,
        emergencyStopped: externalBlocked,
        allowPilotOnly: simulateQualifiedPreview,
      });
    }
    return map;
  }, [overview.fetchedAtUtc, externalBlocked, simulateQualifiedPreview]);

  const currentView = profileViews[selectedProfile];
  const leanBaselineView = profileViews.lean;

  const featureById = useMemo(
    () => new Map(currentView.featureSwitches.map(sw => [sw.featureId, sw] as const)),
    [currentView.featureSwitches],
  );
  const deciderById = useMemo(
    () => new Map<string, DeciderPolicy>(currentView.deciders.map(d => [d.deciderId, d] as const)),
    [currentView.deciders],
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

  const selectedStage = WORKFLOW_STAGES.find(s => s.id === selectedStageId) ?? WORKFLOW_STAGES[0];

  // Shared Top 4 Executive Status Cards (Big, clear, zero truncation)
  const renderExecutiveCards = () => (
    <section aria-label="Key AI status" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
      <button
        type="button"
        onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
        className={`${CARD_SURFACE} p-6 text-left hover:border-sky-500/45 hover:bg-sky-500/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[15px] font-semibold text-zinc-300">Active Release</span>
          <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
        </div>
        <div className="text-2xl xl:text-[28px] font-extrabold text-white tracking-tight whitespace-nowrap">
          {overview.activeConfig.versionNumber !== null ? `v${overview.activeConfig.versionNumber}` : 'Local Only'}
        </div>
        <div className="text-sm sm:text-[15px] font-medium text-zinc-400">
          {activeRouting?.routineTutorEndpointId
            ? activeRouting.routineTutorEndpointId
            : `${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`}
        </div>
      </button>

      <button
        type="button"
        onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
        className={`${CARD_SURFACE} p-6 text-left hover:border-white/30 hover:bg-white/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[15px] font-semibold text-zinc-300">Monthly Cap</span>
          <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
        </div>
        <div className="text-2xl xl:text-[28px] font-extrabold font-space text-white tracking-tight tabular-nums whitespace-nowrap">
          {overview.budget.policyConfigured ? formatMicroUsd(overview.budget.globalCapMicroUsd) : '$0.00'}
        </div>
        <div className="text-sm font-medium text-zinc-400 tabular-nums leading-snug">
          {overview.budget.policyConfigured
            ? `Exposure: ${formatMicroUsd(overview.budget.totalExposureMicroUsd)}`
            : 'Not configured ($0.000000)'}
        </div>
      </button>

      <button
        type="button"
        onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
        className={`${CARD_SURFACE} p-6 text-left hover:border-white/30 hover:bg-white/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[15px] font-semibold text-zinc-300">Approved Models</span>
          <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
        </div>
        <div className="flex items-center gap-3 min-w-0">
          <ModelProviderBadge
            provider={approvedEndpoints[0]?.provider ?? overview.endpoints[0]?.provider}
            modelRevision={approvedEndpoints[0]?.modelRevision ?? overview.endpoints[0]?.modelRevision}
          />
          <span className="text-2xl xl:text-[28px] font-extrabold font-space text-white tracking-tight tabular-nums whitespace-nowrap">
            {approvedEndpoints.length} active
          </span>
        </div>
        <div className="text-sm sm:text-[15px] font-medium text-zinc-400 tabular-nums">
          {overview.endpoints.length} total registered
        </div>
      </button>

      <button
        type="button"
        onClick={() => onNavigate('safety')}
        className={`${CARD_SURFACE} p-6 text-left hover:border-red-500/45 hover:bg-red-500/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-3.5 min-w-0`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[15px] font-semibold text-zinc-300">Safety Status</span>
          <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
        </div>
        <div className={`text-2xl xl:text-[28px] font-extrabold tracking-tight whitespace-nowrap ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
          {externalBlocked ? 'Paused' : 'Live'}
        </div>
        <div className="text-sm sm:text-[15px] font-medium text-zinc-400">
          {externalBlocked ? 'Kill Switch Active' : 'All switches enabled'}
        </div>
      </button>
    </section>
  );

  // Shared Profile Selector + Preview Unlocked Toggle
  const renderProfileToolbar = (heading: string, subtitle: string) => (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <h2 className="text-2xl sm:text-[28px] font-extrabold text-white tracking-[-0.025em] [text-wrap:balance]">
            {heading}
          </h2>
          <p className="text-base text-zinc-300 leading-relaxed [text-wrap:pretty]">{subtitle}</p>
        </div>

        <label className="inline-flex items-center gap-3 rounded-full border border-white/[0.14] bg-[#060609] px-5 py-2.5 text-[15px] font-bold text-zinc-200 hover:text-white hover:border-white/30 transition-colors cursor-pointer select-none">
          <input
            type="checkbox"
            checked={simulateQualifiedPreview}
            onChange={e => setSimulateQualifiedPreview(e.target.checked)}
            className="h-4 w-4 rounded border-white/25 bg-black accent-white cursor-pointer"
          />
          <span>Preview unlocked</span>
        </label>
      </div>

      <div role="group" aria-label="AI profiles" className="flex flex-wrap items-center gap-2.5">
        {AI_PROFILE_IDS.map(profileId => {
          const view = profileViews[profileId];
          const active = selectedProfile === profileId;
          return (
            <button
              key={profileId}
              type="button"
              aria-pressed={active}
              onClick={() => {
                setSelectedProfile(profileId);
                setExpandedFeatureId(null);
                setDrawerTarget(null);
              }}
              className={`rounded-full px-5 py-2.5 text-[15px] sm:text-base font-bold transition-all cursor-pointer flex items-center gap-2.5 ${
                active
                  ? 'bg-white text-black shadow-sm'
                  : 'bg-[#060609] border border-white/[0.12] text-zinc-200 hover:border-white/30 hover:text-white'
              }`}
            >
              <span>{view.label}</span>
              <span
                className={`text-sm tabular-nums ${
                  active ? 'text-zinc-600' : view.availableFeatureCount > 0 ? 'text-emerald-400' : 'text-zinc-500'
                }`}
              >
                {view.availableFeatureCount}/{view.featureSwitches.length}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );

  // Shared Secondary Views (Deciders / 2026 Candidates / Cost Diff) — zero hover jitter, click-to-expand inline
  const renderSharedSubTabs = () => (
    <div className="border-b border-white/[0.09] flex flex-wrap items-center gap-x-8 gap-y-2">
      {(
        [
          { id: 'workflow', label: 'AI Workflow (5 Steps)' },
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
            className={`relative pb-3.5 text-[17px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              active ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
            }`}
          >
            <span>{tab.label}</span>
            <span
              className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full bg-white transition-opacity ${
                active ? 'opacity-100' : 'opacity-0'
              }`}
            />
          </button>
        );
      })}
    </div>
  );

  const renderDecidersAccordion = () => (
    <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-deciders-grid">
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
              className="w-full px-7 py-5 text-left flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.03] transition-colors cursor-pointer"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-[17px] sm:text-lg font-bold text-white">{meta.title}</span>
                  {stage && (
                    <span className="rounded-full border border-white/[0.10] bg-white/[0.04] px-3 py-0.5 text-sm font-semibold text-zinc-300">
                      Step {stage.stepNumber} · {stage.shortTitle}
                    </span>
                  )}
                </div>
                <p className="text-[15px] text-zinc-400">{meta.summary}</p>
              </div>
              <div className="flex items-center gap-4 shrink-0">
                <span className={`inline-flex items-center gap-2 text-[15px] font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                  <span className={`w-2.5 h-2.5 rounded-full ${d.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                  <span>{d.enabled ? 'Active' : 'Off'}</span>
                </span>
                {isOpen ? <ChevronUp className="w-5 h-5 text-zinc-400" /> : <ChevronDown className="w-5 h-5 text-zinc-400" />}
              </div>
            </button>
            {isOpen && (
              <div className="px-7 pb-6 pt-1 bg-black/40 border-t border-white/[0.06] grid sm:grid-cols-3 gap-5 text-[15px]">
                <div>
                  <div className="text-zinc-400">Confidence Threshold</div>
                  <div className="mt-1 text-xl font-bold font-space text-white tabular-nums">{d.threshold.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-zinc-400">Max Escalations</div>
                  <div className="mt-1 text-xl font-bold font-space text-white tabular-nums">{d.maxEscalations}</div>
                </div>
                <div>
                  <div className="text-zinc-400">Mode &amp; Key</div>
                  <div className="mt-1 font-mono text-sm text-zinc-200">{d.mode} · {d.deciderId}</div>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderCandidatesList = () => (
    <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-candidates-list">
      {currentView.candidateModels.map(m => (
        <div key={m.templateId} className="px-7 py-6 flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0 max-w-2xl">
            <div className="text-lg font-bold text-white">{m.label}</div>
            <div className="text-[15px] text-zinc-300">
              {m.provider} · {humanizeId(m.role)} ·{' '}
              <span className="font-mono text-sm text-zinc-400 break-all">{m.modelRevision}</span>
            </div>
            {m.blockingReasons.length > 0 && (
              <div className="text-[15px] text-amber-300 pt-1">
                Locked because: {m.blockingReasons.join(' · ')}
              </div>
            )}
          </div>
          <span
            className={`inline-flex items-center gap-2 rounded-full border px-4 py-1.5 text-[15px] font-bold shrink-0 ${
              m.selectable
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-400/35 bg-amber-400/10 text-amber-300'
            }`}
          >
            {m.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
            <span>{m.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
          </span>
        </div>
      ))}
    </div>
  );

  const renderCostDiff = () => (
    <div className="space-y-6" data-testid="v83-cost-diff-preview">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xl font-bold text-white">
            Estimated Cost Per Question ({leanBaselineView.label} → {currentView.label})
          </div>
          <p className="text-[15px] text-zinc-400">
            Exact micro-USD calculation across active workflow steps, with provider funding fees shown separately.
          </p>
        </div>
        <div className="inline-flex items-center rounded-full border border-white/[0.14] bg-[#060609] p-1 gap-1">
          {([550, 800] as const).map(bps => (
            <button
              key={bps}
              type="button"
              aria-pressed={fundingFeeBps === bps}
              onClick={() => setFundingFeeBps(bps)}
              className={`rounded-full px-5 py-2 text-[15px] font-bold tabular-nums transition-colors cursor-pointer ${
                fundingFeeBps === bps ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              {(bps / 100).toFixed(1)}% fee
            </button>
          ))}
        </div>
      </div>

      <div className={`${CARD_SURFACE} divide-y divide-white/[0.08]`}>
        <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-lg font-bold text-white">Baseline Usage (Lean)</div>
            <div className="text-[15px] text-zinc-400 tabular-nums">
              Provider funding fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold font-space text-white tabular-nums">
            {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
          </div>
        </div>

        <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-lg font-bold text-white">{currentView.label}</div>
            <div className="text-[15px] text-zinc-400 tabular-nums">
              Total cash outflow: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold font-space text-white tabular-nums">
            {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
          </div>
        </div>

        <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-lg font-bold text-white">Net Difference</div>
            <div className="text-[15px] text-zinc-400 tabular-nums">
              +{costDiffPreview.diff.addedLeafIds.length} stages added · −{costDiffPreview.diff.removedLeafIds.length} removed
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-extrabold font-space text-[#38bdf8] tabular-nums">
            {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
            {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
          </div>
        </div>
      </div>
    </div>
  );

  // Shared Safety Switches compact footer strip
  const renderSafetyFooter = () => (
    <section aria-labelledby="overview-safety-strip" className={`${CARD_SURFACE} overflow-hidden`}>
      <div className="px-7 py-5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <ShieldAlert className={`w-6 h-6 ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`} />
          <div>
            <h2 id="overview-safety-strip" className="text-xl font-bold text-white">
              Safety Switches
            </h2>
            <p className="text-[15px] text-zinc-400">
              {disabledControlsCount > 0
                ? `${disabledControlsCount} switch paused — external AI traffic is safely blocked.`
                : 'All safety switches are currently enabled.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('safety')}
          className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-[15px] font-bold text-black transition-all active:scale-95 cursor-pointer"
        >
          Manage Switches
        </button>
      </div>
      <div className="grid md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-white/[0.08]">
        {overview.emergencyControls.map(ctrl => (
          <div key={ctrl.controlKey} className="px-7 py-5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-base font-bold text-white">{humanControlTitle(ctrl.controlKey)}</span>
              <span className={`text-sm font-bold ${ctrl.disabled ? 'text-red-400' : 'text-emerald-400'}`}>
                {ctrl.disabled ? 'PAUSED' : 'ON'}
              </span>
            </div>
            <p className="text-[15px] text-zinc-400 leading-relaxed">{ctrl.reason}</p>
          </div>
        ))}
      </div>
    </section>
  );

  // =========================================================================
  // VARIANT 1: PIPELINE FLOW — 5-Step Interactive Journey + Click-In-Place Accordion
  // =========================================================================
  if (variant === 'pipeline') {
    const stageFeatures = selectedStage.featureIds
      .map(id => featureById.get(id))
      .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
    const stageDeciders = selectedStage.deciderIds
      .map(id => deciderById.get(id))
      .filter((x): x is DeciderPolicy => Boolean(x));

    return (
      <div className="space-y-12" data-testid="ai-studio-v83-policy-panel">
        {renderExecutiveCards()}

        <section className="space-y-7">
          {renderProfileToolbar(
            'How GetStudy AI Processes Every Question',
            'Follow the 5 steps from left to right. Click any step to inspect only its features — click any feature to expand its details in place.',
          )}

          {renderSharedSubTabs()}

          {subTab === 'workflow' && (
            <div className="space-y-7">
              {/* 5-Step Visual Pipeline Stepper */}
              <div
                role="tablist"
                aria-label="AI workflow steps"
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3"
              >
                {WORKFLOW_STAGES.map((stage, idx) => {
                  const Icon = stage.icon;
                  const active = stage.id === selectedStage.id;
                  const stageSws = stage.featureIds
                    .map(id => featureById.get(id))
                    .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
                  const onCount = stageSws.filter(s => s.effectiveStatus === 'available').length;
                  return (
                    <button
                      key={stage.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setSelectedStageId(stage.id);
                        setExpandedFeatureId(null);
                      }}
                      className={`relative rounded-2xl border p-5 text-left transition-all cursor-pointer flex flex-col justify-between gap-4 ${
                        active
                          ? 'border-[#38bdf8] bg-sky-500/[0.08] text-white shadow-[0_12px_32px_-12px_rgba(56,189,248,0.35)]'
                          : 'border-white/[0.09] bg-[#060609] text-zinc-300 hover:border-white/25 hover:text-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-sm font-extrabold font-space ${
                            active ? 'bg-[#38bdf8] text-black' : 'bg-white/[0.08] text-zinc-200'
                          }`}
                        >
                          {stage.stepNumber}
                        </span>
                        <Icon className={`w-5 h-5 ${active ? 'text-[#38bdf8]' : 'text-zinc-500'}`} aria-hidden="true" />
                      </div>
                      <div>
                        <div className="text-[17px] font-bold tracking-tight">{stage.shortTitle}</div>
                        <div className="mt-1 text-sm font-semibold tabular-nums text-zinc-400">
                          <span className={onCount > 0 ? 'text-emerald-400' : 'text-zinc-400'}>{onCount} active</span>
                          <span> · {stageSws.length} total</span>
                        </div>
                      </div>
                      {idx < WORKFLOW_STAGES.length - 1 && (
                        <ArrowRight
                          className="hidden lg:block absolute -right-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500 z-10 bg-black rounded-full"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Focused Stage Detail Box — ONLY the selected step's features & deciders */}
              <div className={`${CARD_SURFACE} overflow-hidden`}>
                <div className="px-7 py-6 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-sm font-bold text-[#38bdf8]">
                      Step {selectedStage.stepNumber} of 5 · {currentView.label}
                    </div>
                    <h3 className="text-2xl font-extrabold text-white tracking-tight">{selectedStage.title}</h3>
                    <p className="text-base text-zinc-300 max-w-3xl leading-relaxed">{selectedStage.plainGoal}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={selectedStage.stepNumber === 1}
                      onClick={() => setSelectedStageId(WORKFLOW_STAGES[selectedStage.stepNumber - 2].id)}
                      className="rounded-full border border-white/[0.14] px-4 py-2 text-sm font-bold text-zinc-200 hover:bg-white/[0.06] disabled:opacity-35 cursor-pointer"
                    >
                      ← Previous
                    </button>
                    <button
                      type="button"
                      disabled={selectedStage.stepNumber === WORKFLOW_STAGES.length}
                      onClick={() => setSelectedStageId(WORKFLOW_STAGES[selectedStage.stepNumber].id)}
                      className="rounded-full bg-white text-black px-5 py-2 text-sm font-bold hover:bg-zinc-200 disabled:opacity-35 cursor-pointer"
                    >
                      Next Step →
                    </button>
                  </div>
                </div>

                {/* Click-in-place feature accordion rows */}
                <div className="divide-y divide-white/[0.07]" data-testid="v83-feature-switches-grid">
                  {stageFeatures.map(sw => {
                    const meta = getFeatureMeta(sw.featureId);
                    const isOpen = expandedFeatureId === sw.featureId;
                    const isActive = sw.effectiveStatus === 'available';
                    return (
                      <div key={sw.featureId}>
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedFeatureId(isOpen ? null : sw.featureId)}
                          className={`w-full px-7 py-5 text-left flex flex-wrap items-center justify-between gap-4 transition-colors cursor-pointer ${
                            isOpen ? 'bg-white/[0.05]' : 'hover:bg-white/[0.03]'
                          }`}
                        >
                          <div className="space-y-1 min-w-0 max-w-2xl">
                            <div className="flex items-center gap-3">
                              <span
                                className={`w-2.5 h-2.5 rounded-full shrink-0 ${isActive ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                                aria-hidden="true"
                              />
                              <span className="text-lg font-bold text-white">{meta.title}</span>
                            </div>
                            <p className="text-[15px] text-zinc-400 pl-5">{meta.summary}</p>
                          </div>

                          <div className="flex items-center gap-3.5 shrink-0">
                            <span className={`text-[15px] font-bold ${isActive ? 'text-emerald-400' : 'text-zinc-400'}`}>
                              {formatReasonLabel(sw.reasonCode)}
                            </span>
                            {isOpen ? (
                              <ChevronUp className="w-5 h-5 text-white" />
                            ) : (
                              <ChevronDown className="w-5 h-5 text-zinc-400" />
                            )}
                          </div>
                        </button>

                        {isOpen && (
                          <div className="px-7 pb-6 pt-4 pl-12 bg-black/50 border-t border-white/[0.06] space-y-3">
                            <p className="text-base text-zinc-200 leading-relaxed max-w-3xl">
                              <strong className="text-white">Why this state:</strong> {explainLockReason(sw.reasonCode)}
                            </p>
                            {sw.blockingDependencies.length > 0 && (
                              <p className="text-[15px] font-semibold text-amber-300">
                                Depends on earlier step:{' '}
                                {sw.blockingDependencies.map(id => getFeatureMeta(id).title).join(' + ')}
                              </p>
                            )}
                            <div className="text-sm text-zinc-500 font-mono">Policy ID: {sw.featureId}</div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Automated Routers/Deciders powering THIS step */}
                <div className="px-7 py-5 bg-black/40 border-t border-white/[0.08] flex flex-wrap items-center gap-3">
                  <span className="text-sm font-bold text-zinc-400 mr-1">Automated routers in Step {selectedStage.stepNumber}:</span>
                  {stageDeciders.map(d => (
                    <span
                      key={d.deciderId}
                      className="inline-flex items-center gap-2 rounded-full border border-white/[0.10] bg-[#060609] px-3.5 py-1.5 text-sm font-semibold text-zinc-200"
                    >
                      <span className={`w-2 h-2 rounded-full ${d.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                      <span>{getDeciderMeta(d.deciderId).title}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {subTab === 'deciders' && renderDecidersAccordion()}
          {subTab === 'candidates' && renderCandidatesList()}
          {subTab === 'cost_diff' && renderCostDiff()}
        </section>

        {renderSafetyFooter()}
      </div>
    );
  }

  // =========================================================================
  // VARIANT 2: FLOW MAP — Connected Vertical Journey + Click Slide-Over Sheet
  // =========================================================================
  if (variant === 'flowmap') {
    return (
      <div className="space-y-12" data-testid="ai-studio-v83-policy-panel">
        {renderExecutiveCards()}

        <section className="space-y-7">
          {renderProfileToolbar(
            'End-to-End AI Journey Map',
            'See the entire AI lifecycle top-to-bottom in one glance. Click any pill to open a focused detail sheet — zero hover jumping.',
          )}

          {renderSharedSubTabs()}

          {subTab === 'workflow' && (
            <div className="relative pl-6 sm:pl-10 space-y-6 before:absolute before:left-3 sm:before:left-5 before:top-6 before:bottom-6 before:w-[2px] before:bg-white/[0.10]">
              {WORKFLOW_STAGES.map(stage => {
                const stageSws = stage.featureIds
                  .map(id => featureById.get(id))
                  .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
                const stageDecs = stage.deciderIds
                  .map(id => deciderById.get(id))
                  .filter((x): x is DeciderPolicy => Boolean(x));
                const onCount = stageSws.filter(s => s.effectiveStatus === 'available').length;

                return (
                  <div key={stage.id} className="relative">
                    <span
                      className={`absolute -left-[25px] sm:-left-[37px] top-7 w-7 h-7 rounded-full border-2 flex items-center justify-center text-sm font-extrabold font-space ${
                        onCount > 0
                          ? 'border-emerald-400 bg-black text-emerald-300'
                          : 'border-white/25 bg-black text-zinc-200'
                      }`}
                    >
                      {stage.stepNumber}
                    </span>

                    <div className={`${CARD_SURFACE} p-7 space-y-5`}>
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="space-y-1.5">
                          <h3 className="text-xl sm:text-2xl font-extrabold text-white tracking-tight">
                            {stage.title}
                          </h3>
                          <p className="text-base text-zinc-300 leading-relaxed max-w-3xl">{stage.plainGoal}</p>
                        </div>
                        <span className="rounded-full border border-white/[0.12] bg-black px-4 py-1.5 text-sm font-bold tabular-nums text-zinc-200 shrink-0">
                          {onCount} / {stageSws.length} active
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-2.5">
                        {stageSws.map(sw => {
                          const meta = getFeatureMeta(sw.featureId);
                          const isActive = sw.effectiveStatus === 'available';
                          return (
                            <button
                              key={sw.featureId}
                              type="button"
                              onClick={() => setDrawerTarget({ kind: 'feature', item: sw, stage })}
                              className={`inline-flex items-center gap-2.5 rounded-xl border px-4 py-2.5 text-[15px] font-bold transition-all cursor-pointer ${
                                isActive
                                  ? 'border-emerald-500/35 bg-emerald-500/[0.08] text-emerald-200 hover:border-emerald-400'
                                  : 'border-white/[0.10] bg-black/70 text-zinc-200 hover:border-[#38bdf8]/60 hover:text-white'
                              }`}
                            >
                              <span className={`w-2 h-2 rounded-full ${isActive ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
                              <span>{meta.title}</span>
                              <ChevronRight className="w-4 h-4 text-zinc-500" />
                            </button>
                          );
                        })}
                      </div>

                      <div className="pt-4 border-t border-white/[0.07] flex flex-wrap items-center gap-2.5 text-sm text-zinc-400">
                        <span className="font-semibold text-zinc-400">Smart routers:</span>
                        {stageDecs.map(d => (
                          <button
                            key={d.deciderId}
                            type="button"
                            onClick={() => setDrawerTarget({ kind: 'decider', item: d, stage })}
                            className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.08] px-3 py-1 text-sm font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                          >
                            <span>{getDeciderMeta(d.deciderId).title}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {subTab === 'deciders' && renderDecidersAccordion()}
          {subTab === 'candidates' && renderCandidatesList()}
          {subTab === 'cost_diff' && renderCostDiff()}
        </section>

        {renderSafetyFooter()}

        {/* Click-Only Focused Right Slide-Over Sheet */}
        {drawerTarget && (
          <div role="dialog" aria-modal="true" aria-label="Workflow item details" className="fixed inset-0 z-50 flex justify-end">
            <div className="fixed inset-0 bg-black/75 backdrop-blur-sm" onClick={() => setDrawerTarget(null)} aria-hidden="true" />
            <div className="relative z-10 w-full max-w-lg h-full bg-[#060609] border-l border-white/[0.12] p-8 flex flex-col justify-between overflow-y-auto shadow-[0_0_60px_rgba(0,0,0,0.95)]">
              <div className="space-y-6">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="text-sm font-bold text-[#38bdf8]">
                      {drawerTarget.kind === 'candidate'
                        ? 'Verified Model Candidate'
                        : `Step ${drawerTarget.stage.stepNumber} · ${drawerTarget.stage.shortTitle}`}
                    </div>
                    <h3 className="mt-1 text-2xl font-extrabold text-white tracking-tight">
                      {drawerTarget.kind === 'feature'
                        ? getFeatureMeta(drawerTarget.item.featureId).title
                        : drawerTarget.kind === 'decider'
                        ? getDeciderMeta(drawerTarget.item.deciderId).title
                        : drawerTarget.item.label}
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDrawerTarget(null)}
                    aria-label="Close detail sheet"
                    className="w-10 h-10 rounded-full border border-white/[0.14] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer shrink-0"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {drawerTarget.kind === 'feature' && (
                  <div className="space-y-5">
                    <p className="text-[17px] text-zinc-200 leading-7">
                      {getFeatureMeta(drawerTarget.item.featureId).summary}
                    </p>
                    <div className="rounded-2xl border border-white/[0.10] bg-black p-5 space-y-2">
                      <div className="text-sm font-bold text-zinc-400">Current State</div>
                      <div className={`text-xl font-extrabold ${drawerTarget.item.effectiveStatus === 'available' ? 'text-emerald-400' : 'text-zinc-200'}`}>
                        {formatReasonLabel(drawerTarget.item.reasonCode)}
                      </div>
                      <p className="text-[15px] text-zinc-300 leading-relaxed pt-1">
                        {explainLockReason(drawerTarget.item.reasonCode)}
                      </p>
                    </div>
                    {drawerTarget.item.blockingDependencies.length > 0 && (
                      <div className="rounded-2xl border border-amber-400/30 bg-amber-400/[0.06] p-5 space-y-1.5">
                        <div className="text-sm font-bold text-amber-300">Required Earlier Steps</div>
                        <p className="text-base font-semibold text-amber-100">
                          {drawerTarget.item.blockingDependencies.map(id => getFeatureMeta(id).title).join(' → ')}
                        </p>
                      </div>
                    )}
                    <div className="pt-4 border-t border-white/[0.08] flex items-center justify-between text-sm text-zinc-400">
                      <span>Policy Key</span>
                      <span className="font-mono text-zinc-200">{drawerTarget.item.featureId}</span>
                    </div>
                  </div>
                )}

                {drawerTarget.kind === 'decider' && (
                  <div className="space-y-5">
                    <p className="text-[17px] text-zinc-200 leading-7">
                      {getDeciderMeta(drawerTarget.item.deciderId).summary}
                    </p>
                    <div className="grid grid-cols-2 gap-4">
                      <div className="rounded-2xl border border-white/[0.10] bg-black p-5">
                        <div className="text-sm text-zinc-400">Threshold</div>
                        <div className="mt-1 text-2xl font-extrabold font-space text-white tabular-nums">
                          {drawerTarget.item.threshold.toFixed(2)}
                        </div>
                      </div>
                      <div className="rounded-2xl border border-white/[0.10] bg-black p-5">
                        <div className="text-sm text-zinc-400">Max Escalations</div>
                        <div className="mt-1 text-2xl font-extrabold font-space text-white tabular-nums">
                          {drawerTarget.item.maxEscalations}
                        </div>
                      </div>
                    </div>
                    <div className="pt-4 border-t border-white/[0.08] flex items-center justify-between text-sm text-zinc-400">
                      <span>Router Key</span>
                      <span className="font-mono text-zinc-200">{drawerTarget.item.deciderId}</span>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setDrawerTarget(null)}
                className="mt-8 w-full rounded-full bg-white hover:bg-zinc-200 py-3 text-base font-bold text-black cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // VARIANT 3: CANVAS BOARD — Self-Explanatory Capability Cards (Zero Hunting!)
  // =========================================================================
  return (
    <div className="space-y-12" data-testid="ai-studio-v83-policy-panel">
      {renderExecutiveCards()}

      <section className="space-y-7">
        {renderProfileToolbar(
          'AI Capabilities by Stage',
          'Every capability explains itself right on the card — no hovering or side panels needed. Expand "Tech details" only when you want raw keys.',
        )}

        {renderSharedSubTabs()}

        {subTab === 'workflow' && (
          <div className="space-y-10">
            {WORKFLOW_STAGES.map(stage => {
              const stageSws = stage.featureIds
                .map(id => featureById.get(id))
                .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
              const onCount = stageSws.filter(s => s.effectiveStatus === 'available').length;
              return (
                <div key={stage.id} className="space-y-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-3">
                    <div className="flex items-baseline gap-3">
                      <span className="text-sm font-extrabold font-space text-[#38bdf8]">
                        STEP {stage.stepNumber}
                      </span>
                      <h3 className="text-xl sm:text-2xl font-extrabold text-white tracking-tight">
                        {stage.title}
                      </h3>
                    </div>
                    <span className="text-[15px] font-semibold text-zinc-400 tabular-nums">
                      {onCount} of {stageSws.length} active
                    </span>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4">
                    {stageSws.map(sw => {
                      const meta = getFeatureMeta(sw.featureId);
                      const isActive = sw.effectiveStatus === 'available';
                      const showTech = expandedBoardId === sw.featureId;
                      return (
                        <div key={sw.featureId} className={`${CARD_SURFACE} p-6 flex flex-col justify-between gap-4`}>
                          <div className="space-y-2">
                            <div className="flex items-start justify-between gap-3">
                              <div className="text-lg font-bold text-white leading-snug">{meta.title}</div>
                              <span
                                className={`inline-flex items-center gap-1.5 text-sm font-bold shrink-0 ${
                                  isActive ? 'text-emerald-400' : 'text-zinc-400'
                                }`}
                              >
                                {isActive ? (
                                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                                ) : (
                                  <Lock className="w-4 h-4 text-zinc-500" />
                                )}
                                <span>{formatReasonLabel(sw.reasonCode)}</span>
                              </span>
                            </div>
                            <p className="text-[15px] text-zinc-300 leading-relaxed">{meta.summary}</p>
                          </div>

                          <div className="pt-3 border-t border-white/[0.07] space-y-2.5">
                            <button
                              type="button"
                              onClick={() => setExpandedBoardId(showTech ? null : sw.featureId)}
                              className="inline-flex items-center gap-1.5 text-sm font-bold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
                            >
                              <LayoutList className="w-4 h-4" />
                              <span>{showTech ? 'Hide technical details' : 'Technical details'}</span>
                            </button>
                            {showTech && (
                              <div className="space-y-1.5 text-sm text-zinc-400 pt-1">
                                <p className="text-zinc-300">{explainLockReason(sw.reasonCode)}</p>
                                {sw.blockingDependencies.length > 0 && (
                                  <p className="text-amber-300">
                                    Needs: {sw.blockingDependencies.map(id => getFeatureMeta(id).title).join(', ')}
                                  </p>
                                )}
                                <p className="font-mono text-zinc-500">Key: {sw.featureId}</p>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {subTab === 'deciders' && renderDecidersAccordion()}
        {subTab === 'candidates' && renderCandidatesList()}
        {subTab === 'cost_diff' && renderCostDiff()}
      </section>

      {renderSafetyFooter()}
    </div>
  );
}

export function WorkflowVariantSwitcherBar({
  variant,
  onChange,
}: {
  readonly variant: WorkflowUxVariant;
  readonly onChange: (next: WorkflowUxVariant) => void;
}) {
  const options: readonly { readonly id: WorkflowUxVariant; readonly label: string; readonly hint: string }[] = [
    { id: 'pipeline', label: '1 · Pipeline Steps', hint: '5-step stepper + click-in-place expand' },
    { id: 'flowmap', label: '2 · Journey Map', hint: 'Vertical timeline + click detail sheet' },
    { id: 'board', label: '3 · Stage Cards', hint: 'Self-explanatory cards grouped by step' },
  ];
  const current = options.find(o => o.id === variant) ?? options[0];

  return (
    <div
      role="region"
      aria-label="Workflow UX variant picker"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 max-w-[95vw] rounded-full border border-white/[0.18] bg-[#060609]/95 backdrop-blur-md px-3.5 py-2 shadow-[0_24px_60px_-10px_rgba(0,0,0,0.95)] flex flex-wrap items-center justify-center gap-2"
    >
      <span className="hidden md:inline-flex items-center gap-1.5 pl-2 pr-1 text-sm font-bold text-zinc-200">
        <Sparkles className="w-4 h-4 text-[#38bdf8]" aria-hidden="true" />
        <span>Workflow UX</span>
      </span>
      {options.map(opt => {
        const active = variant === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.id)}
            className={`rounded-full px-4 py-1.5 text-sm font-bold transition-all cursor-pointer ${
              active ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.08]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
      <span className="hidden xl:inline pl-1 pr-2 text-sm text-zinc-400">{current.hint}</span>
    </div>
  );
}
