'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Lock, ShieldCheck } from 'lucide-react';
import {
  AI_PROFILE_IDS,
  DEFAULT_STUDIO_PREVIEW_LEAVES,
  buildSimulatedQualifiedV83Graph,
  buildStudioProfilePlanFlags,
  buildStudioV83ProfileView,
  formatMicroUsdBigInt,
  previewStudioPlanCostDiff,
  type AiProfileId,
} from './aiStudioV83Helpers';

interface AiStudioV83PolicyPanelProps {
  readonly fetchedAtUtc: string;
  readonly emergencyStopped: boolean;
}

type PolicySubView = 'features' | 'deciders' | 'candidates' | 'cost_diff';

const INITIAL_VISIBLE_FEATURES = 8;

const DECIDER_LABELS: Readonly<Record<string, string>> = {
  intent: 'Intent Classification',
  scope: 'Course & Document Scope',
  difficulty_risk: 'Difficulty & Risk',
  skill: 'Skill Selection',
  model: 'Model Routing',
  read_extract: 'PDF Read & Extract',
  retrieve: 'Evidence Retrieval',
  rerank_recover: 'Rerank & Recovery',
  verify: 'Scientific Verification',
  repair: 'Answer Repair',
  memory_extract_use: 'Memory Extract & Use',
  tools: 'Workspace Action Tools',
  long_job: 'Long-Running Jobs',
};

function humanizeIdentifier(raw: string): string {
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

function formatDeciderTitle(deciderId: string): string {
  return DECIDER_LABELS[deciderId] ?? humanizeIdentifier(deciderId);
}

function formatReasonLabel(reasonCode: string): string {
  switch (reasonCode) {
    case 'available':
      return 'Available';
    case 'emergency_stopped':
      return 'Emergency stopped';
    case 'unqualified':
      return 'Unqualified';
    case 'unimplemented':
      return 'Unimplemented';
    case 'blocked_dependency':
      return 'Blocked dependency';
    case 'not_entitled':
      return 'Not in profile';
    case 'budget_blocked':
      return 'Budget blocked';
    case 'stale_policy':
      return 'Stale policy';
    case 'disabled_by_scope':
      return 'Disabled by scope';
    case 'invalid_limits':
      return 'Invalid limits';
    default:
      return humanizeIdentifier(reasonCode);
  }
}

export function AiStudioV83PolicyPanel({
  fetchedAtUtc,
  emergencyStopped,
}: AiStudioV83PolicyPanelProps) {
  const [selectedProfile, setSelectedProfile] = useState<AiProfileId>('affordable');
  const [subView, setSubView] = useState<PolicySubView>('features');
  const [fundingFeeBps, setFundingFeeBps] = useState<550 | 800>(550);
  const [simulateQualifiedPreview, setSimulateQualifiedPreview] = useState(false);
  const [showAllFeatures, setShowAllFeatures] = useState(false);

  const profileViews = useMemo(() => {
    const previewGraph = simulateQualifiedPreview ? buildSimulatedQualifiedV83Graph() : undefined;
    const map = {} as Record<AiProfileId, ReturnType<typeof buildStudioV83ProfileView>>;
    for (const profileId of AI_PROFILE_IDS) {
      map[profileId] = buildStudioV83ProfileView({
        profileId,
        nowIsoUtc: fetchedAtUtc,
        graph: previewGraph,
        emergencyStopped,
        allowPilotOnly: simulateQualifiedPreview,
      });
    }
    return map;
  }, [fetchedAtUtc, emergencyStopped, simulateQualifiedPreview]);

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
  const hiddenFeatureCount = Math.max(0, currentView.featureSwitches.length - visibleFeatures.length);

  return (
    <section
      aria-labelledby="v83-policy-matrix-heading"
      data-testid="ai-studio-v83-policy-panel"
      className="space-y-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex flex-wrap items-center gap-3">
            <h2
              id="v83-policy-matrix-heading"
              className="text-lg sm:text-[19px] font-semibold tracking-[-0.015em] text-white"
            >
              V8.3 Policy Profiles &amp; Deciders
            </h2>
            <span className="text-[13px] font-medium text-zinc-400">
              Read-Only Preview
            </span>
            {emergencyStopped && (
              <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-red-300">
                <span className="w-1.5 h-1.5 rounded-full bg-red-400" aria-hidden="true" />
                <span>Kill Switch Active</span>
              </span>
            )}
          </div>
          <p className="text-sm text-zinc-400 leading-6">
            Compare how each AI profile configures feature gates, routing deciders, model eligibility, and estimated per-query cost.
          </p>
        </div>

        <label className="inline-flex items-center gap-2.5 text-sm font-medium text-zinc-300 hover:text-white transition-colors cursor-pointer select-none pt-0.5">
          <input
            type="checkbox"
            checked={simulateQualifiedPreview}
            onChange={e => setSimulateQualifiedPreview(e.target.checked)}
            className="h-4 w-4 rounded border-white/25 bg-black accent-white cursor-pointer"
          />
          <span>Simulate post-PBQ qualified</span>
        </label>
      </div>

      <div
        role="group"
        aria-label="V8.3 AI profiles"
        className="rounded-2xl border border-white/[0.09] bg-[#09090b] p-1.5 grid gap-1 sm:grid-cols-2 lg:grid-cols-5"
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
              className={`rounded-xl px-4 py-3 text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-white/[0.11] text-white'
                  : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100'
              }`}
            >
              <div className="text-sm font-semibold tracking-tight truncate">
                {view.label}
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-[13px] tabular-nums">
                <span className={view.availableFeatureCount > 0 ? 'text-emerald-300 font-medium' : 'text-zinc-400'}>
                  {view.availableFeatureCount} on
                </span>
                <span className="text-zinc-600" aria-hidden="true">·</span>
                <span className="text-zinc-500">{view.disabledFeatureCount} gated</span>
              </div>
            </button>
          );
        })}
      </div>

      <p className="text-[15px] text-zinc-300 leading-relaxed max-w-3xl">
        <span className="font-semibold text-white">{currentView.label}:</span>{' '}
        {currentView.description}
      </p>

      <div className="border-b border-white/[0.08]">
        <div className="flex items-center gap-7 overflow-x-auto scrollbar-hide">
          {(
            [
              { id: 'features', label: `Feature Switches (${currentView.featureSwitches.length})` },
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
                className={`relative pb-3.5 text-[15px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  active ? 'text-white font-semibold' : 'text-zinc-400 hover:text-zinc-100 font-medium'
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
        <div className="space-y-3">
          <div
            className="border-b border-white/[0.08] divide-y divide-white/[0.08]"
            data-testid="v83-feature-switches-grid"
          >
            {visibleFeatures.map(sw => (
              <div
                key={sw.featureId}
                className="py-3.5 flex flex-wrap items-center justify-between gap-4"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-baseline gap-2.5">
                    <span className="text-[15px] font-medium text-zinc-100">
                      {humanizeIdentifier(sw.featureId)}
                    </span>
                    <span className="font-mono text-[13px] text-zinc-500">
                      {sw.featureId}
                    </span>
                  </div>
                  {sw.blockingDependencies.length > 0 && (
                    <div className="text-sm text-zinc-500">
                      Requires: {sw.blockingDependencies.map(humanizeIdentifier).join(', ')}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2.5 shrink-0">
                  <span
                    className={`inline-flex items-center gap-2 text-[13px] font-medium ${
                      sw.effectiveStatus === 'available' ? 'text-emerald-300' : 'text-zinc-400'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        sw.effectiveStatus === 'available' ? 'bg-emerald-400' : 'bg-zinc-600'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{formatReasonLabel(sw.reasonCode)}</span>
                  </span>
                  {sw.switchDisabled && (
                    <Lock className="w-3.5 h-3.5 text-zinc-500" aria-label="Switch locked by policy" />
                  )}
                </div>
              </div>
            ))}
          </div>

          {currentView.featureSwitches.length > INITIAL_VISIBLE_FEATURES && (
            <button
              type="button"
              onClick={() => setShowAllFeatures(prev => !prev)}
              className="inline-flex items-center gap-2 text-sm font-medium text-zinc-300 hover:text-white transition-colors cursor-pointer pt-1"
            >
              {showAllFeatures ? (
                <>
                  <ChevronUp className="w-4 h-4" aria-hidden="true" />
                  <span>Show fewer features</span>
                </>
              ) : (
                <>
                  <ChevronDown className="w-4 h-4" aria-hidden="true" />
                  <span>Show all {currentView.featureSwitches.length} features ({hiddenFeatureCount} more)</span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      {subView === 'deciders' && (
        <div
          className="border-b border-white/[0.08] divide-y divide-white/[0.08]"
          data-testid="v83-deciders-grid"
        >
          {currentView.deciders.map(decider => (
            <div
              key={decider.deciderId}
              className="py-3.5 flex flex-wrap items-center justify-between gap-4"
            >
              <div className="min-w-0 flex flex-wrap items-baseline gap-2.5">
                <span className="text-[15px] font-medium text-zinc-100">
                  {formatDeciderTitle(decider.deciderId)}
                </span>
                <span className="font-mono text-[13px] text-zinc-500">
                  {decider.deciderId}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-6 text-sm tabular-nums">
                <span className="text-zinc-400">
                  Threshold <span className="text-zinc-100 font-medium">{decider.threshold.toFixed(2)}</span>
                </span>
                <span className="text-zinc-400">
                  Max escalations <span className="text-zinc-100 font-medium">{decider.maxEscalations}</span>
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 text-[13px] font-medium min-w-[92px] justify-end ${
                    decider.enabled ? 'text-emerald-300' : 'text-zinc-500'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${decider.enabled ? 'bg-emerald-400' : 'bg-zinc-600'}`}
                    aria-hidden="true"
                  />
                  <span>{decider.enabled ? decider.mode : 'disabled'}</span>
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {subView === 'candidates' && (
        <div
          className="border-b border-white/[0.08] divide-y divide-white/[0.08]"
          data-testid="v83-candidates-list"
        >
          {currentView.candidateModels.map(model => (
            <div
              key={model.templateId}
              className="py-4 flex flex-wrap items-start justify-between gap-4"
            >
              <div className="min-w-0 space-y-1">
                <div className="text-[15px] font-semibold text-white">
                  {model.label}
                </div>
                <div className="text-sm text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>{model.provider}</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="font-mono text-[13px] text-zinc-300 break-all">{model.modelRevision}</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span>{humanizeIdentifier(model.role)}</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span>{humanizeIdentifier(model.qualification)}</span>
                </div>
                {model.blockingReasons.length > 0 && (
                  <div className="text-sm text-amber-300/90 pt-0.5">
                    Gate: {model.blockingReasons.join(' · ')}
                  </div>
                )}
              </div>

              <span
                className={`inline-flex items-center gap-2 text-[13px] font-medium shrink-0 pt-0.5 ${
                  model.selectable ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                {model.selectable ? (
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Lock className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{model.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {subView === 'cost_diff' && (
        <div className="space-y-5" data-testid="v83-cost-diff-preview">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-[15px] font-semibold text-white">
                Per-Query Estimate ({leanBaselineView.label} → {currentView.label})
              </div>
              <p className="text-sm text-zinc-400">
                Exact BigInt cost over unique billable stages, with provider funding fees shown separately.
              </p>
            </div>

            <div className="inline-flex items-center rounded-xl border border-white/[0.10] bg-[#09090b] p-1 gap-1">
              {([550, 800] as const).map(bps => (
                <button
                  key={bps}
                  type="button"
                  aria-pressed={fundingFeeBps === bps}
                  onClick={() => setFundingFeeBps(bps)}
                  className={`rounded-lg px-3.5 py-1.5 text-sm font-medium tabular-nums transition-colors cursor-pointer ${
                    fundingFeeBps === bps
                      ? 'bg-white text-black font-semibold'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  {(bps / 100).toFixed(1)}% fee
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-2xl border border-white/[0.09] bg-[#09090b] grid sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] overflow-hidden">
            <div className="p-6 space-y-1.5">
              <div className="text-sm font-medium text-zinc-400">
                Baseline Usage (Lean)
              </div>
              <div className="text-2xl font-semibold text-white tabular-nums tracking-tight">
                {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
              </div>
              <div className="text-[13px] text-zinc-400 tabular-nums">
                Funding fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
              </div>
            </div>

            <div className="p-6 space-y-1.5">
              <div className="text-sm font-medium text-zinc-400">
                Candidate Usage ({currentView.label})
              </div>
              <div className="text-2xl font-semibold text-white tabular-nums tracking-tight">
                {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
              </div>
              <div className="text-[13px] text-zinc-400 tabular-nums">
                Fee: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.fundingFeeMicroUsd)} · Cash:{' '}
                {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
              </div>
            </div>

            <div className="p-6 space-y-1.5">
              <div className="text-sm font-medium text-zinc-400">
                Net Difference
              </div>
              <div className="text-2xl font-semibold text-white tabular-nums tracking-tight">
                {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
                {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
              </div>
              <div className="text-[13px] text-zinc-400 tabular-nums">
                +{costDiffPreview.diff.addedLeafIds.length} added · −{costDiffPreview.diff.removedLeafIds.length} removed
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
