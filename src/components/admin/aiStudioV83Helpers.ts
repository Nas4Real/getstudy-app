import {
  AI_PROFILE_IDS,
  DECIDER_IDS,
  DEFAULT_DECIDER_POLICIES,
  PROFILE_DEFINITIONS,
  buildDefaultV83FeatureGraph,
  compileEffectivePolicy,
  type AiProfileId,
  type CompiledFeaturePolicy,
  type DeciderPolicy,
  type PolicyFeatureGraph,
} from '../../lib/ai/policy-compiler.ts';
import {
  V83_CANDIDATE_MODEL_TEMPLATES,
  evaluateModelVerificationGate,
  type V83CandidateModelTemplate,
} from '../../lib/ai/studio-models.ts';
import {
  computeCompletePlanDiff,
  computeProviderFundingBreakdown,
  type BillablePlanLeaf,
  type CompletePlanDiffResult,
} from '../../lib/ai/cost-engine.ts';

/**
 * Pure browser-safe (zero node:crypto, zero server-AI runtime imports) view-model helpers
 * for AI Studio V8.3 4-hub integration (Sprint 4 T4.6 — F65–F67, F71–F72).
 *
 * Guarantees:
 *   - Unimplemented / unqualified features render explicitly disabled with reasonCode.
 *   - Verified late-2026 candidate model templates display exact verification & expiry status.
 *   - Complete-plan cost diff preview is strictly read-only with separate funding fees.
 */

export interface StudioFeatureSwitchCard {
  readonly featureId: string;
  readonly effectiveStatus: 'available' | 'off';
  readonly switchDisabled: boolean;
  readonly reasonCode: CompiledFeaturePolicy['reasonCode'];
  readonly blockingDependencies: readonly string[];
  readonly label: string;
}

export interface StudioCandidateModelCard {
  readonly templateId: string;
  readonly label: string;
  readonly role: V83CandidateModelTemplate['role'];
  readonly modelRevision: string;
  readonly provider: string;
  readonly selectable: boolean;
  readonly qualification: V83CandidateModelTemplate['qualification'];
  readonly blockingReasons: readonly string[];
}

export interface StudioProfileSummaryView {
  readonly profileId: AiProfileId;
  readonly label: string;
  readonly description: string;
  readonly availableFeatureCount: number;
  readonly disabledFeatureCount: number;
  readonly featureSwitches: readonly StudioFeatureSwitchCard[];
  readonly deciders: readonly DeciderPolicy[];
  readonly candidateModels: readonly StudioCandidateModelCard[];
}

export function buildStudioV83ProfileView(args: {
  readonly profileId: AiProfileId;
  readonly nowIsoUtc: string;
  readonly graph?: PolicyFeatureGraph;
  readonly policyCurrent?: boolean;
  readonly emergencyStopped?: boolean;
  readonly allowPilotOnly?: boolean;
}): StudioProfileSummaryView {
  const graph = args.graph ?? buildDefaultV83FeatureGraph();
  const compiled = compileEffectivePolicy({
    graph,
    profileId: args.profileId,
    policyCurrent: args.policyCurrent ?? true,
    emergencyStopped: args.emergencyStopped ?? false,
    allowPilotOnly: args.allowPilotOnly ?? false,
  });

  const featureSwitches: StudioFeatureSwitchCard[] = Object.values(compiled.features).map((f) => ({
    featureId: f.featureId,
    effectiveStatus: f.effectiveStatus,
    switchDisabled: f.effectiveStatus !== 'available',
    reasonCode: f.reasonCode,
    blockingDependencies: f.blockingDependencies,
    label: f.featureId,
  }));

  const candidateModels: StudioCandidateModelCard[] = V83_CANDIDATE_MODEL_TEMPLATES.map((tpl) => {
    const gate = evaluateModelVerificationGate(tpl, args.nowIsoUtc, {
      allowPilotOnly: args.allowPilotOnly,
    });
    return {
      templateId: tpl.templateId,
      label: tpl.label,
      role: tpl.role,
      modelRevision: tpl.modelRevision,
      provider: tpl.provider,
      selectable: gate.selectable,
      qualification: tpl.qualification,
      blockingReasons: gate.reasons,
    };
  });

  const def = PROFILE_DEFINITIONS[args.profileId];
  return {
    profileId: args.profileId,
    label: def.label,
    description: def.description,
    availableFeatureCount: featureSwitches.filter((s) => s.effectiveStatus === 'available').length,
    disabledFeatureCount: featureSwitches.filter((s) => s.effectiveStatus !== 'available').length,
    featureSwitches,
    deciders: DECIDER_IDS.map((id) => DEFAULT_DECIDER_POLICIES[id]),
    candidateModels,
  };
}

export function buildAllStudioV83ProfileViews(nowIsoUtc: string): readonly StudioProfileSummaryView[] {
  return AI_PROFILE_IDS.map((profileId) => buildStudioV83ProfileView({ profileId, nowIsoUtc }));
}

export function previewStudioPlanCostDiff(
  leaves: readonly BillablePlanLeaf[],
  baselineFlags: Readonly<Record<string, boolean>>,
  candidateFlags: Readonly<Record<string, boolean>>,
  fundingFeeBps: 550 | 800 = 550,
): {
  readonly diff: CompletePlanDiffResult;
  readonly baselineFunding: ReturnType<typeof computeProviderFundingBreakdown>;
  readonly candidateFunding: ReturnType<typeof computeProviderFundingBreakdown>;
} {
  const diff = computeCompletePlanDiff(leaves, baselineFlags, candidateFlags);
  return {
    diff,
    baselineFunding: computeProviderFundingBreakdown(diff.baselineMicroUsd, fundingFeeBps),
    candidateFunding: computeProviderFundingBreakdown(diff.candidateMicroUsd, fundingFeeBps),
  };
}
