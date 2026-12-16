'use client';

import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Lock,
  ShieldCheck,
} from 'lucide-react';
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
import type { DeciderPolicy } from '@/lib/ai/policy-compiler';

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
  readonly title: string;
  readonly goal: string;
  readonly featureIds: readonly string[];
  readonly deciderIds: readonly string[];
}

const WORKFLOW_STAGES: readonly WorkflowStageDef[] = [
  {
    id: 'understand',
    stepNumber: 1,
    title: 'Understand the Request',
    goal: 'Detects what you are asking for, matches your course, and keeps long chats clean.',
    featureIds: ['workspace.intent', 'context.compact', 'memory.extract'],
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    title: 'Read & Search Course Materials',
    goal: 'Reads PDFs, handwriting, or diagrams and pulls the exact passages needed to cite.',
    featureIds: ['retrieval.query', 'document.ocr'],
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    title: 'Explain, Quiz, or Solve',
    goal: 'Chooses the right study skill and AI model to teach, hint, summarize, or solve step-by-step.',
    featureIds: ['study.explain', 'study.hint', 'study.summary', 'study.quiz', 'study.solve', 'study.verify'],
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    title: 'Verify Scientific Accuracy',
    goal: 'Cross-checks calculations, diagrams, and proofs with an independent verifier before answering.',
    featureIds: ['verify.v2', 'verify.visual_fidelity', 'verify.v3'],
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
    title: 'Workspace Actions & Progress',
    goal: 'Drafts tasks, study sessions, exams, and flashcards for your one-click confirmation.',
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

const FEATURE_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  'retrieval.query': {
    title: 'Course Evidence Search',
    summary: 'Searches your indexed PDFs and notes to ground answers in your real course.',
  },
  'document.ocr': {
    title: 'PDF & Diagram Reading',
    summary: 'Extracts equations, handwritten pages, tables, and graphs from scanned files.',
  },
  'verify.v2': {
    title: 'Independent Solution Check',
    summary: 'Verifies calculations, units, and proof steps using a separate model family.',
  },
  'verify.visual_fidelity': {
    title: 'Visual Figure Check',
    summary: 'Confirms numbers and labels read from diagrams match the original page.',
  },
  'verify.v3': {
    title: 'Deep Proof Audit (V3)',
    summary: 'Escalates unusually hard or disputed STEM proofs to a stronger verifier.',
  },
  'context.compact': {
    title: 'Long Chat Compaction',
    summary: 'Summarizes long conversations cleanly so replies stay focused and affordable.',
  },
  'workspace.intent': {
    title: 'Action Request Detection',
    summary: 'Recognizes when you ask the AI to organize tasks, sessions, exams, or cards.',
  },
  'workspace.create_task': {
    title: 'Propose New Tasks',
    summary: 'Drafts new study tasks with due dates for your explicit one-click confirmation.',
  },
  'workspace.refine_task': {
    title: 'Refine Existing Tasks',
    summary: 'Suggests clearer titles, dates, or notes without silently editing your tasks.',
  },
  'workspace.decompose_task': {
    title: 'Break Down Big Tasks',
    summary: 'Splits large assignments into smaller, actionable steps you can approve.',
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
    summary: 'Creates spaced-repetition flashcards with formulas from your study topics.',
  },
  'workspace.revision_plan': {
    title: 'Multi-Week Revision Plan',
    summary: 'Builds an adaptive countdown revision schedule across all subjects.',
  },
  'study.explain': {
    title: 'Concept Explanations',
    summary: 'Explains theorems and chapters step-by-step using your own course context.',
  },
  'study.hint': {
    title: 'Guided Exercise Hints',
    summary: 'Gives progressive hints so you can solve exercises yourself without spoilers.',
  },
  'study.summary': {
    title: 'Chapter Summaries',
    summary: 'Condenses long chapters into structured takeaways and formula sheets.',
  },
  'study.quiz': {
    title: 'Practice Quizzes',
    summary: 'Creates quick multiple-choice and short-answer checks before exams.',
  },
  'study.solve': {
    title: 'Checked Step-by-Step Solver',
    summary: 'Solves STEM exercises with mandatory independent V2 verification.',
  },
  'study.verify': {
    title: 'Check My Work',
    summary: 'Reviews your own attempted solution line-by-line and spots mistakes.',
  },
  'memory.extract': {
    title: 'Study Style Preferences',
    summary: 'Remembers your preferred explanation style with instant privacy reset.',
  },
  'learning.observe': {
    title: 'Mastery Progress Insights',
    summary: 'Highlights weak chapters from verified practice to guide your next review.',
  },
};

const DECIDER_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: { title: 'Intent Classification', summary: 'Routes between explanation, exercise solving, or workspace actions.' },
  scope: { title: 'Course & Document Scope', summary: 'Pins retrieval to the exact subject, chapter, and files.' },
  difficulty_risk: { title: 'Difficulty & Risk', summary: 'Escalates high-stakes STEM problems to stricter checks.' },
  skill: { title: 'Skill Selection', summary: 'Selects the specialized study prompt and formatting structure.' },
  model: { title: 'Model Routing', summary: 'Chooses the primary or backup model within the active budget.' },
  read_extract: { title: 'PDF Read & Extract', summary: 'Chooses fast text reading vs multimodal diagram extraction.' },
  retrieve: { title: 'Evidence Retrieval', summary: 'Finds the highest-signal course passages and formulas.' },
  rerank_recover: { title: 'Rerank & Recovery', summary: 'Runs a recovery pass if initial evidence coverage looks incomplete.' },
  verify: { title: 'Scientific Verification', summary: 'Checks equations, units, and proof obligations before publishing.' },
  repair: { title: 'Answer Repair', summary: 'Fixes flagged errors in a bounded retry before showing the answer.' },
  memory_extract_use: { title: 'Memory Policy', summary: 'Applies saved preferences while honoring privacy revocations.' },
  tools: { title: 'Workspace Action Tools', summary: 'Turns requests into explicit one-click confirmation drafts.' },
  long_job: { title: 'Long-Running Jobs', summary: 'Sends heavy multi-step problems to durable background workers.' },
};

const PANEL_SURFACE =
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

function formatReasonLabel(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Active';
    case 'emergency_stopped':
      return 'Paused';
    case 'unqualified':
      return 'Pending check';
    case 'unimplemented':
      return 'Planned';
    case 'blocked_dependency':
      return 'Needs earlier step';
    case 'not_entitled':
      return 'Not in profile';
    case 'budget_blocked':
      return 'Cap reached';
    case 'stale_policy':
      return 'Needs refresh';
    case 'disabled_by_scope':
      return 'Off by scope';
    case 'invalid_limits':
      return 'Invalid limits';
    default:
      return humanizeId(reasonCode);
  }
}

function explainLockReason(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Enabled and ready to run in this profile.';
    case 'emergency_stopped':
      return 'External AI Models are turned off in Safety & Audit. Re-enable them there when you want live replies.';
    case 'unqualified':
      return 'Built and tested locally, held off until qualified. Turn on "Preview unlocked" above to simulate active mode.';
    case 'unimplemented':
      return 'Deferred by design until real usage justifies enabling it.';
    case 'blocked_dependency':
      return 'Stays paused automatically until its prerequisite steps earlier in the workflow are active.';
    case 'not_entitled':
      return 'Excluded from this lighter profile to keep answers fast and low-cost.';
    default:
      return 'Held off by the active safety policy.';
  }
}

export function AiStudioOverviewClean({
  overview,
  revisions,
  activeRouting,
  externalBlocked,
  onNavigate,
}: AiStudioOverviewCleanProps) {
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subTab, setSubTab] = useState<StudioSubTab>('workflow');
  const [openStageId, setOpenStageId] = useState<string>(WORKFLOW_STAGES[0].id);
  const [expandedFeatureId, setExpandedFeatureId] = useState<string | null>(null);
  const [expandedDeciderId, setExpandedDeciderId] = useState<string | null>(null);
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);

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
    () => new Map<string, StudioFeatureSwitchCard>(currentView.featureSwitches.map(sw => [sw.featureId, sw] as const)),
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

  return (
    <div className="space-y-10" data-testid="ai-studio-v83-policy-panel">
      {/* ZONE 1: Single Unified Executive Status Bar (4 clean cells, 1 container) */}
      <section
        aria-label="Key AI status"
        className={`${PANEL_SURFACE} grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] overflow-hidden`}
      >
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className="px-6 py-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer group flex flex-col justify-between gap-2 min-w-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-medium text-zinc-400">Release</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-2xl font-bold text-white tracking-tight">
            {overview.activeConfig.versionNumber !== null ? `Version ${overview.activeConfig.versionNumber}` : 'Local Only'}
          </div>
          <div className="text-sm text-zinc-400 truncate">
            {activeRouting?.routineTutorEndpointId
              ? activeRouting.routineTutorEndpointId
              : `${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className="px-6 py-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer group flex flex-col justify-between gap-2 min-w-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-medium text-zinc-400">Monthly Cap</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-2xl font-bold font-space text-white tracking-tight tabular-nums">
            {overview.budget.policyConfigured ? formatMicroUsd(overview.budget.globalCapMicroUsd) : '$0.00'}
          </div>
          <div className="text-sm text-zinc-400 tabular-nums leading-snug">
            {overview.budget.policyConfigured
              ? `Exposure: ${formatMicroUsd(overview.budget.totalExposureMicroUsd)}`
              : 'Not configured ($0.000000)'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className="px-6 py-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer group flex flex-col justify-between gap-2 min-w-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-medium text-zinc-400">Models</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="text-2xl font-bold font-space text-white tracking-tight tabular-nums">
            {approvedEndpoints.length} active
          </div>
          <div className="text-sm text-zinc-400 tabular-nums">
            {overview.endpoints.length} registered
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('safety')}
          className="px-6 py-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer group flex flex-col justify-between gap-2 min-w-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-medium text-zinc-400">Safety</span>
            <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-white transition-colors shrink-0" />
          </div>
          <div className="flex items-center gap-2.5">
            <span
              className={`w-2.5 h-2.5 rounded-full shrink-0 ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
              aria-hidden="true"
            />
            <span className={`text-2xl font-bold tracking-tight ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
              {externalBlocked ? 'Paused' : 'Live'}
            </span>
          </div>
          <div className="text-sm text-zinc-400">
            {externalBlocked ? 'Kill Switch Active' : 'All switches enabled'}
          </div>
        </button>
      </section>

      {/* ZONE 2: Single Calm Profile & Preview Control Bar */}
      <section aria-label="AI profile selection" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div
            role="group"
            aria-label="AI profiles"
            className="inline-flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/[0.09] bg-[#060609] p-1.5"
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
                  className={`rounded-xl px-4 py-2 text-[15px] font-bold transition-colors cursor-pointer ${
                    active
                      ? 'bg-white text-black'
                      : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
                  }`}
                >
                  {SHORT_PROFILE_LABEL[profileId]}
                </button>
              );
            })}
          </div>

          <label className="inline-flex items-center gap-2.5 text-[15px] font-semibold text-zinc-300 hover:text-white cursor-pointer select-none">
            <input
              type="checkbox"
              checked={simulateQualifiedPreview}
              onChange={e => setSimulateQualifiedPreview(e.target.checked)}
              className="h-4 w-4 rounded border-white/25 bg-black accent-white cursor-pointer"
            />
            <span>Preview unlocked</span>
          </label>
        </div>

        <p className="text-base text-zinc-300 leading-relaxed max-w-3xl [text-wrap:pretty]">
          <span className="font-bold text-white">{currentView.label}:</span> {currentView.description}{' '}
          <span className="text-zinc-400 tabular-nums">
            ({currentView.availableFeatureCount} of {currentView.featureSwitches.length} active)
          </span>
        </p>
      </section>

      {/* ZONE 3: Clean Tabbed Workspace (5-Step Vertical Workflow + Quiet Detail Tabs) */}
      <section className="space-y-6">
        <div className="border-b border-white/[0.09] flex flex-wrap items-center gap-x-8 gap-y-2">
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

        {/* TAB 1: CRYSTAL-CLEAR 5-STEP VERTICAL PIPELINE (1 step expanded at a time) */}
        {subTab === 'workflow' && (
          <div className={`${PANEL_SURFACE} divide-y divide-white/[0.08] overflow-hidden`}>
            {WORKFLOW_STAGES.map(stage => {
              const stageFeatures = stage.featureIds
                .map(id => featureById.get(id))
                .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
              const stageDeciders = stage.deciderIds
                .map(id => deciderById.get(id))
                .filter((x): x is DeciderPolicy => Boolean(x));
              const onCount = stageFeatures.filter(f => f.effectiveStatus === 'available').length;
              const isStageOpen = openStageId === stage.id;

              return (
                <div key={stage.id}>
                  <button
                    type="button"
                    aria-expanded={isStageOpen}
                    onClick={() => {
                      setOpenStageId(isStageOpen ? '' : stage.id);
                      setExpandedFeatureId(null);
                    }}
                    className={`w-full px-7 py-6 text-left flex items-center justify-between gap-5 transition-colors cursor-pointer ${
                      isStageOpen ? 'bg-white/[0.035]' : 'hover:bg-white/[0.025]'
                    }`}
                  >
                    <div className="flex items-start gap-4 min-w-0">
                      <span
                        className={`mt-0.5 inline-flex items-center justify-center w-8 h-8 rounded-full text-sm font-extrabold font-space shrink-0 ${
                          isStageOpen
                            ? 'bg-white text-black'
                            : onCount > 0
                            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                            : 'bg-white/[0.07] text-zinc-200'
                        }`}
                      >
                        {stage.stepNumber}
                      </span>
                      <div className="space-y-1 min-w-0">
                        <div className="text-lg sm:text-xl font-bold text-white tracking-tight">
                          {stage.title}
                        </div>
                        <p className="text-[15px] text-zinc-400 leading-relaxed max-w-2xl">
                          {stage.goal}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-4 shrink-0">
                      <span
                        className={`text-[15px] font-semibold tabular-nums ${
                          onCount > 0 ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {onCount} / {stageFeatures.length} active
                      </span>
                      {isStageOpen ? (
                        <ChevronUp className="w-5 h-5 text-white" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-zinc-400" />
                      )}
                    </div>
                  </button>

                  {isStageOpen && (
                    <div className="border-t border-white/[0.07] bg-black/45">
                      <div className="divide-y divide-white/[0.06]" data-testid="v83-feature-switches-grid">
                        {stageFeatures.map(sw => {
                          const meta = getFeatureMeta(sw.featureId);
                          const isActive = sw.effectiveStatus === 'available';
                          const isDetailOpen = expandedFeatureId === sw.featureId;
                          return (
                            <div key={sw.featureId} className="px-7 sm:pl-[76px] py-4 space-y-2.5">
                              <div className="flex flex-wrap items-start justify-between gap-4">
                                <div className="space-y-1 min-w-0 max-w-2xl">
                                  <div className="flex items-center gap-2.5">
                                    <span
                                      className={`w-2 h-2 rounded-full shrink-0 ${
                                        isActive ? 'bg-emerald-400' : 'bg-zinc-600'
                                      }`}
                                      aria-hidden="true"
                                    />
                                    <span className="text-base sm:text-[17px] font-bold text-white">
                                      {meta.title}
                                    </span>
                                  </div>
                                  <p className="text-[15px] text-zinc-400 leading-relaxed pl-[18px]">
                                    {meta.summary}
                                  </p>
                                </div>

                                <div className="flex items-center gap-4 shrink-0 pl-[18px] sm:pl-0">
                                  <span
                                    className={`text-sm font-bold ${
                                      isActive ? 'text-emerald-400' : 'text-zinc-400'
                                    }`}
                                  >
                                    {formatReasonLabel(sw.reasonCode)}
                                  </span>
                                  <button
                                    type="button"
                                    aria-expanded={isDetailOpen}
                                    onClick={() => setExpandedFeatureId(isDetailOpen ? null : sw.featureId)}
                                    className="text-sm font-semibold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
                                  >
                                    {isDetailOpen ? 'Hide' : 'Why?'}
                                  </button>
                                </div>
                              </div>

                              {isDetailOpen && (
                                <div className="ml-[18px] rounded-xl border border-white/[0.08] bg-[#060609] px-4 py-3.5 space-y-1.5 text-sm">
                                  <p className="text-zinc-200 leading-relaxed">
                                    {explainLockReason(sw.reasonCode)}
                                  </p>
                                  {sw.blockingDependencies.length > 0 && (
                                    <p className="text-amber-300 font-medium">
                                      Needs earlier step:{' '}
                                      {sw.blockingDependencies.map(id => getFeatureMeta(id).title).join(', ')}
                                    </p>
                                  )}
                                  <p className="font-mono text-zinc-500">Policy key: {sw.featureId}</p>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div className="px-7 sm:pl-[76px] py-4 border-t border-white/[0.06] text-sm text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-semibold text-zinc-300">Automated routers in Step {stage.stepNumber}:</span>
                        <span>
                          {stageDeciders.map(d => getDeciderMeta(d.deciderId).title).join(' · ')}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 2: 13 DECIDERS (Clean hairline rows, click to expand threshold) */}
        {subTab === 'deciders' && (
          <div className={`${PANEL_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-deciders-grid">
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
                    className="w-full px-7 py-5 text-left flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.025] transition-colors cursor-pointer"
                  >
                    <div className="space-y-1 min-w-0 max-w-2xl">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-[17px] font-bold text-white">{meta.title}</span>
                        {stage && (
                          <span className="text-sm font-medium text-zinc-400">
                            Step {stage.stepNumber}
                          </span>
                        )}
                      </div>
                      <p className="text-[15px] text-zinc-400">{meta.summary}</p>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className={`text-sm font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                        {d.enabled ? 'Active' : 'Off'}
                      </span>
                      {isOpen ? <ChevronUp className="w-5 h-5 text-white" /> : <ChevronDown className="w-5 h-5 text-zinc-400" />}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="px-7 pb-5 pt-3 bg-black/45 border-t border-white/[0.06] flex flex-wrap gap-8 text-[15px]">
                      <div>
                        <span className="text-zinc-400">Threshold: </span>
                        <span className="font-bold font-space text-white tabular-nums">{d.threshold.toFixed(2)}</span>
                      </div>
                      <div>
                        <span className="text-zinc-400">Max escalations: </span>
                        <span className="font-bold font-space text-white tabular-nums">{d.maxEscalations}</span>
                      </div>
                      <div className="font-mono text-sm text-zinc-400">{d.mode} · {d.deciderId}</div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 3: 2026 MODEL CANDIDATES */}
        {subTab === 'candidates' && (
          <div className={`${PANEL_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-candidates-list">
            {currentView.candidateModels.map(m => (
              <div key={m.templateId} className="px-7 py-5 flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1 min-w-0 max-w-2xl">
                  <div className="text-[17px] font-bold text-white">{m.label}</div>
                  <div className="text-[15px] text-zinc-400">
                    {m.provider} · {humanizeId(m.role)} ·{' '}
                    <span className="font-mono text-sm text-zinc-300 break-all">{m.modelRevision}</span>
                  </div>
                  {m.blockingReasons.length > 0 && (
                    <div className="text-sm text-amber-300 pt-1">
                      Locked: {m.blockingReasons.join(' · ')}
                    </div>
                  )}
                </div>
                <span
                  className={`inline-flex items-center gap-2 text-sm font-bold shrink-0 pt-0.5 ${
                    m.selectable ? 'text-emerald-400' : 'text-amber-300'
                  }`}
                >
                  {m.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                  <span>{m.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                </span>
              </div>
            ))}
          </div>
        )}

        {/* TAB 4: COST DIFF */}
        {subTab === 'cost_diff' && (
          <div className="space-y-5" data-testid="v83-cost-diff-preview">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="text-lg font-bold text-white">
                Estimated Cost Per Question ({leanBaselineView.label} → {currentView.label})
              </div>
              <div className="inline-flex items-center rounded-xl border border-white/[0.12] bg-[#060609] p-1 gap-1">
                {([550, 800] as const).map(bps => (
                  <button
                    key={bps}
                    type="button"
                    aria-pressed={fundingFeeBps === bps}
                    onClick={() => setFundingFeeBps(bps)}
                    className={`rounded-lg px-4 py-1.5 text-sm font-bold tabular-nums transition-colors cursor-pointer ${
                      fundingFeeBps === bps ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    {(bps / 100).toFixed(1)}% fee
                  </button>
                ))}
              </div>
            </div>

            <div className={`${PANEL_SURFACE} divide-y divide-white/[0.08]`}>
              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Baseline Usage (Lean)</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    Funding fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-bold font-space text-white tabular-nums">
                  {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
                </div>
              </div>

              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">{currentView.label}</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    Total cash outflow: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-bold font-space text-white tabular-nums">
                  {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
                </div>
              </div>

              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Net Difference</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    +{costDiffPreview.diff.addedLeafIds.length} stages added · −{costDiffPreview.diff.removedLeafIds.length} removed
                  </div>
                </div>
                <div className="text-2xl font-bold font-space text-[#38bdf8] tabular-nums">
                  {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
                  {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
