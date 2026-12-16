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
    title: 'Understand the Request',
    goal: 'Identifies what you are asking, matches the right subject, and keeps long chats concise.',
    featureIds: ['workspace.intent', 'context.compact', 'memory.extract'],
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    title: 'Read & Search Courses',
    goal: 'Reads PDFs, handwriting, or diagrams and finds the exact course passages to cite.',
    featureIds: ['retrieval.query', 'document.ocr'],
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    title: 'Explain, Quiz, or Solve',
    goal: 'Picks the right study mode and AI model to explain concepts, give hints, or solve step-by-step.',
    featureIds: ['study.explain', 'study.hint', 'study.summary', 'study.quiz', 'study.solve', 'study.verify'],
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    title: 'Check Scientific Accuracy',
    goal: 'Double-checks calculations, diagrams, and proofs with an independent verifier before answering.',
    featureIds: ['verify.v2', 'verify.visual_fidelity', 'verify.v3'],
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
    title: 'Workspace Actions',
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

const CONTROL_COPY: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  external_inference_disabled: {
    title: 'External AI Models',
    description: 'Allows GetStudy to send questions to approved AI models (like Qwen or DeepSeek).',
  },
  global_ai_disabled: {
    title: 'Global AI System',
    description: 'Master switch for all AI features across the workspace.',
  },
  ingestion_disabled: {
    title: 'Document Indexing',
    description: 'Allows uploaded course PDFs to be read and indexed for AI search.',
  },
};

const FEATURE_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  'retrieval.query': {
    title: 'Course Evidence Search',
    summary: 'Searches your uploaded PDFs and notes to ground answers in your real course.',
  },
  'document.ocr': {
    title: 'PDF & Diagram Reading',
    summary: 'Reads equations, handwritten pages, tables, and graphs from scanned files.',
  },
  'verify.v2': {
    title: 'Independent Solution Check',
    summary: 'Verifies calculations, units, and proof steps using a second model family.',
  },
  'verify.visual_fidelity': {
    title: 'Visual Figure Check',
    summary: 'Confirms numbers and labels read from diagrams match the original image.',
  },
  'verify.v3': {
    title: 'Deep Proof Audit (V3)',
    summary: 'Escalates unusually hard or disputed STEM proofs to a stronger verifier.',
  },
  'context.compact': {
    title: 'Long Chat Compaction',
    summary: 'Summarizes long conversations so replies stay focused and affordable.',
  },
  'workspace.intent': {
    title: 'Action Request Detection',
    summary: 'Spots when you ask the AI to organize tasks, sessions, exams, or flashcards.',
  },
  'workspace.create_task': {
    title: 'Create Tasks',
    summary: 'Drafts new study tasks with due dates for your one-click confirmation.',
  },
  'workspace.refine_task': {
    title: 'Refine Tasks',
    summary: 'Suggests clearer titles, dates, or notes without editing silently.',
  },
  'workspace.decompose_task': {
    title: 'Break Down Big Tasks',
    summary: 'Splits large assignments into smaller, actionable steps you can approve.',
  },
  'workspace.create_session': {
    title: 'Schedule Study Sessions',
    summary: 'Proposes revision blocks on your calendar around classes and exams.',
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
    summary: 'Builds an adaptive exam countdown schedule across all subjects.',
  },
  'study.explain': {
    title: 'Concept Explanations',
    summary: 'Explains theorems and chapters step-by-step using your course context.',
  },
  'study.hint': {
    title: 'Guided Exercise Hints',
    summary: 'Gives progressive hints so you solve exercises yourself without spoilers.',
  },
  'study.summary': {
    title: 'Chapter Summaries',
    summary: 'Condenses chapters into structured takeaways and key formulas.',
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
    summary: 'Reviews your attempted solution line-by-line and pinpoints mistakes.',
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
  intent: { title: 'Intent Detection', summary: 'Decides between explanation, exercise solving, or workspace actions.' },
  scope: { title: 'Course Matching', summary: 'Pins search to the right subject, chapter, and uploaded files.' },
  difficulty_risk: { title: 'Difficulty Check', summary: 'Escalates hard math, physics, or chemistry problems to stricter checks.' },
  skill: { title: 'Study Mode Picker', summary: 'Selects the matching study prompt and formatting structure.' },
  model: { title: 'Model Selector', summary: 'Picks the primary or backup model within your budget cap.' },
  read_extract: { title: 'PDF Reader Mode', summary: 'Chooses fast text reading vs visual diagram extraction.' },
  retrieve: { title: 'Passage Finder', summary: 'Pulls the most relevant course passages and formulas.' },
  rerank_recover: { title: 'Missing Evidence Recovery', summary: 'Runs a second search if initial course citations look weak.' },
  verify: { title: 'Accuracy Verifier', summary: 'Checks equations, units, and proof steps before publishing.' },
  repair: { title: 'Auto-Repair', summary: 'Fixes flagged mistakes in a bounded retry before showing the answer.' },
  memory_extract_use: { title: 'Preference Filter', summary: 'Applies saved study preferences while honoring privacy resets.' },
  tools: { title: 'Action Drafter', summary: 'Turns requests into explicit one-click confirmation drafts.' },
  long_job: { title: 'Background Runner', summary: 'Sends heavy multi-step problems to durable background workers.' },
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
      return 'Paused by AI Power';
    case 'unqualified':
      return 'Not live yet';
    case 'unimplemented':
      return 'Planned later';
    case 'blocked_dependency':
      return 'Needs earlier step';
    case 'not_entitled':
      return 'Not in this mode';
    case 'budget_blocked':
      return 'Budget reached';
    default:
      return 'Off';
  }
}

function explainLockReason(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Included and ready to run in this profile.';
    case 'emergency_stopped':
      return 'Turn on "External AI Models" in AI Power above to allow live responses.';
    case 'unqualified':
      return 'Built and tested locally, kept off until you approve a model and go live. Toggle "Preview active mode" to see how this profile looks once live.';
    case 'unimplemented':
      return 'Intentionally saved for a later release once real usage calls for it.';
    case 'blocked_dependency':
      return 'Turns on automatically as soon as its required earlier step is active.';
    case 'not_entitled':
      return 'Left out of this lighter mode to keep answers fast and cheap.';
    default:
      return 'Currently off under the active safety settings.';
  }
}

function friendlyApiError(code: unknown): string {
  const s = typeof code === 'string' ? code : '';
  if (s.includes('mfa') || s.includes('aal2') || s.includes('step_up')) {
    return 'Turning AI back on requires 2-factor authentication (TOTP) on your owner account for security.';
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
      setSwitchFeedback({
        kind: 'ok',
        text: `${label} is now ${nextDisabled ? 'Paused' : 'Live'}.`,
      });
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
    <div className="space-y-12" data-testid="ai-studio-v83-policy-panel">
      {/* ZONE 1: Bold, High-Value 2x2 Status Cards — Big numbers, clear meaning, direct actions */}
      <section aria-label="Key AI status" className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Card 1: AI Power (Real interactive trigger!) */}
        <div
          className={`${CARD_SURFACE} p-7 sm:p-8 flex flex-col justify-between gap-6 ${
            externalBlocked ? 'border-red-500/30' : 'border-emerald-500/25'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-bold text-zinc-200">AI Power</span>
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-sm font-bold ${
                externalBlocked
                  ? 'border-red-500/35 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              <span className={`w-2 h-2 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`} />
              <span>{externalBlocked ? 'Kill Switch Active' : 'Running'}</span>
            </span>
          </div>

          <div className="space-y-1.5">
            <div
              className={`text-4xl font-extrabold tracking-tight ${
                externalBlocked ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {externalBlocked ? 'Paused' : 'Live'}
            </div>
            <p className="text-base text-zinc-300 leading-relaxed">
              {externalBlocked
                ? 'External AI models are turned off to keep spend at $0.'
                : 'Approved AI models can answer student questions.'}
            </p>
          </div>

          <div className="pt-4 border-t border-white/[0.07] flex items-center justify-between gap-3">
            {canTogglePower ? (
              <button
                type="button"
                onClick={() => {
                  setSwitchFeedback(null);
                  setPowerModalOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-5 py-2.5 text-[15px] font-bold text-black transition-all active:scale-95 cursor-pointer"
              >
                <Power className="w-4 h-4" />
                <span>{externalBlocked ? 'Turn On / Controls' : 'Power Controls'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onNavigate('safety')}
                className="inline-flex items-center gap-1.5 text-[15px] font-bold text-[#38bdf8] hover:text-sky-300 cursor-pointer"
              >
                <span>View Safety Switches</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate('safety')}
              className="text-sm font-semibold text-zinc-400 hover:text-white transition-colors cursor-pointer"
            >
              Audit Log →
            </button>
          </div>
        </div>

        {/* Card 2: Monthly Budget */}
        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className={`${CARD_SURFACE} p-7 sm:p-8 text-left hover:border-white/30 hover:bg-white/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-6`}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-bold text-zinc-200">Monthly Budget</span>
            <span className="text-sm font-semibold text-zinc-400">{overview.budget.periodKeyUtc}</span>
          </div>

          <div className="space-y-1.5">
            <div className="text-4xl font-extrabold font-space text-white tracking-tight tabular-nums">
              {overview.budget.policyConfigured
                ? formatSimpleDollars(overview.budget.globalCapMicroUsd)
                : '$0.00'}
            </div>
            <p className="text-base text-zinc-300">
              {overview.budget.policyConfigured
                ? `${formatSimpleDollars(overview.budget.totalExposureMicroUsd)} used this month`
                : 'No spending limit set yet'}
            </p>
          </div>

          <div className="pt-4 border-t border-white/[0.07] flex items-center justify-between text-[15px] font-bold text-[#38bdf8] group-hover:text-sky-300">
            <span>{overview.budget.policyConfigured ? 'Adjust Budget' : 'Set Monthly Limit'}</span>
            <ChevronRight className="w-5 h-5 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>

        {/* Card 3: Active Models */}
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className={`${CARD_SURFACE} p-7 sm:p-8 text-left hover:border-white/30 hover:bg-white/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-6`}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-bold text-zinc-200">Active Models</span>
            <span className={`text-sm font-bold ${approvedEndpoints.length > 0 ? 'text-emerald-400' : 'text-zinc-400'}`}>
              {approvedEndpoints.length > 0 ? 'Ready' : 'None Approved'}
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="text-4xl font-extrabold font-space text-white tracking-tight tabular-nums">
              {approvedEndpoints.length} {approvedEndpoints.length === 1 ? 'Model' : 'Models'}
            </div>
            <p className="text-base text-zinc-300">
              {approvedEndpoints.length > 0
                ? `${approvedEndpoints[0].provider} · ${approvedEndpoints[0].endpointId}`
                : 'Approve an AI model to start answering questions.'}
            </p>
          </div>

          <div className="pt-4 border-t border-white/[0.07] flex items-center justify-between text-[15px] font-bold text-[#38bdf8] group-hover:text-sky-300">
            <span>{approvedEndpoints.length > 0 ? 'Manage Models' : 'Add a Model'}</span>
            <ChevronRight className="w-5 h-5 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>

        {/* Card 4: Live Setup */}
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className={`${CARD_SURFACE} p-7 sm:p-8 text-left hover:border-white/30 hover:bg-white/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-6`}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-bold text-zinc-200">Live Setup</span>
            <span className={`text-sm font-bold ${overview.activeConfig.versionNumber !== null ? 'text-emerald-400' : 'text-zinc-400'}`}>
              {overview.activeConfig.versionNumber !== null ? 'Published' : 'Draft Mode'}
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="text-4xl font-extrabold text-white tracking-tight">
              {overview.activeConfig.versionNumber !== null
                ? `Version ${overview.activeConfig.versionNumber}`
                : 'Local Only'}
            </div>
            <p className="text-base text-zinc-300 truncate">
              {activeRouting?.routineTutorEndpointId
                ? `Primary tutor: ${activeRouting.routineTutorEndpointId}`
                : 'No live routing version published yet.'}
            </p>
          </div>

          <div className="pt-4 border-t border-white/[0.07] flex items-center justify-between text-[15px] font-bold text-[#38bdf8] group-hover:text-sky-300">
            <span>Configure Routing</span>
            <ChevronRight className="w-5 h-5 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>
      </section>

      {/* ZONE 2: Clear Mode Selector & Honest Preview Toggle */}
      <section aria-label="AI workflow configuration" className="space-y-6">
        <div className="space-y-2">
          <h2 className="text-2xl sm:text-[28px] font-extrabold text-white tracking-[-0.025em]">
            How Your AI Works
          </h2>
          <p className="text-base text-zinc-300 leading-relaxed max-w-3xl">
            Features turn on automatically based on your mode and AI Power switch. Pick a mode to inspect its 5-step flow.
          </p>
        </div>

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

          <button
            type="button"
            role="switch"
            aria-checked={simulateQualifiedPreview}
            onClick={() => setSimulateQualifiedPreview(prev => !prev)}
            className="inline-flex items-center gap-3 rounded-full border border-white/[0.12] bg-[#060609] hover:border-white/25 px-4 py-2 text-[15px] font-semibold text-zinc-200 transition-colors cursor-pointer"
          >
            <span
              className={`w-10 h-6 rounded-full p-1 transition-colors flex items-center ${
                simulateQualifiedPreview ? 'bg-emerald-500 justify-end' : 'bg-white/[0.14] justify-start'
              }`}
              aria-hidden="true"
            >
              <span className="w-4 h-4 rounded-full bg-white shadow-sm" />
            </span>
            <span>Preview active mode</span>
          </button>
        </div>

        <p className="text-base text-zinc-300 leading-relaxed max-w-3xl">
          <span className="font-bold text-white">{currentView.label}:</span> {currentView.description}{' '}
          <span className={currentView.availableFeatureCount > 0 ? 'text-emerald-400 font-semibold' : 'text-zinc-400'}>
            ({currentView.availableFeatureCount} of {currentView.featureSwitches.length} enabled
            {simulateQualifiedPreview ? ' in preview' : ''})
          </span>
        </p>

        {/* ZONE 3: Clean Tabbed Workspace */}
        <div className="border-b border-white/[0.09] flex flex-wrap items-center gap-x-8 gap-y-2 pt-2">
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

        {/* TAB 1: CLEAN 5-STEP VERTICAL WORKFLOW */}
        {subTab === 'workflow' && (
          <div className={`${CARD_SURFACE} divide-y divide-white/[0.08] overflow-hidden`}>
            {WORKFLOW_STAGES.map(stage => {
              const stageFeatures = stage.featureIds
                .map(id => featureById.get(id))
                .filter((x): x is StudioFeatureSwitchCard => Boolean(x));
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
                        className={`mt-0.5 inline-flex items-center justify-center w-9 h-9 rounded-full text-[15px] font-extrabold font-space shrink-0 ${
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
                        className={`text-[15px] font-bold tabular-nums ${
                          onCount > 0 ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {onCount} / {stageFeatures.length} on
                      </span>
                      {isStageOpen ? (
                        <ChevronUp className="w-5 h-5 text-white" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-zinc-400" />
                      )}
                    </div>
                  </button>

                  {isStageOpen && (
                    <div
                      className="border-t border-white/[0.07] bg-black/45 divide-y divide-white/[0.06]"
                      data-testid="v83-feature-switches-grid"
                    >
                      {stageFeatures.map(sw => {
                        const meta = getFeatureMeta(sw.featureId);
                        const isActive = sw.effectiveStatus === 'available';
                        const isDetailOpen = expandedFeatureId === sw.featureId;
                        return (
                          <div key={sw.featureId} className="px-7 sm:pl-[80px] py-4 space-y-2.5">
                            <div className="flex flex-wrap items-start justify-between gap-4">
                              <div className="space-y-1 min-w-0 max-w-2xl">
                                <div className="flex items-center gap-2.5">
                                  <span
                                    className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                                      isActive ? 'bg-emerald-400' : 'bg-zinc-600'
                                    }`}
                                    aria-hidden="true"
                                  />
                                  <span className="text-base sm:text-[17px] font-bold text-white">
                                    {meta.title}
                                  </span>
                                </div>
                                <p className="text-[15px] text-zinc-400 leading-relaxed pl-5">
                                  {meta.summary}
                                </p>
                              </div>

                              <div className="flex items-center gap-4 shrink-0 pl-5 sm:pl-0">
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
                                  {isDetailOpen ? 'Hide' : 'Details'}
                                </button>
                              </div>
                            </div>

                            {isDetailOpen && (
                              <div className="ml-5 rounded-xl border border-white/[0.08] bg-[#060609] px-4 py-3.5 space-y-1.5 text-[15px]">
                                <p className="text-zinc-200 leading-relaxed">
                                  {explainLockReason(sw.reasonCode)}
                                </p>
                                {sw.blockingDependencies.length > 0 && (
                                  <p className="text-amber-300 text-sm font-medium">
                                    Requires: {sw.blockingDependencies.map(id => getFeatureMeta(id).title).join(', ')}
                                  </p>
                                )}
                              </div>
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

        {/* TAB 2: 13 DECIDERS */}
        {subTab === 'deciders' && (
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
                    className="w-full px-7 py-5 text-left flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.025] transition-colors cursor-pointer"
                  >
                    <div className="space-y-1 min-w-0 max-w-2xl">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-[17px] font-bold text-white">{meta.title}</span>
                        {stage && <span className="text-sm font-medium text-zinc-400">Step {stage.stepNumber}</span>}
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
                        <span className="text-zinc-400">Confidence threshold: </span>
                        <span className="font-bold font-space text-white tabular-nums">{d.threshold.toFixed(2)}</span>
                      </div>
                      <div>
                        <span className="text-zinc-400">Max retries: </span>
                        <span className="font-bold font-space text-white tabular-nums">{d.maxEscalations}</span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 3: 2026 CANDIDATES */}
        {subTab === 'candidates' && (
          <div className={`${CARD_SURFACE} divide-y divide-white/[0.07]`} data-testid="v83-candidates-list">
            {currentView.candidateModels.map(m => (
              <div key={m.templateId} className="px-7 py-5 flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1 min-w-0 max-w-2xl">
                  <div className="text-[17px] font-bold text-white">{m.label}</div>
                  <div className="text-[15px] text-zinc-400">
                    {m.provider} · {humanizeId(m.role)}
                  </div>
                  {m.blockingReasons.length > 0 && (
                    <div className="text-sm text-amber-300 pt-0.5">
                      Locked until approved in Models &amp; Routing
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
                Estimated Cost Per Question ({currentView.label})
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

            <div className={`${CARD_SURFACE} divide-y divide-white/[0.08]`}>
              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Baseline (Lean)</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    Provider fee: {formatCompactBigIntUsd(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-extrabold font-space text-white tabular-nums">
                  {formatCompactBigIntUsd(costDiffPreview.diff.baselineMicroUsd)}
                </div>
              </div>

              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">{currentView.label}</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    Total with fee: {formatCompactBigIntUsd(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
                  </div>
                </div>
                <div className="text-2xl font-extrabold font-space text-white tabular-nums">
                  {formatCompactBigIntUsd(costDiffPreview.diff.candidateMicroUsd)}
                </div>
              </div>

              <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-[17px] font-bold text-white">Extra Cost vs Lean</div>
                  <div className="text-sm text-zinc-400 tabular-nums">
                    {costDiffPreview.diff.addedLeafIds.length} extra billable stages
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

      {/* REAL WORKING POWER CONTROLS MODAL */}
      {powerModalOpen && (
        <div role="dialog" aria-modal="true" aria-label="AI Power Controls" className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
          <div className="fixed inset-0 bg-black/80 backdrop-blur-sm" onClick={() => setPowerModalOpen(false)} aria-hidden="true" />
          <div className="relative z-10 w-full max-w-2xl rounded-2xl border border-white/[0.14] bg-[#060609] shadow-[0_32px_70px_-16px_rgba(0,0,0,0.95)] overflow-hidden">
            <div className="px-7 py-6 border-b border-white/[0.08] flex items-start justify-between gap-4">
              <div>
                <h3 className="text-2xl font-extrabold text-white tracking-tight">AI Power Controls</h3>
                <p className="mt-1 text-[15px] text-zinc-400">
                  Turn core AI systems on or off immediately. Changes are logged automatically.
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
                  className={`rounded-xl border px-4 py-3.5 text-[15px] font-semibold ${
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
                    <div key={ctrl.controlKey} className="p-5 flex flex-wrap items-center justify-between gap-4">
                      <div className="space-y-1 max-w-md">
                        <div className="flex items-center gap-2.5">
                          <span
                            className={`w-2.5 h-2.5 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                            aria-hidden="true"
                          />
                          <span className="text-[17px] font-bold text-white">{copy.title}</span>
                        </div>
                        <p className="text-sm text-zinc-400 leading-relaxed pl-5">{copy.description}</p>
                      </div>

                      {allowed ? (
                        <button
                          type="button"
                          disabled={busySwitchKey !== null}
                          onClick={() => void toggleEmergencyControl(ctrl.controlKey, nextDisabled)}
                          className={`rounded-full px-5 py-2 text-sm font-bold transition-colors disabled:opacity-50 cursor-pointer shrink-0 ${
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
                <label className="block text-sm font-semibold text-zinc-300">
                  Short note (saved in audit log)
                  <input
                    type="text"
                    value={switchReason}
                    onChange={e => setSwitchReason(e.target.value)}
                    maxLength={200}
                    className="mt-1.5 w-full h-11 rounded-xl border border-white/[0.14] bg-black px-4 text-[15px] text-white focus:border-white/40"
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
