import {
  PROFILE_DEFINITIONS,
  compileEffectivePolicy,
  validateDeciderPolicies,
  type AiProfileId,
  type DeciderId,
  type DeciderPolicy,
  type PolicyFeatureGraph,
} from '../policy-compiler.ts';
import {
  V83_PREPROMPT_REGISTRY,
  computeStudioConfigDigest,
  type OperationLimits,
  type StudioOperationRuntimeBinding,
  type StudioV83ConfigDraft,
  type V83OperationId,
} from '../prompt-registry.ts';
import {
  evaluateModelVerificationGate,
  validateCriticEndpointPairing,
  type V83CandidateModelTemplate,
} from '../studio-models.ts';
import { assertEmbeddingSpaceCompatible } from '../hybrid-retrieval.ts';

// ============================================================================
// Sprint 4 (T4.7 / F02, F05, F65–F67): Live Runtime AI Studio Configuration Binding
// ============================================================================

export interface ResolveOperationExecutionPlanInput {
  readonly operationId: V83OperationId;
  readonly requestedProfile?: AiProfileId;
  readonly publishedConfig: StudioV83ConfigDraft;
  readonly approvedEvaluationDigest: string;
  readonly featureGraph: PolicyFeatureGraph;
  readonly policyCurrent: boolean;
  readonly emergencyStopped?: boolean;
  readonly budgetBlocked?: boolean;
  readonly indexEmbeddingSpaceId: string;
  readonly registeredEndpoints: ReadonlyMap<string, V83CandidateModelTemplate>;
  readonly nowIsoUtc: string;
  readonly taskDifficultyScore?: number; // 0..1 evaluated against deciders.difficulty_risk.threshold
  readonly requiresVision?: boolean;
  readonly allowPilotOnly?: boolean;
}

export type ResolvedOperationExecutionPlan =
  | {
      readonly admitted: true;
      readonly operationId: V83OperationId;
      readonly effectiveProfile: AiProfileId;
      readonly escalatedToPremium: boolean;
      readonly configDigest: string;
      readonly endpointId: string | null;
      readonly backupEndpointId: string | null;
      readonly criticEndpointId: string | null;
      readonly skillId: string;
      readonly promptVersion: string;
      readonly promptDigest: string;
      readonly schemaVersion: string;
      readonly allowedContext: readonly string[];
      readonly allowedTools: readonly string[];
      readonly reasoningEffort: 'none' | 'low' | 'medium' | 'high';
      readonly limits: OperationLimits;
      readonly fallbackMode: 'excerpts_only' | 'backup_then_excerpts' | 'deny';
      readonly embeddingSpaceId: string;
      readonly deciders: Readonly<Record<DeciderId, DeciderPolicy>>;
      readonly budgetEnvelopeMicroUsd: number;
    }
  | {
      readonly admitted: false;
      readonly operationId: V83OperationId;
      readonly reasonCode: string;
      readonly details: readonly string[];
    };

/**
 * Resolves the live execution plan for the very next eligible request directly from
 * Studio's published, approved configuration:
 *   1. Verifies exact SHA-256 config-digest approval binding (unapproved drafts rejected).
 *   2. Validates all 13 deciders and embedding space compatibility against the index space.
 *   3. Compiles deny-only effective policy for the active/requested profile (enforcing V2 lock).
 *   4. Applies adaptive difficulty_risk decider escalation when profile === 'adaptive'.
 *   5. Verifies selected operation endpoint + backup + independent V2 critic via verification gate.
 *   6. Returns the exact runtime binding (model, skill, pre-prompt digest, context, tools,
 *      reasoning effort, limits, fallback, embedding space, deciders, budget envelope).
 */
export function resolveOperationExecutionPlan(
  input: ResolveOperationExecutionPlanInput,
): ResolvedOperationExecutionPlan {
  const deny = (reasonCode: string, details: readonly string[] = []): ResolvedOperationExecutionPlan => ({
    admitted: false,
    operationId: input.operationId,
    reasonCode,
    details,
  });

  // 1. Fail-closed config digest approval binding (S01–S19 parity)
  const configDigest = computeStudioConfigDigest(input.publishedConfig);
  if (input.approvedEvaluationDigest !== configDigest) {
    return deny('unapproved_config_digest', ['publishedConfig digest does not match approvedEvaluationDigest']);
  }

  // 2. Validate all 13 deciders
  const deciderCheck = validateDeciderPolicies(input.publishedConfig.deciders);
  if (!deciderCheck.valid) {
    return deny('invalid_decider_policies', deciderCheck.errors);
  }

  // 3. Enforce embedding model & index-space compatibility BEFORE query or execution
  const embedCheck = assertEmbeddingSpaceCompatible(
    input.publishedConfig.embeddingSpaceId,
    input.indexEmbeddingSpaceId,
  );
  if (!embedCheck.ok) {
    return deny('embedding_space_incompatible', [
      `config=${input.publishedConfig.embeddingSpaceId}`,
      `index=${input.indexEmbeddingSpaceId}`,
      embedCheck.reason,
    ]);
  }

  // 4. Determine effective profile (with adaptive difficulty_risk decider threshold!)
  const baseProfile: AiProfileId = input.requestedProfile ?? input.publishedConfig.activeProfile;
  if (!Object.prototype.hasOwnProperty.call(PROFILE_DEFINITIONS, baseProfile)) {
    return deny('unknown_profile', [String(baseProfile)]);
  }
  const diffDecider = input.publishedConfig.deciders.difficulty_risk;
  const diffScore = input.taskDifficultyScore ?? 0;
  let effectiveProfile: AiProfileId = baseProfile;
  let escalatedToPremium = false;
  if (baseProfile === 'adaptive' && diffDecider.enabled && diffDecider.mode !== 'disabled') {
    if (diffScore >= diffDecider.threshold) {
      effectiveProfile = 'premium';
      escalatedToPremium = true;
    } else {
      effectiveProfile = 'affordable';
    }
  }

  // 5. Compile deny-only effective policy for effectiveProfile
  const compiled = compileEffectivePolicy({
    graph: input.featureGraph,
    profileId: effectiveProfile,
    policyCurrent: input.policyCurrent,
    emergencyStopped: input.emergencyStopped,
    budgetBlocked: input.budgetBlocked,
    allowPilotOnly: input.allowPilotOnly,
  });
  if (!compiled.valid) {
    return deny('invalid_policy_graph', compiled.graphErrors);
  }
  const feature = compiled.features[input.operationId];
  if (!feature || feature.effectiveStatus !== 'available') {
    return deny(feature?.reasonCode ?? 'operation_not_in_policy', feature?.blockingDependencies ?? []);
  }

  // Server-owned registry & mandatory-V2 enforcement (X-62cc98ced7, #25).
  const opSpec = V83_PREPROMPT_REGISTRY[input.operationId];
  if (!opSpec || !opSpec.supported) {
    return deny('operation_unsupported_in_registry', [input.operationId]);
  }
  if (opSpec.requiresIndependentV2) {
    const v2Feature = compiled.features['verify.v2'];
    if (!v2Feature || v2Feature.effectiveStatus !== 'available') {
      return deny(v2Feature?.reasonCode ?? 'verify_v2_unavailable', ['verify.v2']);
    }
  }

  // 6. Merge operation base binding with profile-specific override
  const baseOpBinding = input.publishedConfig.operations[input.operationId];
  if (!baseOpBinding) {
    return deny('operation_binding_missing', [input.operationId]);
  }
  const profileOpOverride: Partial<StudioOperationRuntimeBinding> =
    input.publishedConfig.profileOverrides?.[effectiveProfile]?.[input.operationId] ??
    input.publishedConfig.profileOverrides?.[baseProfile]?.[input.operationId] ??
    {};

  const effectiveOp: StudioOperationRuntimeBinding = {
    ...baseOpBinding,
    ...profileOpOverride,
    limits: {
      ...baseOpBinding.limits,
      ...(profileOpOverride.limits ?? {}),
    },
  };

  const profileDef = PROFILE_DEFINITIONS[effectiveProfile];
  if (!profileDef.allowExternalInference && (effectiveOp.endpointId !== null || effectiveOp.backupEndpointId !== null)) {
    return deny('external_inference_forbidden_in_profile', [effectiveProfile]);
  }
  if (effectiveOp.endpointId === null && effectiveOp.backupEndpointId !== null) {
    return deny('orphan_backup_endpoint_forbidden', [effectiveOp.backupEndpointId]);
  }

  // 7. Verify endpoint availability, revision, modality, ZDR, vision, parity & expiry gate when external endpoint is set
  let criticEndpointId: string | null = null;
  if (effectiveOp.endpointId !== null) {
    const primaryTpl = input.registeredEndpoints.get(effectiveOp.endpointId);
    if (!primaryTpl) {
      return deny('endpoint_not_registered', [effectiveOp.endpointId]);
    }
    const primaryGate = evaluateModelVerificationGate(primaryTpl, input.nowIsoUtc, {
      allowPilotOnly: input.allowPilotOnly,
    });
    if (!primaryGate.selectable) {
      return deny('endpoint_verification_failed', primaryGate.reasons);
    }
    if (input.requiresVision === true && !primaryTpl.visionQualified) {
      return deny('primary_vision_qualification_required', [effectiveOp.endpointId]);
    }

    let backupTpl: typeof primaryTpl | null = null;
    if (effectiveOp.backupEndpointId !== null) {
      if (effectiveOp.backupEndpointId === effectiveOp.endpointId) {
        return deny('duplicate_backup_endpoint_forbidden', [effectiveOp.backupEndpointId]);
      }
      const resolvedBackup = input.registeredEndpoints.get(effectiveOp.backupEndpointId);
      if (!resolvedBackup) {
        return deny('backup_endpoint_not_registered', [effectiveOp.backupEndpointId]);
      }
      backupTpl = resolvedBackup;
      const backupGate = evaluateModelVerificationGate(backupTpl, input.nowIsoUtc, {
        allowPilotOnly: input.allowPilotOnly,
      });
      if (!backupGate.selectable) {
        return deny('backup_endpoint_verification_failed', backupGate.reasons);
      }
      if (input.requiresVision === true && !backupTpl.visionQualified) {
        return deny('backup_vision_qualification_required', [effectiveOp.backupEndpointId]);
      }
      if (
        backupTpl.region !== primaryTpl.region ||
        backupTpl.retentionPolicy !== primaryTpl.retentionPolicy ||
        backupTpl.capabilityClass !== primaryTpl.capabilityClass
      ) {
        return deny('backup_parity_mismatch', [
          `region:${backupTpl.region}/${primaryTpl.region}`,
          `retention:${backupTpl.retentionPolicy}/${primaryTpl.retentionPolicy}`,
          `capability:${backupTpl.capabilityClass}/${primaryTpl.capabilityClass}`,
        ]);
      }
    }

    // Checked operations MUST bind an independent verified V2 critic endpoint (for BOTH primary AND backup; #27)!
    if (opSpec.requiresIndependentV2) {
      const criticOpBase = input.publishedConfig.operations['verify.v2'];
      const criticOverride =
        input.publishedConfig.profileOverrides?.[effectiveProfile]?.['verify.v2'] ??
        input.publishedConfig.profileOverrides?.[baseProfile]?.['verify.v2'] ??
        {};
      const v2EndpointId =
        'endpointId' in criticOverride
          ? (criticOverride.endpointId ?? null)
          : (criticOpBase?.endpointId ?? null);
      if (!v2EndpointId) {
        return deny('independent_critic_endpoint_missing', ['verify.v2']);
      }
      const criticTpl = input.registeredEndpoints.get(v2EndpointId);
      if (!criticTpl) {
        return deny('independent_critic_not_registered', [v2EndpointId]);
      }
      const criticGate = evaluateModelVerificationGate(criticTpl, input.nowIsoUtc, {
        allowPilotOnly: input.allowPilotOnly,
      });
      if (!criticGate.selectable) {
        return deny('independent_critic_verification_failed', criticGate.reasons);
      }
      const pairCheck = validateCriticEndpointPairing(
        primaryTpl,
        criticTpl,
        input.requiresVision === true,
      );
      if (!pairCheck.ok) {
        return deny('critic_independence_failed', pairCheck.reasons);
      }
      if (backupTpl) {
        const backupPairCheck = validateCriticEndpointPairing(
          backupTpl,
          criticTpl,
          input.requiresVision === true,
        );
        if (!backupPairCheck.ok) {
          return deny('backup_critic_independence_failed', backupPairCheck.reasons);
        }
      }
      criticEndpointId = v2EndpointId;
    }
  }

  return {
    admitted: true,
    operationId: input.operationId,
    effectiveProfile,
    escalatedToPremium,
    configDigest,
    endpointId: effectiveOp.endpointId,
    backupEndpointId: effectiveOp.backupEndpointId,
    criticEndpointId,
    skillId: effectiveOp.skillId,
    promptVersion: effectiveOp.promptVersion,
    promptDigest: effectiveOp.promptDigest,
    schemaVersion: effectiveOp.schemaVersion,
    allowedContext: effectiveOp.allowedContext,
    allowedTools: effectiveOp.allowedTools,
    reasoningEffort: effectiveOp.reasoningEffort,
    limits: effectiveOp.limits,
    fallbackMode: effectiveOp.fallbackMode,
    embeddingSpaceId: input.publishedConfig.embeddingSpaceId,
    deciders: input.publishedConfig.deciders,
    budgetEnvelopeMicroUsd: input.publishedConfig.budgetEnvelopeMicroUsd,
  };
}

