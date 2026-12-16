'use client';

import { useMemo, useState } from 'react';
import { Calculator, Cpu, Layers, Lock, ShieldCheck, SlidersHorizontal } from 'lucide-react';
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

function formatReasonBadge(reasonCode: string): string {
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
      return reasonCode;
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

  return (
    <section
      aria-labelledby="v83-policy-matrix-heading"
      data-testid="ai-studio-v83-policy-panel"
      className="rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden"
    >
      <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="v83-policy-matrix-heading"
              className="text-[13px] font-bold uppercase tracking-wider text-zinc-200"
            >
              V8.3 Policy Profiles &amp; Deciders
            </h2>
            <span className="rounded-full border border-white/[0.12] bg-[#050507] px-2.5 py-0.5 text-[11px] font-semibold text-zinc-300">
              Read-Only Preview
            </span>
            {emergencyStopped && (
              <span className="rounded-full border border-red-500/35 bg-red-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-red-300">
                Kill Switch Active
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-zinc-400">
            Deny-only effective policy intersection across 5 profiles, 13 deciders, verified model gates, and exact BigInt cost diffs.
          </p>
        </div>

        <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={simulateQualifiedPreview}
            onChange={e => setSimulateQualifiedPreview(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-white/25 bg-black accent-white"
          />
          <span>Simulate post-PBQ qualified</span>
        </label>
      </div>

      <div className="p-6 space-y-5">
        <div
          role="group"
          aria-label="V8.3 AI profiles"
          className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5"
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
                className={`rounded-xl border px-3.5 py-3 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-white/40 bg-white/[0.08] text-white'
                    : 'border-white/[0.10] bg-black text-zinc-300 hover:border-white/25 hover:text-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold tracking-tight truncate">{view.label}</span>
                </div>
                <div className="mt-1.5 flex items-center gap-2 text-[11px] font-space tabular-nums text-zinc-400">
                  <span className="text-emerald-300">{view.availableFeatureCount} on</span>
                  <span aria-hidden="true">·</span>
                  <span>{view.disabledFeatureCount} gated</span>
                </div>
              </button>
            );
          })}
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-black px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-white">{currentView.label}</div>
            <p className="mt-0.5 text-xs text-zinc-400">{currentView.description}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'features', label: `Feature Switches (${currentView.featureSwitches.length})`, icon: Layers },
                { id: 'deciders', label: `Deciders (${currentView.deciders.length})`, icon: SlidersHorizontal },
                { id: 'candidates', label: `2026 Candidates (${currentView.candidateModels.length})`, icon: Cpu },
                { id: 'cost_diff', label: 'Cost Diff', icon: Calculator },
              ] as const
            ).map(item => {
              const Icon = item.icon;
              const active = subView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSubView(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    active
                      ? 'border-white bg-white text-black'
                      : 'border-white/[0.12] bg-[#050507] text-zinc-300 hover:border-white/30 hover:text-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {subView === 'features' && (
          <div className="grid gap-2 sm:grid-cols-2" data-testid="v83-feature-switches-grid">
            {currentView.featureSwitches.map(sw => (
              <div
                key={sw.featureId}
                className="rounded-xl border border-white/[0.08] bg-black px-3.5 py-2.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="font-mono text-xs font-semibold text-zinc-100 truncate">
                    {sw.featureId}
                  </div>
                  {sw.blockingDependencies.length > 0 && (
                    <div className="mt-0.5 text-[11px] text-zinc-500 truncate">
                      Blocked by: {sw.blockingDependencies.join(', ')}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                      sw.effectiveStatus === 'available'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                        : 'border-white/[0.12] bg-[#050507] text-zinc-400'
                    }`}
                  >
                    {formatReasonBadge(sw.reasonCode)}
                  </span>
                  {sw.switchDisabled && (
                    <Lock className="w-3.5 h-3.5 text-zinc-500" aria-label="Switch locked by policy" />
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {subView === 'deciders' && (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="v83-deciders-grid">
            {currentView.deciders.map(decider => (
              <div
                key={decider.deciderId}
                className="rounded-xl border border-white/[0.08] bg-black px-3.5 py-3 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-white truncate">
                    {decider.deciderId}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                      decider.enabled
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                        : 'border-white/[0.12] bg-[#050507] text-zinc-400'
                    }`}
                  >
                    {decider.enabled ? decider.mode : 'disabled'}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-zinc-400 font-space tabular-nums">
                  <span>Threshold: {decider.threshold.toFixed(2)}</span>
                  <span>Max esc: {decider.maxEscalations}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {subView === 'candidates' && (
          <div className="space-y-2.5" data-testid="v83-candidates-list">
            {currentView.candidateModels.map(model => (
              <div
                key={model.templateId}
                className="rounded-xl border border-white/[0.08] bg-black px-4 py-3 flex flex-wrap items-start justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-white">{model.label}</span>
                    <span className="rounded-full border border-white/[0.10] bg-[#050507] px-2 py-0.5 text-[10px] font-semibold text-zinc-300">
                      {model.role}
                    </span>
                    <span className="rounded-full border border-white/[0.10] bg-[#050507] px-2 py-0.5 text-[10px] font-semibold text-zinc-400">
                      {model.qualification}
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-zinc-400 break-all">
                    {model.provider} · {model.modelRevision}
                  </div>
                  {model.blockingReasons.length > 0 && (
                    <div className="mt-1.5 text-[11px] text-amber-300">
                      Gate: {model.blockingReasons.join(' · ')}
                    </div>
                  )}
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold shrink-0 ${
                    model.selectable
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      : 'border-amber-400/30 bg-amber-400/10 text-amber-300'
                  }`}
                >
                  {model.selectable ? (
                    <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{model.selectable ? 'Gate Eligible' : 'Verification Locked'}</span>
                </span>
              </div>
            ))}
          </div>
        )}

        {subView === 'cost_diff' && (
          <div className="rounded-xl border border-white/[0.08] bg-black p-4 space-y-4" data-testid="v83-cost-diff-preview">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Complete-Plan Per-Query Preview ({leanBaselineView.label} → {currentView.label})
                </div>
                <p className="mt-0.5 text-xs text-zinc-400">
                  Exact BigInt union over unique billable leaves; provider funding fees are reported separately from metered spend.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {([550, 800] as const).map(bps => (
                  <button
                    key={bps}
                    type="button"
                    aria-pressed={fundingFeeBps === bps}
                    onClick={() => setFundingFeeBps(bps)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold font-space tabular-nums cursor-pointer ${
                      fundingFeeBps === bps
                        ? 'border-white bg-white text-black'
                        : 'border-white/[0.12] bg-[#050507] text-zinc-300 hover:border-white/30'
                    }`}
                  >
                    {(bps / 100).toFixed(1)}% fee
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-white/[0.08] bg-[#050507] p-3">
                <div className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold">
                  Baseline Usage (Lean)
                </div>
                <div className="mt-1 text-lg font-bold font-space text-white tabular-nums">
                  {formatMicroUsdBigInt(costDiffPreview.diff.baselineMicroUsd)}
                </div>
                <div className="mt-0.5 text-[11px] text-zinc-400 tabular-nums">
                  Funding fee: {formatMicroUsdBigInt(costDiffPreview.baselineFunding.fundingFeeMicroUsd)}
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.08] bg-[#050507] p-3">
                <div className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold">
                  Candidate Usage ({currentView.profileId})
                </div>
                <div className="mt-1 text-lg font-bold font-space text-white tabular-nums">
                  {formatMicroUsdBigInt(costDiffPreview.diff.candidateMicroUsd)}
                </div>
                <div className="mt-0.5 text-[11px] text-zinc-400 tabular-nums">
                  Funding fee: {formatMicroUsdBigInt(costDiffPreview.candidateFunding.fundingFeeMicroUsd)} · Cash:{' '}
                  {formatMicroUsdBigInt(costDiffPreview.candidateFunding.totalCashOutflowMicroUsd)}
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.08] bg-[#050507] p-3">
                <div className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold">
                  Complete-Plan Delta
                </div>
                <div className="mt-1 text-lg font-bold font-space text-white tabular-nums">
                  {costDiffPreview.diff.deltaMicroUsd > 0n ? '+' : ''}
                  {formatMicroUsdBigInt(costDiffPreview.diff.deltaMicroUsd)}
                </div>
                <div className="mt-0.5 text-[11px] text-zinc-400 tabular-nums">
                  +{costDiffPreview.diff.addedLeafIds.length} added · -{costDiffPreview.diff.removedLeafIds.length} removed
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
