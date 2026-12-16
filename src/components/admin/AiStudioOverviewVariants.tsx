'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Info,
  Lock,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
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

export type StudioUxVariant = 'focus' | 'guided' | 'studio';

interface AiStudioOverviewVariantsProps {
  readonly variant: StudioUxVariant;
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

const DECIDER_META: Readonly<Record<string, { readonly title: string; readonly summary: string }>> = {
  intent: { title: 'Intent Classification', summary: 'Detects whether the student is asking for a concept explanation, exercise solution, or workspace action.' },
  scope: { title: 'Course & Document Scope', summary: 'Pins the answer to the right subject, chapter, and uploaded files.' },
  difficulty_risk: { title: 'Difficulty & Risk', summary: 'Escalates high-stakes math, physics, or chemistry problems to stronger verification.' },
  skill: { title: 'Skill Selection', summary: 'Chooses the matching specialized study prompt and formatting rules.' },
  model: { title: 'Model Routing', summary: 'Selects the primary or fallback model within the active budget and profile.' },
  read_extract: { title: 'PDF Read & Extract', summary: 'Decides between fast text extraction and multimodal page/diagram reading.' },
  retrieve: { title: 'Evidence Retrieval', summary: 'Finds the most relevant passages and formulas from indexed course notes.' },
  rerank_recover: { title: 'Rerank & Recovery', summary: 'Recovers missed citations when initial evidence coverage is weak.' },
  verify: { title: 'Scientific Verification', summary: 'Checks calculations, units, and required proof obligations before publishing.' },
  repair: { title: 'Answer Repair', summary: 'Fixes flagged errors in a bounded retry without leaking broken drafts.' },
  memory_extract_use: { title: 'Memory Policy', summary: 'Applies student study preferences while respecting privacy revocations.' },
  tools: { title: 'Workspace Action Tools', summary: 'Creates explicit approval proposals for tasks, sessions, exams, and flashcards.' },
  long_job: { title: 'Long-Running Jobs', summary: 'Routes heavy multi-step exercises to durable background workers.' },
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
      return 'Paused by kill switch';
    case 'unqualified':
      return 'Pending qualification';
    case 'unimplemented':
      return 'Planned';
    case 'blocked_dependency':
      return 'Waiting on dependency';
    case 'not_entitled':
      return 'Not in profile';
    case 'budget_blocked':
      return 'Budget cap reached';
    case 'stale_policy':
      return 'Stale policy';
    case 'disabled_by_scope':
      return 'Disabled by scope';
    case 'invalid_limits':
      return 'Invalid limits';
    default:
      return humanizeId(reasonCode);
  }
}

function InfoPopover({
  label,
  title,
  children,
}: {
  readonly label: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <span
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={e => {
          e.stopPropagation();
          setOpen(prev => !prev);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="w-7 h-7 rounded-full border border-white/[0.10] bg-white/[0.03] hover:bg-white/[0.09] hover:border-white/25 inline-flex items-center justify-center text-zinc-400 hover:text-white transition-colors cursor-pointer"
      >
        <Info className="w-3.5 h-3.5" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="tooltip"
          className="absolute right-0 bottom-full mb-2.5 z-40 w-72 sm:w-80 rounded-2xl border border-white/[0.16] bg-[#0b0b10] p-4 text-left shadow-[0_24px_50px_-12px_rgba(0,0,0,0.95)] pointer-events-none"
        >
          <div className="text-sm font-bold text-white mb-1">{title}</div>
          <div className="text-sm text-zinc-300 leading-relaxed space-y-1.5">{children}</div>
        </div>
      )}
    </span>
  );
}

function StudioPopupModal({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
    >
      <div className="fixed inset-0 bg-black/80 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
      <div className="relative z-10 w-full max-w-3xl max-h-[85vh] flex flex-col rounded-2xl border border-white/[0.12] bg-[#060609] shadow-[0_32px_70px_-16px_rgba(0,0,0,0.95)] overflow-hidden">
        <div className="px-6 sm:px-7 py-5 border-b border-white/[0.08] flex items-start justify-between gap-4 shrink-0">
          <div>
            <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight">{title}</h3>
            {subtitle && <p className="mt-1 text-[15px] text-zinc-400">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            className="w-10 h-10 rounded-full border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.10] flex items-center justify-center text-zinc-200 hover:text-white transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 sm:px-7 py-6">{children}</div>
      </div>
    </div>
  );
}

const CARD_SURFACE =
  'bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)]';

export function AiStudioOverviewVariants({
  variant,
  overview,
  revisions,
  activeRouting,
  externalBlocked,
  disabledControlsCount,
  onNavigate,
}: AiStudioOverviewVariantsProps) {
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subView, setSubView] = useState<PolicySubView>('features');
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);
  const [showAllFeatures, setShowAllFeatures] = useState(false);
  const [guidedPopup, setGuidedPopup] = useState<null | 'switches' | 'activity' | PolicySubView>(null);
  const [inspectorSelection, setInspectorSelection] = useState<
    | { readonly kind: 'feature'; readonly item: StudioFeatureSwitchCard }
    | { readonly kind: 'decider'; readonly item: DeciderPolicy }
    | { readonly kind: 'candidate'; readonly item: StudioCandidateModelCard }
    | null
  >(null);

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
    : currentView.featureSwitches.slice(0, 6);

  // Shared GetStudy-native KPI Cards (matching /dashboard KpiCards.tsx scale & obsidian surface)
  const renderFocusKpiCards = () => (
    <section aria-label="Key AI status" className="space-y-4">
      <h2 className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em] leading-tight">
        System Status
      </h2>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5 sm:gap-6">
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className={`w-full text-left ${CARD_SURFACE} p-6 sm:p-7 flex flex-col justify-between gap-5 hover:border-sky-500/45 hover:bg-sky-500/[0.02] transition-all group cursor-pointer min-h-[184px]`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold tracking-wider text-zinc-200 uppercase">Active Release</span>
            <span
              className={`text-sm font-extrabold tracking-wide uppercase ${
                overview.activeConfig.versionNumber !== null ? 'text-emerald-400' : 'text-zinc-400'
              }`}
            >
              {overview.activeConfig.versionNumber !== null ? 'LIVE' : 'LOCAL ONLY'}
            </span>
          </div>
          <div className="space-y-1">
            <div className="text-2xl sm:text-[28px] font-bold text-white tracking-tight">
              {overview.activeConfig.versionNumber !== null
                ? `Version ${overview.activeConfig.versionNumber}`
                : 'Not configured'}
            </div>
            <div className="text-[15px] font-medium text-zinc-400 truncate">
              {activeRouting?.routineTutorEndpointId
                ? `${activeRouting.routineTutorEndpointId}${
                    activeRouting.routineTutorBackupEndpointId
                      ? ` → ${activeRouting.routineTutorBackupEndpointId}`
                      : ''
                  }`
                : `${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`}
            </div>
          </div>
          <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] text-[15px] font-bold text-[#38bdf8] group-hover:text-sky-300">
            <span>Configure Routing</span>
            <ChevronRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className={`w-full text-left ${CARD_SURFACE} p-6 sm:p-7 flex flex-col justify-between gap-5 hover:border-red-500/45 hover:bg-red-500/[0.02] transition-all group cursor-pointer min-h-[184px]`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold tracking-wider text-zinc-200 uppercase">
              Budget · {overview.budget.periodKeyUtc}
            </span>
            <span
              className={`text-sm font-extrabold tracking-wide uppercase ${
                overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                  ? 'text-emerald-400'
                  : 'text-red-400'
              }`}
            >
              {overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0 ? 'ACTIVE' : '$0 CAP'}
            </span>
          </div>
          <div className="space-y-1">
            <div className="text-2xl sm:text-[28px] font-bold font-space text-white tracking-tight tabular-nums">
              {overview.budget.policyConfigured
                ? formatMicroUsd(overview.budget.globalCapMicroUsd)
                : '$0.00'}
            </div>
            <div className="text-[15px] font-medium text-zinc-400 tabular-nums">
              {overview.budget.policyConfigured
                ? `Spent & pending: ${formatMicroUsd(overview.budget.totalExposureMicroUsd)}`
                : 'Not configured ($0.000000)'}
            </div>
          </div>
          <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] text-[15px] font-bold text-zinc-200 group-hover:text-white">
            <span>Manage Budgets</span>
            <ChevronRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className={`w-full text-left ${CARD_SURFACE} p-6 sm:p-7 flex flex-col justify-between gap-5 hover:border-zinc-500 hover:bg-white/[0.02] transition-all group cursor-pointer min-h-[184px]`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold tracking-wider text-zinc-200 uppercase">Approved Models</span>
            <span
              className={`text-sm font-extrabold tracking-wide uppercase ${
                approvedEndpoints.length > 0 ? 'text-emerald-400' : 'text-zinc-400'
              }`}
            >
              {approvedEndpoints.length > 0 ? 'READY' : 'NONE ACTIVE'}
            </span>
          </div>
          <div className="flex items-center gap-4">
            <ModelProviderBadge
              provider={approvedEndpoints[0]?.provider ?? overview.endpoints[0]?.provider}
              modelRevision={approvedEndpoints[0]?.modelRevision ?? overview.endpoints[0]?.modelRevision}
            />
            <div>
              <div className="text-2xl sm:text-[28px] font-bold font-space text-white tracking-tight tabular-nums">
                {approvedEndpoints.length} active
              </div>
              <div className="mt-0.5 text-[15px] font-medium text-zinc-400 tabular-nums">
                {overview.endpoints.length} registered
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] text-[15px] font-bold text-zinc-200 group-hover:text-white">
            <span>Open Models</span>
            <ChevronRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
          </div>
        </button>
      </div>
    </section>
  );

  // Shared Cost Diff View (big clear numbers, hover popover for funding breakdown)
  const renderCostDiffBlock = () => (
    <div className="space-y-5" data-testid="v83-cost-diff-preview">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <span className="text-base sm:text-lg font-bold text-white">
            Per-Query Cost ({leanBaselineView.label} → {currentView.label})
          </span>
          <InfoPopover label="About per-query cost math" title="Exact BigInt Cost Preview">
            <p>Calculated over unique billable stages with exact integer micro-USD math.</p>
            <p className="text-zinc-400">Provider credit-funding fees are separated from metered model usage.</p>
          </InfoPopover>
        </div>

        <div className="inline-flex items-center rounded-full border border-white/[0.12] bg-[#060609] p-1 gap-1">
          {([550, 800] as const).map(bps => (
            <button
              key={bps}
              type="button"
              aria-pressed={fundingFeeBps === bps}
              onClick={() => setFundingFeeBps(bps)}
              className={`rounded-full px-4 py-1.5 text-sm font-bold tabular-nums transition-colors cursor-pointer ${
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

      <div className="grid sm:grid-cols-3 gap-5">
        <div className={`${CARD_SURFACE} p-6 space-y-2`}>
          <div className="text-sm font-semibold text-zinc-400">Baseline (Lean)</div>
          <div className="text-2xl sm:text-[28px] font-bold font-space text-white tabular-nums">
            {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
          </div>
          <div className="text-sm text-zinc-400 tabular-nums">
            Fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
          </div>
        </div>

        <div className={`${CARD_SURFACE} p-6 space-y-2`}>
          <div className="text-sm font-semibold text-zinc-400">{currentView.label}</div>
          <div className="text-2xl sm:text-[28px] font-bold font-space text-white tabular-nums">
            {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
          </div>
          <div className="text-sm text-zinc-400 tabular-nums">
            Total cash: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
          </div>
        </div>

        <div className={`${CARD_SURFACE} p-6 space-y-2`}>
          <div className="text-sm font-semibold text-zinc-400">Net Difference</div>
          <div className="text-2xl sm:text-[28px] font-bold font-space text-[#38bdf8] tabular-nums">
            {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
            {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
          </div>
          <div className="text-sm text-zinc-400 tabular-nums">
            +{costDiffPreview.diff.addedLeafIds.length} stages · −{costDiffPreview.diff.removedLeafIds.length} removed
          </div>
        </div>
      </div>
    </div>
  );

  // =========================================================================
  // VARIANT 1: FOCUS — GetStudy Obsidian + Big Type + Hover Info Popovers
  // =========================================================================
  if (variant === 'focus') {
    return (
      <div className="space-y-12">
        {renderFocusKpiCards()}

        <section aria-labelledby="overview-switches-heading" className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <h2
                id="overview-switches-heading"
                className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em]"
              >
                Safety Switches
              </h2>
              <InfoPopover label="About safety switches" title="Instant Traffic Guards">
                <p>Kill switches enforce hard stops at both the API routes and database RPC layer.</p>
                <p className="text-zinc-400">
                  {disabledControlsCount > 0
                    ? `${disabledControlsCount} switch currently blocking traffic.`
                    : 'All switches are currently enabled.'}
                </p>
              </InfoPopover>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('safety')}
              className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black transition-all active:scale-95 cursor-pointer"
            >
              Manage Switches
            </button>
          </div>

          <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`}>
            {overview.emergencyControls.map(ctrl => (
              <div
                key={ctrl.controlKey}
                className="px-6 py-5 flex items-center justify-between gap-4"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`w-2.5 h-2.5 rounded-full shrink-0 ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                    aria-hidden="true"
                  />
                  <span className="text-base sm:text-[17px] font-bold text-white truncate">
                    {humanControlTitle(ctrl.controlKey)}
                  </span>
                  <InfoPopover label={`Details for ${humanControlTitle(ctrl.controlKey)}`} title={humanControlTitle(ctrl.controlKey)}>
                    <p>{ctrl.reason}</p>
                    <p className="font-mono text-xs text-zinc-400 pt-1">Key: {ctrl.controlKey}</p>
                  </InfoPopover>
                </div>

                <span
                  className={`text-sm font-bold shrink-0 ${
                    ctrl.disabled ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section
          aria-labelledby="v83-policy-matrix-heading"
          data-testid="ai-studio-v83-policy-panel"
          className="space-y-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <h2
                id="v83-policy-matrix-heading"
                className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em]"
              >
                AI Profiles &amp; Policy
              </h2>
              {externalBlocked && (
                <span className="inline-flex items-center gap-2 rounded-full border border-red-500/35 bg-red-500/10 px-3.5 py-1 text-sm font-bold text-red-300">
                  <span className="w-2 h-2 rounded-full bg-red-400" aria-hidden="true" />
                  <span>Kill Switch Active</span>
                </span>
              )}
              <InfoPopover label="About AI Profiles" title="Read-Only Policy Preview">
                <p>Inspect what each profile unlocks across features, routing deciders, verified 2026 models, and estimated per-query cost.</p>
                <p className="text-zinc-400">Hover any info icon for technical IDs, thresholds, and blocking gates.</p>
              </InfoPopover>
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

          <div
            role="group"
            aria-label="V8.3 AI profiles"
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
          >
            {AI_PROFILE_IDS.map(profileId => {
              const view = profileViews[profileId];
              const isSelected = selectedProfile === profileId;
              return (
                <button
                  key={profileId}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedProfile(profileId)}
                  className={`rounded-2xl border px-4 py-4 text-left transition-all cursor-pointer ${
                    isSelected
                      ? 'border-white/50 bg-white/[0.10] text-white shadow-[inset_0_1px_0_0_rgba(255,255,255,0.12)]'
                      : 'border-white/[0.08] bg-[#060609] text-zinc-300 hover:border-white/25 hover:text-white'
                  }`}
                >
                  <div className="text-base font-bold tracking-tight truncate">{view.label}</div>
                  <div className="mt-1.5 text-sm font-semibold tabular-nums text-zinc-400">
                    <span className={view.availableFeatureCount > 0 ? 'text-emerald-400' : 'text-zinc-300'}>
                      {view.availableFeatureCount} active
                    </span>
                    <span className="mx-1.5 text-zinc-600">·</span>
                    <span>{view.disabledFeatureCount} locked</span>
                  </div>
                </button>
              );
            })}
          </div>

          <p className="text-base text-zinc-300 leading-relaxed max-w-3xl">
            {currentView.description}
          </p>

          <div className="border-b border-white/[0.08]">
            <div className="flex items-center gap-8 overflow-x-auto scrollbar-hide">
              {(
                [
                  { id: 'features', label: `Features (${currentView.featureSwitches.length})` },
                  { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
                  { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})` },
                  { id: 'cost_diff', label: 'Cost Diff' },
                ] as const
              ).map(item => {
                const active = subView === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSubView(item.id)}
                    className={`relative pb-3.5 text-base tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      active ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
                    }`}
                  >
                    <span>{item.label}</span>
                    <span
                      className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white transition-opacity ${
                        active ? 'opacity-100' : 'opacity-0'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          {subView === 'features' && (
            <div className="space-y-4">
              <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-feature-switches-grid">
                {visibleFeatures.map(sw => (
                  <div
                    key={sw.featureId}
                    className="px-6 py-4 flex items-center justify-between gap-4"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          sw.effectiveStatus === 'available' ? 'bg-emerald-400' : 'bg-zinc-600'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="text-base font-semibold text-white truncate">
                        {humanizeId(sw.featureId)}
                      </span>
                      <InfoPopover label={`Technical details for ${sw.featureId}`} title={humanizeId(sw.featureId)}>
                        <p className="font-mono text-xs text-zinc-400">ID: {sw.featureId}</p>
                        <p>Status: {formatReasonLabel(sw.reasonCode)}</p>
                        {sw.blockingDependencies.length > 0 && (
                          <p className="text-amber-300">
                            Requires: {sw.blockingDependencies.map(humanizeId).join(', ')}
                          </p>
                        )}
                      </InfoPopover>
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0">
                      <span
                        className={`text-sm font-semibold ${
                          sw.effectiveStatus === 'available' ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {formatReasonLabel(sw.reasonCode)}
                      </span>
                      {sw.switchDisabled && <Lock className="w-4 h-4 text-zinc-500" aria-hidden="true" />}
                    </div>
                  </div>
                ))}
              </div>

              {currentView.featureSwitches.length > 6 && (
                <button
                  type="button"
                  onClick={() => setShowAllFeatures(prev => !prev)}
                  className="inline-flex items-center gap-2 rounded-full border border-white/[0.12] bg-[#060609] hover:bg-white/[0.06] px-5 py-2.5 text-sm font-bold text-zinc-200 hover:text-white transition-colors cursor-pointer"
                >
                  {showAllFeatures ? (
                    <>
                      <ChevronUp className="w-4 h-4" />
                      <span>Show fewer</span>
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
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-deciders-grid">
              {currentView.deciders.map(decider => {
                const meta = DECIDER_META[decider.deciderId] ?? {
                  title: humanizeId(decider.deciderId),
                  summary: 'Controls automated routing behavior for this stage.',
                };
                return (
                  <div
                    key={decider.deciderId}
                    className="px-6 py-4 flex items-center justify-between gap-4"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="text-base font-semibold text-white truncate">{meta.title}</span>
                      <InfoPopover label={`Details for ${meta.title}`} title={meta.title}>
                        <p>{meta.summary}</p>
                        <p className="font-mono text-xs text-zinc-400 pt-1">
                          Key: {decider.deciderId} · Threshold {decider.threshold.toFixed(2)} · Max escalations {decider.maxEscalations}
                        </p>
                      </InfoPopover>
                    </div>

                    <div className="flex items-center gap-5 shrink-0">
                      <span className="hidden sm:inline text-sm font-medium text-zinc-400 tabular-nums">
                        Threshold {decider.threshold.toFixed(2)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-2 text-sm font-bold ${
                          decider.enabled ? 'text-emerald-400' : 'text-zinc-500'
                        }`}
                      >
                        <span
                          className={`w-2 h-2 rounded-full ${decider.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                          aria-hidden="true"
                        />
                        <span>{decider.enabled ? 'Active' : 'Off'}</span>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {subView === 'candidates' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-candidates-list">
              {currentView.candidateModels.map(model => (
                <div
                  key={model.templateId}
                  className="px-6 py-5 flex items-center justify-between gap-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2.5">
                      <span className="text-base sm:text-[17px] font-bold text-white truncate">{model.label}</span>
                      <InfoPopover label={`Gate details for ${model.label}`} title={model.label}>
                        <p className="font-mono text-xs text-zinc-300 break-all">{model.modelRevision}</p>
                        <p>Role: {humanizeId(model.role)} · Qualification: {humanizeId(model.qualification)}</p>
                        {model.blockingReasons.length > 0 && (
                          <p className="text-amber-300">Locked: {model.blockingReasons.join(' · ')}</p>
                        )}
                      </InfoPopover>
                    </div>
                    <div className="text-sm font-medium text-zinc-400">
                      {model.provider} · {humanizeId(model.role)}
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center gap-2 text-sm font-bold shrink-0 ${
                      model.selectable ? 'text-emerald-400' : 'text-amber-300'
                    }`}
                  >
                    {model.selectable ? <ShieldCheck className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                    <span>{model.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                  </span>
                </div>
              ))}
            </div>
          )}

          {subView === 'cost_diff' && renderCostDiffBlock()}
        </section>

        <section aria-labelledby="overview-activity-heading" className="space-y-4">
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
              className="rounded-full border border-white/[0.12] bg-[#060609] hover:bg-white/[0.06] px-5 py-2 text-sm font-bold text-white transition-colors cursor-pointer"
            >
              View Full Log
            </button>
          </div>

          <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`}>
            {overview.recentAudit.length === 0 ? (
              <p className="px-6 py-6 text-[15px] text-zinc-400">No administrative changes recorded yet.</p>
            ) : (
              overview.recentAudit.slice(0, 4).map(ev => (
                <div key={ev.eventId} className="px-6 py-4 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-base font-bold text-white truncate">{ev.action}</div>
                    <div className="text-sm text-zinc-400 truncate">{ev.reason}</div>
                  </div>
                  <span className="font-mono text-sm text-zinc-500 shrink-0 tabular-nums">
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

  // =========================================================================
  // VARIANT 2: GUIDED — Ultra-Clean Summary Cards + Click-to-Inspect Popups
  // =========================================================================
  if (variant === 'guided') {
    return (
      <div className="space-y-10" data-testid="ai-studio-v83-policy-panel">
        <div
          className={`${CARD_SURFACE} p-6 sm:p-8 flex flex-col sm:flex-row sm:items-center justify-between gap-6`}
        >
          <div className="space-y-2 max-w-2xl">
            <div className="flex items-center gap-2.5 text-sm font-bold uppercase tracking-wider text-zinc-400">
              <span
                className={`w-2.5 h-2.5 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
                aria-hidden="true"
              />
              <span>{externalBlocked ? 'Kill Switch Active' : 'AI Runtime Ready'}</span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
              {externalBlocked
                ? 'External AI models are safely paused.'
                : 'AI Studio is live and serving requests.'}
            </h2>
            <p className="text-base text-zinc-400">
              {approvedEndpoints.length} approved models ·{' '}
              {overview.budget.policyConfigured
                ? `${formatMicroUsd(overview.budget.globalCapMicroUsd)} monthly cap`
                : 'Not configured ($0.000000)'}
              . Click any card below to inspect or adjust details in a focused popup.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setGuidedPopup('switches')}
            className="rounded-full bg-white hover:bg-zinc-200 px-6 py-3 text-base font-bold text-black transition-all active:scale-95 shrink-0 cursor-pointer"
          >
            Inspect Safety ({disabledControlsCount} paused)
          </button>
        </div>

        <section aria-label="Core studio controls" className="grid sm:grid-cols-2 gap-6">
          <button
            type="button"
            onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
            className={`${CARD_SURFACE} p-7 text-left hover:border-sky-500/45 transition-all group cursor-pointer space-y-4`}
          >
            <div className="flex items-center justify-between">
              <span className="text-base font-bold text-zinc-300">Active Release &amp; Routing</span>
              <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all" />
            </div>
            <div className="text-3xl font-extrabold text-white tracking-tight">
              {overview.activeConfig.versionNumber !== null
                ? `Version ${overview.activeConfig.versionNumber}`
                : 'Local Only'}
            </div>
            <p className="text-[15px] text-zinc-400">
              {approvedEndpoints.length} active models · {revisions.length} saved drafts
            </p>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
            className={`${CARD_SURFACE} p-7 text-left hover:border-white/30 transition-all group cursor-pointer space-y-4`}
          >
            <div className="flex items-center justify-between">
              <span className="text-base font-bold text-zinc-300">Monthly Budget Cap</span>
              <ChevronRight className="w-5 h-5 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all" />
            </div>
            <div className="text-3xl font-extrabold font-space text-white tracking-tight tabular-nums">
              {overview.budget.policyConfigured
                ? formatMicroUsd(overview.budget.globalCapMicroUsd)
                : '$0.00'}
            </div>
            <p className="text-[15px] text-zinc-400">
              Hard spend limit for {overview.budget.periodKeyUtc}
            </p>
          </button>
        </section>

        <section aria-labelledby="guided-profiles-heading" className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2
                id="guided-profiles-heading"
                className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em]"
              >
                Choose a Profile to Inspect
              </h2>
              <p className="mt-1 text-base text-zinc-400">
                Everything technical stays out of the way until you open a popup.
              </p>
            </div>
            <label className="inline-flex items-center gap-2.5 text-[15px] font-semibold text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={simulateQualifiedPreview}
                onChange={e => setSimulateQualifiedPreview(e.target.checked)}
                className="h-4 w-4 rounded border-white/25 bg-black accent-white"
              />
              <span>Preview unlocked</span>
            </label>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {AI_PROFILE_IDS.map(profileId => {
              const view = profileViews[profileId];
              const isSelected = selectedProfile === profileId;
              return (
                <button
                  key={profileId}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedProfile(profileId)}
                  className={`rounded-2xl border p-5 text-left transition-all cursor-pointer ${
                    isSelected
                      ? 'border-white/50 bg-white/[0.10] text-white'
                      : 'border-white/[0.08] bg-[#060609] text-zinc-300 hover:border-white/25'
                  }`}
                >
                  <div className="text-base font-bold">{view.label}</div>
                  <div className="mt-2 text-sm text-zinc-400 tabular-nums">
                    {view.availableFeatureCount} active · {view.disabledFeatureCount} locked
                  </div>
                </button>
              );
            })}
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {(
              [
                { id: 'features', title: 'Feature Switches', count: `${currentView.featureSwitches.length} rules`, desc: 'See which capabilities are on or locked.' },
                { id: 'deciders', title: 'Smart Deciders', count: `${currentView.deciders.length} routers`, desc: 'Thresholds & escalation rules.' },
                { id: 'candidates', title: '2026 Models', count: `${currentView.candidateModels.length} models`, desc: 'Pinned revisions & verification gates.' },
                { id: 'cost_diff', title: 'Per-Query Cost', count: formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd), desc: 'Exact BigInt cost vs Lean baseline.' },
              ] as const
            ).map(card => (
              <button
                key={card.id}
                type="button"
                onClick={() => setGuidedPopup(card.id)}
                className={`${CARD_SURFACE} p-6 text-left hover:border-sky-500/45 hover:bg-sky-500/[0.02] transition-all group cursor-pointer flex flex-col justify-between gap-4`}
              >
                <div className="space-y-1.5">
                  <div className="text-lg font-bold text-white">{card.title}</div>
                  <p className="text-sm text-zinc-400 leading-relaxed">{card.desc}</p>
                </div>
                <div className="flex items-center justify-between pt-3 border-t border-white/[0.06] text-sm font-bold text-[#38bdf8]">
                  <span className="tabular-nums">{card.count}</span>
                  <span>Open Popup →</span>
                </div>
              </button>
            ))}
          </div>
        </section>

        <StudioPopupModal
          open={guidedPopup === 'switches'}
          title="Safety Switches"
          subtitle="Live emergency stops enforced in API routes and Postgres RPCs."
          onClose={() => setGuidedPopup(null)}
        >
          <div className="divide-y divide-white/[0.08]">
            {overview.emergencyControls.map(ctrl => (
              <div key={ctrl.controlKey} className="py-5 flex items-center justify-between gap-4">
                <div>
                  <div className="text-lg font-bold text-white">{humanControlTitle(ctrl.controlKey)}</div>
                  <div className="mt-1 text-[15px] text-zinc-400">{ctrl.reason}</div>
                </div>
                <span className={`text-sm font-bold shrink-0 ${ctrl.disabled ? 'text-red-400' : 'text-emerald-400'}`}>
                  {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                </span>
              </div>
            ))}
          </div>
          <div className="mt-6 flex justify-end">
            <button
              type="button"
              onClick={() => {
                setGuidedPopup(null);
                onNavigate('safety');
              }}
              className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black cursor-pointer"
            >
              Open Full Safety Controls
            </button>
          </div>
        </StudioPopupModal>

        <StudioPopupModal
          open={guidedPopup === 'features'}
          title={`${currentView.label} · Feature Switches`}
          subtitle={currentView.description}
          onClose={() => setGuidedPopup(null)}
        >
          <div className="divide-y divide-white/[0.08]" data-testid="v83-feature-switches-grid">
            {currentView.featureSwitches.map(sw => (
              <div key={sw.featureId} className="py-4 flex items-center justify-between gap-4">
                <div>
                  <div className="text-base font-bold text-white">{humanizeId(sw.featureId)}</div>
                  <div className="text-sm text-zinc-500 font-mono">{sw.featureId}</div>
                </div>
                <span className={`text-sm font-bold ${sw.effectiveStatus === 'available' ? 'text-emerald-400' : 'text-zinc-400'}`}>
                  {formatReasonLabel(sw.reasonCode)}
                </span>
              </div>
            ))}
          </div>
        </StudioPopupModal>

        <StudioPopupModal
          open={guidedPopup === 'deciders'}
          title={`${currentView.label} · 13 Smart Deciders`}
          subtitle="Automated routing gates and escalation caps."
          onClose={() => setGuidedPopup(null)}
        >
          <div className="divide-y divide-white/[0.08]" data-testid="v83-deciders-grid">
            {currentView.deciders.map(d => {
              const meta = DECIDER_META[d.deciderId] ?? { title: humanizeId(d.deciderId), summary: '' };
              return (
                <div key={d.deciderId} className="py-4 flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-base font-bold text-white">{meta.title}</div>
                    <p className="text-sm text-zinc-400">{meta.summary}</p>
                  </div>
                  <div className="text-right shrink-0 space-y-1">
                    <div className={`text-sm font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {d.enabled ? 'Active' : 'Off'}
                    </div>
                    <div className="text-sm text-zinc-400 tabular-nums">
                      ≥ {d.threshold.toFixed(2)} · max {d.maxEscalations}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </StudioPopupModal>

        <StudioPopupModal
          open={guidedPopup === 'candidates'}
          title="2026 Verified Model Candidates"
          subtitle="Pinned provider revisions and qualification locks."
          onClose={() => setGuidedPopup(null)}
        >
          <div className="divide-y divide-white/[0.08]" data-testid="v83-candidates-list">
            {currentView.candidateModels.map(m => (
              <div key={m.templateId} className="py-4 flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-base font-bold text-white">{m.label}</div>
                  <div className="text-sm text-zinc-400">
                    {m.provider} · <span className="font-mono text-zinc-300">{m.modelRevision}</span>
                  </div>
                  {m.blockingReasons.length > 0 && (
                    <div className="text-sm text-amber-300">{m.blockingReasons.join(' · ')}</div>
                  )}
                </div>
                <span className={`text-sm font-bold shrink-0 ${m.selectable ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {m.selectable ? 'Gate Eligible' : 'Verification Locked'}
                </span>
              </div>
            ))}
          </div>
        </StudioPopupModal>

        <StudioPopupModal
          open={guidedPopup === 'cost_diff'}
          title="Per-Query Cost Preview"
          subtitle="Exact BigInt difference from Lean baseline."
          onClose={() => setGuidedPopup(null)}
        >
          {renderCostDiffBlock()}
        </StudioPopupModal>
      </div>
    );
  }

  // =========================================================================
  // VARIANT 3: STUDIO — Executive Split-Pane with Sticky Right Inspector
  // =========================================================================
  return (
    <div className="space-y-10" data-testid="ai-studio-v83-policy-panel">
      <div className={`${CARD_SURFACE} grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-white/[0.08]`}>
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'routing' })}
          className="p-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
        >
          <div className="text-sm font-semibold text-zinc-400">Release</div>
          <div className="mt-1 text-2xl font-bold text-white">
            {overview.activeConfig.versionNumber !== null ? `v${overview.activeConfig.versionNumber}` : 'Local Only'}
          </div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('spend_usage', { spendTab: 'budgets' })}
          className="p-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
        >
          <div className="text-sm font-semibold text-zinc-400">Monthly Cap</div>
          <div className="mt-1 text-2xl font-bold font-space text-white tabular-nums">
            {overview.budget.policyConfigured ? formatMicroUsd(overview.budget.globalCapMicroUsd) : '$0.00'}
          </div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('models_routing', { modelsTab: 'models' })}
          className="p-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
        >
          <div className="text-sm font-semibold text-zinc-400">Approved Models</div>
          <div className="mt-1 text-2xl font-bold font-space text-white tabular-nums">
            {approvedEndpoints.length} active
          </div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('safety')}
          className="p-6 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
        >
          <div className="text-sm font-semibold text-zinc-400">Safety State</div>
          <div className={`mt-1 text-2xl font-bold ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`}>
            {externalBlocked ? 'Paused' : 'Live'}
          </div>
        </button>
      </div>

      <div className="grid lg:grid-cols-12 gap-8 items-start">
        <div className="lg:col-span-7 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-2xl font-extrabold text-white tracking-tight">Policy Explorer</h2>
            <div className="flex flex-wrap items-center gap-2">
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
                      setInspectorSelection(null);
                    }}
                    className={`rounded-full px-4 py-1.5 text-sm font-bold transition-colors cursor-pointer ${
                      active ? 'bg-white text-black' : 'bg-[#060609] border border-white/[0.10] text-zinc-300 hover:text-white'
                    }`}
                  >
                    {view.label.replace(' (Local-First)', '').replace(' Studio Profile', '')}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-b border-white/[0.08] flex items-center gap-7 overflow-x-auto scrollbar-hide">
            {(
              [
                { id: 'features', label: `Features (${currentView.featureSwitches.length})` },
                { id: 'deciders', label: `Deciders (${currentView.deciders.length})` },
                { id: 'candidates', label: `Models (${currentView.candidateModels.length})` },
                { id: 'cost_diff', label: 'Cost' },
              ] as const
            ).map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSubView(tab.id);
                  setInspectorSelection(null);
                }}
                className={`relative pb-3 text-base cursor-pointer whitespace-nowrap ${
                  subView === tab.id ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
                }`}
              >
                {tab.label}
                <span
                  className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white ${
                    subView === tab.id ? 'opacity-100' : 'opacity-0'
                  }`}
                />
              </button>
            ))}
          </div>

          {subView === 'features' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-feature-switches-grid">
              {currentView.featureSwitches.slice(0, 10).map(sw => (
                <button
                  key={sw.featureId}
                  type="button"
                  onMouseEnter={() => setInspectorSelection({ kind: 'feature', item: sw })}
                  onClick={() => setInspectorSelection({ kind: 'feature', item: sw })}
                  className={`w-full px-6 py-4 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                    inspectorSelection?.kind === 'feature' && inspectorSelection.item.featureId === sw.featureId
                      ? 'bg-white/[0.06]'
                      : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <span className="text-base font-bold text-white">{humanizeId(sw.featureId)}</span>
                  <span className={`text-sm font-semibold ${sw.effectiveStatus === 'available' ? 'text-emerald-400' : 'text-zinc-400'}`}>
                    {formatReasonLabel(sw.reasonCode)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {subView === 'deciders' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-deciders-grid">
              {currentView.deciders.map(d => {
                const meta = DECIDER_META[d.deciderId] ?? { title: humanizeId(d.deciderId), summary: '' };
                return (
                  <button
                    key={d.deciderId}
                    type="button"
                    onMouseEnter={() => setInspectorSelection({ kind: 'decider', item: d })}
                    onClick={() => setInspectorSelection({ kind: 'decider', item: d })}
                    className={`w-full px-6 py-4 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                      inspectorSelection?.kind === 'decider' && inspectorSelection.item.deciderId === d.deciderId
                        ? 'bg-white/[0.06]'
                        : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <span className="text-base font-bold text-white">{meta.title}</span>
                    <span className={`text-sm font-bold ${d.enabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {d.enabled ? 'Active' : 'Off'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {subView === 'candidates' && (
            <div className={`${CARD_SURFACE} divide-y divide-white/[0.06]`} data-testid="v83-candidates-list">
              {currentView.candidateModels.map(m => (
                <button
                  key={m.templateId}
                  type="button"
                  onMouseEnter={() => setInspectorSelection({ kind: 'candidate', item: m })}
                  onClick={() => setInspectorSelection({ kind: 'candidate', item: m })}
                  className={`w-full px-6 py-4 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                    inspectorSelection?.kind === 'candidate' && inspectorSelection.item.templateId === m.templateId
                      ? 'bg-white/[0.06]'
                      : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <span className="text-base font-bold text-white">{m.label}</span>
                  <span className={`text-sm font-bold ${m.selectable ? 'text-emerald-400' : 'text-amber-300'}`}>
                    {m.selectable ? 'Eligible' : 'Locked'}
                  </span>
                </button>
              ))}
            </div>
          )}

          {subView === 'cost_diff' && renderCostDiffBlock()}
        </div>

        <aside className="lg:col-span-5 lg:sticky lg:top-6 space-y-5">
          <div className={`${CARD_SURFACE} p-7 space-y-5`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-[#38bdf8]">
                <SlidersHorizontal className="w-4 h-4" />
                <span>Live Inspector</span>
              </div>
              <label className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={simulateQualifiedPreview}
                  onChange={e => setSimulateQualifiedPreview(e.target.checked)}
                  className="h-4 w-4 rounded border-white/25 bg-black accent-white"
                />
                <span>Unlocked</span>
              </label>
            </div>

            {!inspectorSelection && (
              <div className="space-y-3">
                <h3 className="text-xl font-bold text-white">{currentView.label}</h3>
                <p className="text-[15px] text-zinc-300 leading-relaxed">{currentView.description}</p>
                <p className="text-sm text-zinc-500 pt-2 border-t border-white/[0.08]">
                  Hover or click any item on the left to inspect its exact rules, IDs, and safety gates here.
                </p>
              </div>
            )}

            {inspectorSelection?.kind === 'feature' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-xl font-bold text-white">{humanizeId(inspectorSelection.item.featureId)}</h3>
                  <p className="mt-1 font-mono text-sm text-zinc-400">{inspectorSelection.item.featureId}</p>
                </div>
                <div className="text-base font-semibold text-zinc-200">
                  Status: <span className="text-[#38bdf8]">{formatReasonLabel(inspectorSelection.item.reasonCode)}</span>
                </div>
                {inspectorSelection.item.blockingDependencies.length > 0 && (
                  <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-4 text-sm text-amber-200">
                    Waiting on: {inspectorSelection.item.blockingDependencies.map(humanizeId).join(', ')}
                  </div>
                )}
              </div>
            )}

            {inspectorSelection?.kind === 'decider' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-xl font-bold text-white">
                    {(DECIDER_META[inspectorSelection.item.deciderId]?.title) ?? humanizeId(inspectorSelection.item.deciderId)}
                  </h3>
                  <p className="mt-1 font-mono text-sm text-zinc-400">{inspectorSelection.item.deciderId}</p>
                </div>
                <p className="text-[15px] text-zinc-300 leading-relaxed">
                  {DECIDER_META[inspectorSelection.item.deciderId]?.summary ?? 'Automated policy decider.'}
                </p>
                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/[0.08]">
                  <div>
                    <div className="text-sm text-zinc-400">Threshold</div>
                    <div className="text-xl font-bold font-space text-white tabular-nums">
                      {inspectorSelection.item.threshold.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-sm text-zinc-400">Max Escalations</div>
                    <div className="text-xl font-bold font-space text-white tabular-nums">
                      {inspectorSelection.item.maxEscalations}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {inspectorSelection?.kind === 'candidate' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-xl font-bold text-white">{inspectorSelection.item.label}</h3>
                  <p className="mt-1 font-mono text-sm text-zinc-400 break-all">
                    {inspectorSelection.item.modelRevision}
                  </p>
                </div>
                <div className="text-[15px] text-zinc-300">
                  {inspectorSelection.item.provider} · {humanizeId(inspectorSelection.item.role)} ·{' '}
                  {humanizeId(inspectorSelection.item.qualification)}
                </div>
                {inspectorSelection.item.blockingReasons.length > 0 && (
                  <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-4 text-sm text-amber-200">
                    {inspectorSelection.item.blockingReasons.join(' · ')}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className={`${CARD_SURFACE} p-6 flex items-center justify-between gap-4`}>
            <div className="flex items-center gap-3">
              <ShieldAlert className={`w-5 h-5 ${externalBlocked ? 'text-red-400' : 'text-emerald-400'}`} />
              <div>
                <div className="text-base font-bold text-white">Safety Switches</div>
                <div className="text-sm text-zinc-400">
                  {disabledControlsCount} paused · {overview.emergencyControls.length - disabledControlsCount} enabled
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('safety')}
              className="rounded-full bg-white hover:bg-zinc-200 px-4 py-2 text-sm font-bold text-black cursor-pointer"
            >
              Manage
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}

export function StudioVariantBar({
  variant,
  onChange,
}: {
  readonly variant: StudioUxVariant;
  readonly onChange: (next: StudioUxVariant) => void;
}) {
  const options: readonly { readonly id: StudioUxVariant; readonly label: string; readonly hint: string }[] = [
    { id: 'focus', label: '1 · Focus', hint: 'GetStudy cards + hover popovers' },
    { id: 'guided', label: '2 · Guided', hint: 'Clean summary + click popups' },
    { id: 'studio', label: '3 · Studio', hint: 'Split list + live inspector' },
  ];
  const current = options.find(o => o.id === variant) ?? options[0];

  return (
    <div
      role="region"
      aria-label="AI Studio UX variant picker"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 max-w-[94vw] rounded-full border border-white/[0.16] bg-[#060609]/95 backdrop-blur-md px-3 py-2 shadow-[0_24px_60px_-10px_rgba(0,0,0,0.95)] flex flex-wrap items-center justify-center gap-2"
    >
      <span className="hidden md:inline-flex items-center gap-1.5 pl-2 pr-1 text-sm font-bold text-zinc-300">
        <Sparkles className="w-4 h-4 text-[#38bdf8]" aria-hidden="true" />
        <span>UX Variant</span>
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
              active
                ? 'bg-white text-black'
                : 'text-zinc-300 hover:text-white hover:bg-white/[0.07]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
      <span className="hidden xl:inline pl-1 pr-2 text-sm text-zinc-400">
        {current.hint}
      </span>
    </div>
  );
}
