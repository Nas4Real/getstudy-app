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

export { AI_PROFILE_IDS, type AiProfileId, type BillablePlanLeaf };

/**
 * Formats an exact integer micro-USD BigInt ($1.00 = 1_000_000n) without floating-point math.
 */
export function formatMicroUsdBigInt(microUsd: bigint): string {
  const neg = microUsd < 0n;
  const abs = neg ? -microUsd : microUsd;
  const dollars = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0');
  return `${neg ? '-' : ''}$${dollars.toString()}.${frac}`;
}

/**
 * Representative per-query billable plan leaves keyed to real V8.3 feature IDs
 * for strictly read-only complete-plan diff previews in AI Studio (C09).
 */
export const DEFAULT_STUDIO_PREVIEW_LEAVES: readonly BillablePlanLeaf[] = Object.freeze([
  {
    leafId: 'leaf.solver.affordable_qwen',
    stageKind: 'solver',
    microUsd: 450n,
    activeWhenAllFlags: ['study.solve'],
  },
  {
    leafId: 'leaf.critic.independent_v2',
    stageKind: 'critic_v2',
    microUsd: 320n,
    activeWhenAllFlags: ['verify.v2'],
  },
  {
    leafId: 'leaf.ocr.multimodal_page',
    stageKind: 'visual_crop',
    microUsd: 210n,
    activeWhenAllFlags: ['document.ocr'],
  },
  {
    leafId: 'leaf.verify.visual_fidelity',
    stageKind: 'visual_crop',
    microUsd: 180n,
    activeWhenAllFlags: ['verify.visual_fidelity'],
  },
  {
    leafId: 'leaf.verify.v3_proof_review',
    stageKind: 'v3',
    microUsd: 2400n,
    activeWhenAllFlags: ['verify.v3'],
  },
  {
    leafId: 'leaf.context.compact',
    stageKind: 'rerank',
    microUsd: 90n,
    activeWhenAllFlags: ['context.compact'],
  },
]);

export function buildStudioProfilePlanFlags(
  view: StudioProfileSummaryView,
): Readonly<Record<string, boolean>> {
  const flags: Record<string, boolean> = {};
  for (const sw of view.featureSwitches) {
    flags[sw.featureId] = sw.effectiveStatus === 'available';
  }
  return flags;
}

/**
 * Pure read-only preview graph promoting ONLY `implemented` V8.3 features to `qualified`
 * so Studio admins can preview post-PBQ profile differences and BigInt complete-plan cost
 * diffs without ever unlocking `unimplemented` features or overriding emergency stops.
 */
export function buildSimulatedQualifiedV83Graph(): PolicyFeatureGraph {
  const base = buildDefaultV83FeatureGraph();
  const out: Record<string, PolicyFeatureGraph[string]> = {};
  for (const [id, node] of Object.entries(base)) {
    out[id] =
      node.implementationStatus === 'implemented'
        ? { ...node, qualification: 'qualified' }
        : node;
  }
  return out;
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
