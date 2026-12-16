'use client';

import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Lock,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { ModelProviderBadge } from './ModelProviderIcon';
import {
  formatMicroUsd,
  type AdminOverviewPayload,
  type AiStudioSectionId,
  type ModelsRoutingSubTab,
  type SpendUsageSubTab,
  type StudioEmergencyControlItem,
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

interface AiStudioOverviewStudioProps {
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

type PolicySubView = 'features' | 'deciders' | 'candidates' | 'cost_diff';

const INITIAL_VISIBLE_FEATURES = 8;

const CARD_SURFACE =
  'bg-[#060609] border border-white/[0.09] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)]';

const FEATURE_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  'retrieval.query': {
    title: 'Course Evidence Search',
    summary: 'Finds relevant passages, definitions, and formulas from your uploaded PDFs and notes.',
  },
  'document.ocr': {
    title: 'PDF & Diagram Reading',
    summary: 'Extracts equations, handwritten pages, tables, and graphs from scanned course documents.',
  },
  'verify.v2': {
    title: 'Independent Solution Check',
    summary: 'Runs a second, independent model family to verify calculations, units, and required proof steps.',
  },
  'verify.visual_fidelity': {
    title: 'Visual Figure Verification',
    summary: 'Double-checks that numbers, axes, and labels read from diagrams match the original page.',
  },
  'verify.v3': {
    title: 'Deep Proof Audit (V3)',
    summary: 'Escalates unusually hard or disputed scientific proofs to a high-reasoning verifier.',
  },
  'context.compact': {
    title: 'Long Chat Compaction',
    summary: 'Summarizes long study conversations safely so answers stay focused and affordable.',
  },
  'workspace.intent': {
    title: 'Workspace Command Detection',
    summary: 'Recognizes when you ask the assistant to create or update tasks, sessions, exams, or cards.',
  },
  'workspace.create_task': {
    title: 'Propose New Tasks',
    summary: 'Drafts new study tasks with priority and due date for your explicit one-click confirmation.',
  },
  'workspace.refine_task': {
    title: 'Refine Existing Tasks',
    summary: 'Suggests clearer titles, dates, or descriptions for existing tasks without overwriting silently.',
  },
  'workspace.decompose_task': {
    title: 'Break Down Large Tasks',
    summary: 'Splits big assignments or projects into concrete step-by-step subtasks you can approve.',
  },
  'workspace.create_session': {
    title: 'Schedule Study Sessions',
    summary: 'Drafts focused revision blocks on your calendar around your existing classes and exams.',
  },
  'workspace.create_exam': {
    title: 'Add Upcoming Exams',
    summary: 'Proposes exam entries with subject, date, coefficient, and allowed materials.',
  },
  'workspace.create_flashcard': {
    title: 'Generate Study Flashcards',
    summary: 'Turns course concepts and formulas into spaced-repetition flashcards for your review.',
  },
  'workspace.revision_plan': {
    title: 'Multi-Week Revision Planner',
    summary: 'Builds an adaptive exam countdown schedule across all your subjects and deadlines.',
  },
  'study.explain': {
    title: 'Concept Explanations',
    summary: 'Explains course theorems and topics step-by-step grounded in your own materials.',
  },
  'study.hint': {
    title: 'Guided Exercise Hints',
    summary: 'Gives progressive nudges so you can solve exercises yourself instead of spoiling the answer.',
  },
  'study.summary': {
    title: 'Chapter Summaries',
    summary: 'Condenses long chapters into structured key takeaways and formula sheets.',
  },
  'study.quiz': {
    title: 'Practice Quizzes',
    summary: 'Creates targeted multiple-choice and short-answer questions to test recall before exams.',
  },
  'study.solve': {
    title: 'Checked Step-by-Step Solver',
    summary: 'Solves math, physics, and chemistry exercises with mandatory independent V2 verification.',
  },
  'study.verify': {
    title: 'Check My Work',
    summary: 'Reviews your own attempted solution line-by-line and pinpoints where an error happened.',
  },
  'memory.extract': {
    title: 'Adaptive Study Preferences',
    summary: 'Remembers your preferred explanation style while honoring instant privacy revocation.',
  },
  'learning.observe': {
    title: 'Mastery Progress Insights',
    summary: 'Tracks topic mastery trends from verified practice to spotlight weak chapters.',
  },
};

const DECIDER_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: {
    title: 'Intent Classification',
    summary: 'Decides whether you are asking for an explanation, an exercise solution, or a workspace action.',
  },
  scope: {
    title: 'Course & Document Scope',
    summary: 'Pins the answer to the right subject, chapter, and uploaded course files.',
  },
  difficulty_risk: {
    title: 'Difficulty & Risk',
    summary: 'Routes high-stakes STEM problems to stricter scientific verification automatically.',
  },
  skill: {
    title: 'Skill Selection',
    summary: 'Selects the specialized study prompt and formatting structure for the question.',
  },
  model: {
    title: 'Model Routing',
    summary: 'Picks the primary or backup AI model within your active profile and budget cap.',
  },
  read_extract: {
    title: 'PDF Read & Extract',
    summary: 'Chooses between fast text reading and multimodal diagram/handwriting extraction.',
  },
  retrieve: {
    title: 'Evidence Retrieval',
    summary: 'Finds the highest-signal course passages and equations before generating an answer.',
  },
  rerank_recover: {
    title: 'Rerank & Recovery',
    summary: 'Runs a second retrieval pass if initial course coverage looks incomplete.',
  },
  verify: {
    title: 'Scientific Verification',
    summary: 'Checks equations, units, and required proof obligations before publishing.',
  },
  repair: {
    title: 'Answer Repair',
    summary: 'Fixes flagged mistakes in a bounded retry rather than showing a wrong solution.',
  },
  memory_extract_use: {
    title: 'Memory Policy',
    summary: 'Applies saved study preferences while strictly respecting privacy deletions.',
  },
  tools: {
    title: 'Workspace Action Tools',
    summary: 'Turns natural requests into explicit approval drafts for tasks, sessions, and cards.',
  },
  long_job: {
    title: 'Long-Running Jobs',
    summary: 'Sends heavy multi-part exercises to background workers so requests never time out.',
  },
};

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
  return DECIDER_META[id] ?? { title: humanizeId(id), summary: 'Controls automated routing decisions for this pipeline stage.' };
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
      return 'Waiting on prerequisite';
    case 'not_entitled':
      return 'Not in this profile';
    case 'budget_blocked':
      return 'Budget cap reached';
    case 'stale_policy':
      return 'Policy needs refresh';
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
      return 'This capability is permitted under the selected profile.';
    case 'emergency_stopped':
      return 'External AI Models are currently turned off in Safety & Audit. Re-enable them there when you want live traffic.';
    case 'unqualified':
      return 'Implemented and ready in code, but held off until qualified (toggle "Preview unlocked" above to simulate post-qualification).';
    case 'unimplemented':
      return 'Intentionally deferred until real student usage justifies enabling it.';
    case 'blocked_dependency':
      return 'Automatically stays off until every prerequisite capability below is active.';
    case 'not_entitled':
      return 'Excluded from this lighter profile to keep latency and cost minimal.';
    default:
      return 'Blocked by the active safety policy.';
  }
}

type InspectorSelection =
  | { readonly kind: 'feature'; readonly item: StudioFeatureSwitchCard }
  | { readonly kind: 'decider'; readonly item: DeciderPolicy }
  | { readonly kind: 'candidate'; readonly item: StudioCandidateModelCard }
  | { readonly kind: 'control'; readonly item: StudioEmergencyControlItem }
  | null;

export function AiStudioOverviewStudio({
  overview,
  revisions,
  activeRouting,
  externalBlocked,
  disabledControlsCount,
  onNavigate,
}: AiStudioOverviewStudioProps) {
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subView, setSubView] = useState<PolicySubView>('features');
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);
  const [showAllFeatures, setShowAllFeatures] = useState(false);
  const [inspector, setInspector] = useState<InspectorSelection>(null);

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

  const visibleFeatures = showAllFeatures
    ? currentView.featureSwitches
    : currentView.featureSwitches.slice(0, INITIAL_VISIBLE_FEATURES);

  return (
    <div className="space-y-12" data-testid="ai-studio-v83-policy-panel">
      {/* Top 4-Stat Executive Strip — Big, clear, clickable GetStudy cards */}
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

      {/* Main Split-Pane Workspace: Clean Big Scannable List (Left) + Sticky Plain-English Inspector (Right) */}
      <section aria-labelledby="policy-explorer-heading" className="grid lg:grid-cols-12 gap-8 xl:gap-10 items-start">
        {/* LEFT COLUMN (7 cols): Profile Picker + Sub-Tabs + Spacious Scannable Rows */}
        <div className="lg:col-span-7 space-y-7">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h2
                id="policy-explorer-heading"
                className="text-2xl sm:text-[28px] font-extrabold text-white tracking-[-0.025em] [text-wrap:balance]"
              >
                Policy Explorer
              </h2>
              <label className="inline-flex items-center gap-3 text-base font-semibold text-zinc-200 hover:text-white cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={simulateQualifiedPreview}
                  onChange={e => setSimulateQualifiedPreview(e.target.checked)}
                  className="h-5 w-5 rounded border-white/25 bg-black accent-white cursor-pointer"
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
                      setInspector(null);
                    }}
                    className={`rounded-full px-5 py-2.5 text-[15px] sm:text-base font-bold transition-all cursor-pointer ${
                      active
                        ? 'bg-white text-black shadow-sm'
                        : 'bg-[#060609] border border-white/[0.12] text-zinc-200 hover:border-white/30 hover:text-white'
                    }`}
                  >
                    {view.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-b border-white/[0.09] flex flex-wrap items-center gap-x-6 gap-y-2">
            {(
              [
                { id: 'features', label: `Features (${currentView.featureSwitches.length})` },
                { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
                { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})` },
                { id: 'cost_diff', label: 'Cost Diff' },
              ] as const
            ).map(tab => {
              const active = subView === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setSubView(tab.id);
                    setInspector(null);
                  }}
                  className={`relative pb-3.5 text-base xl:text-[17px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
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

          {subView === 'features' && (
            <div className="space-y-5">
              <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-feature-switches-grid">
                {visibleFeatures.map(sw => {
                  const meta = getFeatureMeta(sw.featureId);
                  const isSelected = inspector?.kind === 'feature' && inspector.item.featureId === sw.featureId;
                  return (
                    <div key={sw.featureId}>
                      <button
                        type="button"
                        onMouseEnter={() => setInspector({ kind: 'feature', item: sw })}
                        onFocus={() => setInspector({ kind: 'feature', item: sw })}
                        onClick={() => setInspector({ kind: 'feature', item: sw })}
                        className={`w-full px-7 py-5 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer group ${
                          isSelected ? 'bg-white/[0.07]' : 'hover:bg-white/[0.035]'
                        }`}
                      >
                        <div className="flex items-center gap-3.5 min-w-0">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              sw.effectiveStatus === 'available' ? 'bg-emerald-400' : 'bg-zinc-600'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="text-[17px] sm:text-lg font-bold text-white truncate">
                            {meta.title}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span
                            className={`text-[15px] font-semibold ${
                              sw.effectiveStatus === 'available' ? 'text-emerald-400' : 'text-zinc-400'
                            }`}
                          >
                            {formatReasonLabel(sw.reasonCode)}
                          </span>
                          <ChevronRight
                            className={`w-4 h-4 transition-all ${
                              isSelected ? 'text-white translate-x-0.5' : 'text-zinc-600 group-hover:text-zinc-300'
                            }`}
                          />
                        </div>
                      </button>
                    </div>
                  );
                })}
              </div>

              {currentView.featureSwitches.length > INITIAL_VISIBLE_FEATURES && (
                <button
                  type="button"
                  onClick={() => setShowAllFeatures(prev => !prev)}
                  className="inline-flex items-center gap-2.5 rounded-full border border-white/[0.14] bg-[#060609] hover:bg-white/[0.07] px-6 py-3 text-[15px] font-bold text-white transition-colors cursor-pointer"
                >
                  {showAllFeatures ? (
                    <>
                      <ChevronUp className="w-4 h-4" />
                      <span>Show fewer features</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="w-4 h-4" />
                      <span>Show all {currentView.featureSwitches.length} features</span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {subView === 'deciders' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-deciders-grid">
              {currentView.deciders.map(d => {
                const meta = getDeciderMeta(d.deciderId);
                const isSelected = inspector?.kind === 'decider' && inspector.item.deciderId === d.deciderId;
                return (
                  <div key={d.deciderId}>
                    <button
                      type="button"
                      onMouseEnter={() => setInspector({ kind: 'decider', item: d })}
                      onFocus={() => setInspector({ kind: 'decider', item: d })}
                      onClick={() => setInspector({ kind: 'decider', item: d })}
                      className={`w-full px-7 py-5 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer group ${
                        isSelected ? 'bg-white/[0.07]' : 'hover:bg-white/[0.035]'
                      }`}
                    >
                      <span className="text-[17px] sm:text-lg font-bold text-white truncate">
                        {meta.title}
                      </span>
                      <div className="flex items-center gap-3 shrink-0">
                        <span
                          className={`inline-flex items-center gap-2 text-[15px] font-bold ${
                            d.enabled ? 'text-emerald-400' : 'text-zinc-500'
                          }`}
                        >
                          <span
                            className={`w-2.5 h-2.5 rounded-full ${d.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                            aria-hidden="true"
                          />
                          <span>{d.enabled ? 'Active' : 'Off'}</span>
                        </span>
                        <ChevronRight
                          className={`w-4 h-4 transition-all ${
                            isSelected ? 'text-white translate-x-0.5' : 'text-zinc-600 group-hover:text-zinc-300'
                          }`}
                        />
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {subView === 'candidates' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-candidates-list">
              {currentView.candidateModels.map(m => {
                const isSelected = inspector?.kind === 'candidate' && inspector.item.templateId === m.templateId;
                return (
                  <div key={m.templateId}>
                    <button
                      type="button"
                      onMouseEnter={() => setInspector({ kind: 'candidate', item: m })}
                      onFocus={() => setInspector({ kind: 'candidate', item: m })}
                      onClick={() => setInspector({ kind: 'candidate', item: m })}
                      className={`w-full px-7 py-5 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer group ${
                        isSelected ? 'bg-white/[0.07]' : 'hover:bg-white/[0.035]'
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-[17px] sm:text-lg font-bold text-white truncate">{m.label}</div>
                        <div className="text-[15px] text-zinc-400 truncate">
                          {m.provider} · {humanizeId(m.role)}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span
                          className={`inline-flex items-center gap-2 text-[15px] font-bold ${
                            m.selectable ? 'text-emerald-400' : 'text-amber-300'
                          }`}
                        >
                          {m.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                          <span>{m.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                        </span>
                        <ChevronRight
                          className={`w-4 h-4 transition-all ${
                            isSelected ? 'text-white translate-x-0.5' : 'text-zinc-600 group-hover:text-zinc-300'
                          }`}
                        />
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {subView === 'cost_diff' && (
            <div className="space-y-6" data-testid="v83-cost-diff-preview">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="text-lg font-bold text-white">
                  Per-Query Estimate ({leanBaselineView.label} → {currentView.label})
                </div>
                <div className="inline-flex items-center rounded-full border border-white/[0.14] bg-[#060609] p-1 gap-1">
                  {([550, 800] as const).map(bps => (
                    <button
                      key={bps}
                      type="button"
                      aria-pressed={fundingFeeBps === bps}
                      onClick={() => setFundingFeeBps(bps)}
                      className={`rounded-full px-5 py-2 text-[15px] font-bold tabular-nums transition-colors cursor-pointer ${
                        fundingFeeBps === bps
                          ? 'bg-white text-black'
                          : 'text-zinc-300 hover:text-white'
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
                    <div className="text-[17px] font-bold text-white">Baseline Usage (Lean)</div>
                    <div className="text-[15px] text-zinc-400 tabular-nums">
                      Funding fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
                    </div>
                  </div>
                  <div className="text-2xl sm:text-[28px] font-extrabold font-space text-white tabular-nums">
                    {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
                  </div>
                </div>

                <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-[17px] font-bold text-white">{currentView.label}</div>
                    <div className="text-[15px] text-zinc-400 tabular-nums">
                      Total cash outflow: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
                    </div>
                  </div>
                  <div className="text-2xl sm:text-[28px] font-extrabold font-space text-white tabular-nums">
                    {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
                  </div>
                </div>

                <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-[17px] font-bold text-white">Net Difference</div>
                    <div className="text-[15px] text-zinc-400 tabular-nums">
                      +{costDiffPreview.diff.addedLeafIds.length} stages added · −{costDiffPreview.diff.removedLeafIds.length} removed
                    </div>
                  </div>
                  <div className="text-2xl sm:text-[28px] font-extrabold font-space text-[#38bdf8] tabular-nums">
                    {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
                    {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* RIGHT COLUMN (5 cols): Sticky Large-Type Live Inspector + Safety Switches */}
        <aside className="lg:col-span-5 lg:sticky lg:top-6 space-y-6">
          <div className={`${CARD_SURFACE} p-8 space-y-6 min-h-[340px]`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-[15px] font-bold text-[#38bdf8]">
                <SlidersHorizontal className="w-5 h-5" aria-hidden="true" />
                <span>Live Inspector</span>
              </div>
              {inspector && (
                <button
                  type="button"
                  onClick={() => setInspector(null)}
                  className="text-sm font-semibold text-zinc-400 hover:text-white transition-colors cursor-pointer"
                >
                  Show profile summary
                </button>
              )}
            </div>

            {!inspector && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <h3 className="text-2xl font-extrabold text-white tracking-tight [text-wrap:balance]">
                    {currentView.label}
                  </h3>
                  <p className="text-base text-zinc-200 leading-7 [text-wrap:pretty]">
                    {currentView.description}
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-4 pt-2 border-t border-white/[0.08]">
                  <div className="pt-2">
                    <div className="text-[15px] font-medium text-zinc-400">Active Features</div>
                    <div className="mt-1 text-3xl font-extrabold font-space text-emerald-400 tabular-nums">
                      {currentView.availableFeatureCount}
                    </div>
                  </div>
                  <div className="pt-2">
                    <div className="text-[15px] font-medium text-zinc-400">Locked / Gated</div>
                    <div className="mt-1 text-3xl font-extrabold font-space text-zinc-200 tabular-nums">
                      {currentView.disabledFeatureCount}
                    </div>
                  </div>
                </div>

                <p className="text-[15px] text-zinc-400 leading-relaxed pt-3 border-t border-white/[0.08]">
                  Hover or click any feature, decider, model, or safety switch to inspect what it does and why it is active or locked.
                </p>
              </div>
            )}

            {inspector?.kind === 'feature' && (() => {
              const meta = getFeatureMeta(inspector.item.featureId);
              const isActive = inspector.item.effectiveStatus === 'available';
              return (
                <div className="space-y-5">
                  <div className="space-y-2">
                    <span
                      className={`inline-flex items-center gap-2 text-sm font-bold ${
                        isActive ? 'text-emerald-400' : 'text-zinc-300'
                      }`}
                    >
                      <span
                        className={`w-2.5 h-2.5 rounded-full ${isActive ? 'bg-emerald-400' : 'bg-zinc-500'}`}
                        aria-hidden="true"
                      />
                      <span>{formatReasonLabel(inspector.item.reasonCode)}</span>
                    </span>
                    <h3 className="text-2xl font-extrabold text-white tracking-tight [text-wrap:balance]">
                      {meta.title}
                    </h3>
                  </div>

                  <p className="text-base text-zinc-200 leading-7 [text-wrap:pretty]">
                    {meta.summary}
                  </p>

                  <div className="rounded-xl border border-white/[0.09] bg-black/60 p-4 space-y-2">
                    <div className="text-sm font-bold text-zinc-300">Why this state?</div>
                    <p className="text-[15px] text-zinc-300 leading-relaxed">
                      {explainLockReason(inspector.item.reasonCode)}
                    </p>
                    {inspector.item.blockingDependencies.length > 0 && (
                      <p className="text-[15px] font-semibold text-amber-300 pt-1">
                        Prerequisites: {inspector.item.blockingDependencies.map(id => getFeatureMeta(id).title).join(', ')}
                      </p>
                    )}
                  </div>

                  <div className="pt-3 border-t border-white/[0.08] flex items-center justify-between text-sm text-zinc-400">
                    <span>Policy Key</span>
                    <span className="font-mono text-zinc-300">{inspector.item.featureId}</span>
                  </div>
                </div>
              );
            })()}

            {inspector?.kind === 'decider' && (() => {
              const meta = getDeciderMeta(inspector.item.deciderId);
              return (
                <div className="space-y-5">
                  <div className="space-y-2">
                    <span
                      className={`inline-flex items-center gap-2 text-sm font-bold ${
                        inspector.item.enabled ? 'text-emerald-400' : 'text-zinc-400'
                      }`}
                    >
                      <span
                        className={`w-2.5 h-2.5 rounded-full ${inspector.item.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                        aria-hidden="true"
                      />
                      <span>{inspector.item.enabled ? humanizeId(inspector.item.mode) : 'Disabled'}</span>
                    </span>
                    <h3 className="text-2xl font-extrabold text-white tracking-tight [text-wrap:balance]">
                      {meta.title}
                    </h3>
                  </div>

                  <p className="text-base text-zinc-200 leading-7 [text-wrap:pretty]">
                    {meta.summary}
                  </p>

                  <div className="grid grid-cols-2 gap-4 pt-3 border-t border-white/[0.08]">
                    <div>
                      <div className="text-[15px] text-zinc-400">Confidence Threshold</div>
                      <div className="mt-1 text-2xl font-extrabold font-space text-white tabular-nums">
                        {inspector.item.threshold.toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[15px] text-zinc-400">Max Escalations</div>
                      <div className="mt-1 text-2xl font-extrabold font-space text-white tabular-nums">
                        {inspector.item.maxEscalations}
                      </div>
                    </div>
                  </div>

                  <div className="pt-3 border-t border-white/[0.08] flex items-center justify-between text-sm text-zinc-400">
                    <span>Decider Key</span>
                    <span className="font-mono text-zinc-300">{inspector.item.deciderId}</span>
                  </div>
                </div>
              );
            })()}

            {inspector?.kind === 'candidate' && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <span
                    className={`inline-flex items-center gap-2 text-sm font-bold ${
                      inspector.item.selectable ? 'text-emerald-400' : 'text-amber-300'
                    }`}
                  >
                    {inspector.item.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                    <span>{inspector.item.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                  </span>
                  <h3 className="text-2xl font-extrabold text-white tracking-tight [text-wrap:balance]">
                    {inspector.item.label}
                  </h3>
                </div>

                <div className="grid grid-cols-2 gap-4 text-[15px]">
                  <div>
                    <div className="text-zinc-400">Provider</div>
                    <div className="mt-0.5 font-bold text-white">{inspector.item.provider}</div>
                  </div>
                  <div>
                    <div className="text-zinc-400">Role</div>
                    <div className="mt-0.5 font-bold text-white">{humanizeId(inspector.item.role)}</div>
                  </div>
                </div>

                {inspector.item.blockingReasons.length > 0 && (
                  <div className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] p-4 space-y-1.5">
                    <div className="text-sm font-bold text-amber-300">Why it is locked</div>
                    <p className="text-[15px] text-amber-100 leading-relaxed">
                      {inspector.item.blockingReasons.join(' · ')}
                    </p>
                  </div>
                )}

                <div className="pt-3 border-t border-white/[0.08] space-y-1">
                  <div className="text-sm text-zinc-400">Pinned Model Revision</div>
                  <div className="font-mono text-sm text-zinc-200 break-all">{inspector.item.modelRevision}</div>
                </div>
              </div>
            )}

            {inspector?.kind === 'control' && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <span
                    className={`inline-flex items-center gap-2 text-sm font-bold ${
                      inspector.item.disabled ? 'text-red-400' : 'text-emerald-400'
                    }`}
                  >
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${inspector.item.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                      aria-hidden="true"
                    />
                    <span>{inspector.item.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}</span>
                  </span>
                  <h3 className="text-2xl font-extrabold text-white tracking-tight">
                    {humanControlTitle(inspector.item.controlKey)}
                  </h3>
                </div>
                <p className="text-base text-zinc-200 leading-7">{inspector.item.reason}</p>
                <div className="pt-3 border-t border-white/[0.08] flex items-center justify-between text-sm text-zinc-400">
                  <span>Switch Key</span>
                  <span className="font-mono text-zinc-300">{inspector.item.controlKey}</span>
                </div>
              </div>
            )}
          </div>

          {/* Interactive Safety Switches Summary Card */}
          <div className={`${CARD_SURFACE} overflow-hidden`}>
            <div className="px-7 py-5 border-b border-white/[0.08] flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <ShieldAlert className={`w-5 h-5 ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`} />
                <h3 className="text-lg font-bold text-white">Safety Switches</h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('safety')}
                className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-sm font-bold text-black transition-all active:scale-95 cursor-pointer"
              >
                Manage
              </button>
            </div>
            <div className="divide-y divide-white/[0.07]">
              {overview.emergencyControls.map(ctrl => (
                <button
                  key={ctrl.controlKey}
                  type="button"
                  onMouseEnter={() => setInspector({ kind: 'control', item: ctrl })}
                  onFocus={() => setInspector({ kind: 'control', item: ctrl })}
                  onClick={() => setInspector({ kind: 'control', item: ctrl })}
                  className="w-full px-7 py-4 text-left flex items-center justify-between gap-4 hover:bg-white/[0.035] transition-colors cursor-pointer"
                >
                  <span className="text-base font-bold text-white">{humanControlTitle(ctrl.controlKey)}</span>
                  <span
                    className={`inline-flex items-center gap-2 text-sm font-bold shrink-0 ${
                      ctrl.disabled ? 'text-red-400' : 'text-emerald-400'
                    }`}
                  >
                    <span
                      className={`w-2 h-2 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                      aria-hidden="true"
                    />
                    <span>{ctrl.disabled ? 'Paused' : 'On'}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </aside>
      </section>

      {/* Clean Spacious Recent Activity */}
      <section aria-labelledby="overview-activity-heading" className="space-y-5">
        <div className="flex items-center justify-between gap-4">
          <h2
            id="overview-activity-heading"
            className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em]"
          >
            Recent Activity
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('safety')}
            className="rounded-full border border-white/[0.14] bg-[#060609] hover:bg-white/[0.07] px-5 py-2.5 text-[15px] font-bold text-white transition-colors cursor-pointer"
          >
            View Full Log
          </button>
        </div>

        <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`}>
          {overview.recentAudit.length === 0 ? (
            <p className="px-7 py-6 text-base text-zinc-400">No administrative changes recorded yet.</p>
          ) : (
            overview.recentAudit.slice(0, 4).map(ev => (
              <div key={ev.eventId} className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="text-[17px] font-bold text-white">{ev.action}</div>
                  <div className="text-[15px] text-zinc-400">{ev.reason}</div>
                </div>
                <span className="font-mono text-sm text-zinc-400 shrink-0 tabular-nums">
                  {ev.createdAt.replace('T', ' ').slice(0, 16)} UTC
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
