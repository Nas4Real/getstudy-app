'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ChevronDown,
  ChevronUp,
  Lock,
  ShieldCheck,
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
    title: 'Understand Request',
    goal: 'Detects intent, matches your subject, and compacts long chats.',
    featureIds: ['workspace.intent', 'context.compact', 'memory.extract'],
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    title: 'Read & Search Courses',
    goal: 'Reads PDFs or diagrams and pulls exact course passages to cite.',
    featureIds: ['retrieval.query', 'document.ocr'],
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    title: 'Explain, Quiz, or Solve',
    goal: 'Runs the right study mode and model for explanations, hints, or step-by-step solving.',
    featureIds: ['study.explain', 'study.hint', 'study.summary', 'study.quiz', 'study.solve', 'study.verify'],
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    title: 'Independent Verification',
    goal: 'Cross-checks math, diagrams, and proofs with a separate verifier family before publishing.',
    featureIds: ['verify.v2', 'verify.visual_fidelity', 'verify.v3'],
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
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
  externalBlocked,
  onNavigate,
}: AiStudioOverviewCleanProps) {
  const router = useRouter();
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subTab, setSubTab] = useState<StudioSubTab>('workflow');
  const [openStageId, setOpenStageId] = useState<string>(WORKFLOW_STAGES[0].id);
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

  return (
    <div className="space-y-11" data-testid="ai-studio-v83-policy-panel">
      {/* Pure Minimalist Typographic KPI Row — Exact 2-line silhouette, bigger & bolder */}
      <section
        aria-label="Key AI status"
        className="border-y border-white/[0.10] py-7 grid grid-cols-2 lg:grid-cols-4 gap-7 lg:gap-0 lg:divide-x lg:divide-white/[0.09]"
      >
        <div className="lg:pr-7 space-y-2">
          <div className="text-[15px] font-semibold text-zinc-400">AI Power</div>
          <div className="flex items-baseline gap-3.5">
            <span
              className={`text-[28px] sm:text-3xl font-extrabold tracking-tight ${
                externalBlocked ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {externalBlocked ? 'Paused' : 'Live'}
            </span>
            {canTogglePower && (
              <button
                type="button"
                onClick={() => {
                  setSwitchFeedback(null);
                  setPowerModalOpen(true);
                }}
                className="text-[15px] font-bold text-[#38bdf8] hover:text-sky-300 transition-colors cursor-pointer"
              >
                {externalBlocked ? 'Turn on' : 'Switch'}
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className="lg:px-7 text-left space-y-2 group cursor-pointer"
        >
          <div className="text-[15px] font-semibold text-zinc-400 group-hover:text-zinc-200 transition-colors">
            Monthly Budget
          </div>
          <div className="text-[28px] sm:text-3xl font-extrabold font-space text-white tabular-nums tracking-tight group-hover:text-[#38bdf8] transition-colors">
            {overview.budget.policyConfigured ? formatSimpleDollars(overview.budget.globalCapMicroUsd) : '$0.00'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className="lg:px-7 text-left space-y-2 group cursor-pointer"
        >
          <div className="text-[15px] font-semibold text-zinc-400 group-hover:text-zinc-200 transition-colors">
            Active Models
          </div>
          <div className="text-[28px] sm:text-3xl font-extrabold font-space text-white tabular-nums tracking-tight group-hover:text-[#38bdf8] transition-colors">
            {approvedEndpoints.length} active
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className="lg:pl-7 text-left space-y-2 group cursor-pointer"
        >
          <div className="text-[15px] font-semibold text-zinc-400 group-hover:text-zinc-200 transition-colors">
            Live Setup
          </div>
          <div className="text-[28px] sm:text-3xl font-extrabold text-white tracking-tight group-hover:text-[#38bdf8] transition-colors">
            {overview.activeConfig.versionNumber !== null ? `Version ${overview.activeConfig.versionNumber}` : 'Local Only'}
          </div>
        </button>
      </section>

      {/* Single Combined Toolbar: Tabs (left) + Profile Select & Preview Active (right) */}
      <section className="space-y-6">
        <div className="border-b border-white/[0.10] flex flex-wrap items-center justify-between gap-4 pb-4">
          <div className="flex flex-wrap items-center gap-7">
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
                aria-pressed={subTab === tab.id}
                onClick={() => setSubTab(tab.id)}
                className={`text-[17px] tracking-tight cursor-pointer transition-colors ${
                  subTab === tab.id ? 'text-white font-extrabold' : 'text-zinc-400 hover:text-white font-semibold'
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
              className="h-10 rounded-xl border border-white/[0.16] bg-[#060609] px-4 text-[15px] font-bold text-white focus:border-white/40 cursor-pointer"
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
              className={`h-10 rounded-xl border px-4 text-[15px] font-bold cursor-pointer transition-colors ${
                simulateQualifiedPreview
                  ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-300'
                  : 'border-white/[0.16] bg-[#060609] text-zinc-200 hover:text-white hover:border-white/30'
              }`}
            >
              {simulateQualifiedPreview ? 'Preview: Active' : 'Preview Active'}
            </button>
          </div>
        </div>

        {/* TAB 1: CRISP 01-05 HAIRLINE WORKFLOW (Exact clean screenshot silhouette, bigger & bolder) */}
        {subTab === 'workflow' && (
          <div className="divide-y divide-white/[0.09]">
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
                    onClick={() => setOpenStageId(isOpen ? '' : stage.id)}
                    className="w-full py-5 px-2 text-left flex items-center justify-between gap-4 hover:bg-white/[0.025] transition-colors cursor-pointer rounded-xl"
                  >
                    <div className="flex items-baseline gap-4 min-w-0">
                      <span
                        className={`font-space text-[15px] font-extrabold tabular-nums shrink-0 ${
                          isOpen ? 'text-white' : onCount > 0 ? 'text-emerald-400' : 'text-zinc-500'
                        }`}
                      >
                        0{stage.stepNumber}
                      </span>
                      <div className="min-w-0">
                        <span className="text-lg sm:text-[19px] font-extrabold text-white tracking-tight">
                          {stage.title}
                        </span>
                        <span className="hidden md:inline text-[15px] font-medium text-zinc-400 ml-3.5">
                          {stage.goal}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-3.5 shrink-0">
                      <span
                        className={`text-[15px] font-bold tabular-nums ${
                          onCount > 0 ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {onCount}/{stageFeatures.length}
                      </span>
                      {isOpen ? (
                        <ChevronUp className="w-5 h-5 text-white" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-zinc-400" />
                      )}
                    </div>
                  </button>

                  {isOpen && (
                    <div
                      className="pb-5 pl-11 pr-2 divide-y divide-white/[0.07]"
                      data-testid="v83-feature-switches-grid"
                    >
                      {stageFeatures.map(sw => {
                        const meta = getFeatureMeta(sw.featureId);
                        const isActive = sw.effectiveStatus === 'available';
                        return (
                          <div key={sw.featureId} className="py-4 flex items-center justify-between gap-4">
                            <div className="space-y-0.5 min-w-0">
                              <div className="text-[17px] font-bold text-white">{meta.title}</div>
                              <div className="text-[15px] text-zinc-400 leading-relaxed">{meta.summary}</div>
                            </div>
                            <span
                              className={`text-[15px] font-bold shrink-0 ${
                                isActive ? 'text-emerald-400' : 'text-zinc-400'
                              }`}
                            >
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

        {/* TAB 2: 13 DECIDERS */}
        {subTab === 'deciders' && (
          <div className="divide-y divide-white/[0.08]" data-testid="v83-deciders-grid">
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
                    className="w-full py-5 px-2 text-left flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.025] transition-colors cursor-pointer rounded-xl"
                  >
                    <div className="space-y-0.5 min-w-0 max-w-2xl">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-[17px] font-bold text-white">{meta.title}</span>
                        {stage && (
                          <span className="text-sm font-bold text-zinc-500">Step 0{stage.stepNumber}</span>
                        )}
                      </div>
                      <p className="text-[15px] text-zinc-400">{meta.summary}</p>
                    </div>
                    <div className="flex items-center gap-3.5 shrink-0">
                      <span className={`text-[15px] font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                        {d.enabled ? 'Active' : 'Off'}
                      </span>
                      {isOpen ? (
                        <ChevronUp className="w-5 h-5 text-white" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-zinc-400" />
                      )}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="px-2 pb-4 pt-1 flex flex-wrap gap-8 text-[15px] text-zinc-300">
                      <span>
                        Threshold:{' '}
                        <strong className="font-space font-extrabold text-white tabular-nums">
                          {d.threshold.toFixed(2)}
                        </strong>
                      </span>
                      <span>
                        Max retries:{' '}
                        <strong className="font-space font-extrabold text-white tabular-nums">
                          {d.maxEscalations}
                        </strong>
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 3: 2026 CANDIDATES */}
        {subTab === 'candidates' && (
          <div className="divide-y divide-white/[0.08]" data-testid="v83-candidates-list">
            {currentView.candidateModels.map(m => (
              <div key={m.templateId} className="py-5 px-2 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0 max-w-2xl">
                  <div className="text-[17px] font-bold text-white">{m.label}</div>
                  <div className="text-[15px] text-zinc-400">
                    <strong className="font-semibold text-zinc-200">{m.provider}</strong> · {humanizeId(m.role)}
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-2 text-[15px] font-bold shrink-0 ${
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
              <div className="text-lg font-extrabold text-white">
                Per-Question Estimate ({currentView.label})
              </div>
              <div className="inline-flex items-center rounded-xl border border-white/[0.14] bg-[#060609] p-1 gap-1">
                {([550, 800] as const).map(bps => (
                  <button
                    key={bps}
                    type="button"
                    aria-pressed={fundingFeeBps === bps}
                    onClick={() => setFundingFeeBps(bps)}
                    className={`rounded-lg px-4 py-1.5 text-[15px] font-bold tabular-nums transition-colors cursor-pointer ${
                      fundingFeeBps === bps ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    {(bps / 100).toFixed(1)}% fee
                  </button>
                ))}
              </div>
            </div>

            <div className="border-y border-white/[0.10] divide-y divide-white/[0.08]">
              <div className="py-5 px-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Baseline (Lean)</div>
                  <div className="text-[15px] text-zinc-400 tabular-nums">
                    Provider fee: {formatCompactBigIntUsd(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-extrabold font-space text-white tabular-nums">
                  {formatCompactBigIntUsd(costDiffPreview.diff.baselineMicroUsd)}
                </div>
              </div>

              <div className="py-5 px-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">{currentView.label}</div>
                  <div className="text-[15px] text-zinc-400 tabular-nums">
                    With fee: {formatCompactBigIntUsd(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-extrabold font-space text-white tabular-nums">
                  {formatCompactBigIntUsd(costDiffPreview.diff.candidateMicroUsd)}
                </div>
              </div>

              <div className="py-5 px-2 flex items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Extra vs Lean</div>
                  <div className="text-[15px] text-zinc-400 tabular-nums">
                    {costDiffPreview.diff.addedLeafIds.length} additional stages
                  </div>
                </div>
                <div className="text-2xl font-extrabold font-space text-[#38bdf8] tabular-nums">
                  {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
                  {formatCompactBigIntUsd(costDiffPreview.diff.deltaMicroUsd)}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* REAL WORKING AI POWER CONTROLS MODAL */}
      {powerModalOpen && (
        <div role="dialog" aria-modal="true" aria-label="AI Power Controls" className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm" onClick={() => setPowerModalOpen(false)} aria-hidden="true" />
          <div className="relative z-10 w-full max-w-2xl rounded-2xl border border-white/[0.14] bg-[#060609] shadow-[0_32px_70px_-16px_rgba(0,0,0,0.95)] overflow-hidden">
            <div className="px-7 py-6 border-b border-white/[0.08] flex items-start justify-between gap-4">
              <div>
                <h3 className="text-2xl font-extrabold text-white tracking-tight">AI Power Controls</h3>
                <p className="mt-1 text-[15px] text-zinc-300">
                  Turn core AI systems on or off immediately. Every change is logged.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPowerModalOpen(false)}
                aria-label="Close AI Power Controls"
                className="w-10 h-10 rounded-full border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-7 space-y-6">
              {switchFeedback && (
                <div
                  role={switchFeedback.kind === 'error' ? 'alert' : 'status'}
                  className={`rounded-xl border px-4 py-3.5 text-[15px] font-bold ${
                    switchFeedback.kind === 'error'
                      ? 'border-red-500/35 bg-red-500/10 text-red-200'
                      : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  }`}
                >
                  {switchFeedback.text}
                </div>
              )}

              <div className="divide-y divide-white/[0.08] border-y border-white/[0.09]">
                {overview.emergencyControls.map(ctrl => {
                  const copy = CONTROL_COPY[ctrl.controlKey] ?? {
                    title: humanizeId(ctrl.controlKey),
                    description: ctrl.reason,
                  };
                  const nextDisabled = !ctrl.disabled;
                  const allowed = nextDisabled ? canDisable : canReenable;
                  const isBusy = busySwitchKey === ctrl.controlKey;
                  return (
                    <div key={ctrl.controlKey} className="py-5 flex flex-wrap items-center justify-between gap-4">
                      <div className="space-y-1 max-w-md">
                        <div className="flex items-center gap-2.5">
                          <span className={`w-2.5 h-2.5 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`} />
                          <span className="text-[17px] font-bold text-white">{copy.title}</span>
                        </div>
                        <p className="text-[15px] text-zinc-400 pl-5">{copy.description}</p>
                      </div>

                      {allowed ? (
                        <button
                          type="button"
                          disabled={busySwitchKey !== null}
                          onClick={() => void toggleEmergencyControl(ctrl.controlKey, nextDisabled)}
                          className={`rounded-full px-5 py-2 text-[15px] font-bold transition-colors disabled:opacity-50 cursor-pointer shrink-0 ${
                            nextDisabled
                              ? 'border border-red-500/40 bg-red-500/15 hover:bg-red-500/25 text-red-200'
                              : 'bg-white hover:bg-zinc-200 text-black'
                          }`}
                        >
                          {isBusy ? 'Saving...' : nextDisabled ? 'Turn Off' : 'Turn On'}
                        </button>
                      ) : (
                        <span className="text-sm font-semibold text-zinc-500">Owner only</span>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="space-y-3">
                <label className="block text-[15px] font-bold text-zinc-200">
                  Short note (saved in audit log)
                  <input
                    type="text"
                    value={switchReason}
                    onChange={e => setSwitchReason(e.target.value)}
                    maxLength={200}
                    className="mt-2 w-full h-11 rounded-xl border border-white/[0.14] bg-black px-4 text-[15px] text-white focus:border-white/40"
                  />
                </label>

                {canReenable && (
                  <label className="inline-flex items-center gap-2.5 text-[15px] text-zinc-300 cursor-pointer">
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
