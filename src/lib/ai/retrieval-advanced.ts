/**
 * GetStudy AI V8.3 — Sprint 8 Phase 3 Retrieval & Verification Engines (All Gated OFF by Default):
 *   - F22: Multimodal embeddings & visual search qualification (single active space,
 *          per-checkpoint modality capability, normalized crop geometry, never proves content).
 *   - F23: Conditional bounded reranker admission & retriever-vs-reranker miss attribution.
 *   - F31: Optional stronger V3 proof reviewer escalation gate (conditional on mandatory V2,
 *          strict 3-way model-family independence, never substitutes for V2).
 *
 * Pure zero-I/O server module (never imported by browser components).
 */

function normModelFamily(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

function nonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t.length > 0 ? t : null;
}

// ============================================================================
// F22 — Multimodal Embeddings & Visual Search Qualification
// ============================================================================

export interface NormalizedCropGeometry {
  readonly x: number; // [0, 1)
  readonly y: number; // [0, 1)
  readonly width: number; // (0, 1]
  readonly height: number; // (0, 1]
}

export interface MultimodalEmbeddingSpaceSpec {
  readonly spaceId: string;
  readonly checkpointRevision: string;
  readonly dimensions: number;
  readonly textToImageQualified: boolean;
  readonly imageToTextQualified: boolean;
  readonly imageToImageQualified: boolean;
  readonly measuredVisualRecallDelta: number; // must be > 0 over direct/FTS/text baseline
  readonly activeSpaceCount: number; // V8.3 single active multimodal space invariant (must be 1)
  readonly featureEnabled: boolean;
}

export interface MultimodalQueryRequest {
  readonly queryMode: 'text_to_image' | 'image_to_text' | 'image_to_image';
  readonly indexSpaceId: string;
  readonly cropGeometry?: NormalizedCropGeometry | null;
}

export interface MultimodalQualificationDecision {
  readonly allowed: boolean;
  /** Hard V8.3 F22 invariant: embeddings retrieve candidate crops only; NEVER prove content. */
  readonly visualEmbeddingProvesContent: false;
  readonly reasonCode:
    | 'qualified_multimodal_retrieval'
    | 'feature_disabled'
    | 'multiple_multimodal_spaces_forbidden'
    | 'invalid_space_spec'
    | 'visual_recall_not_proven'
    | 'space_version_mismatch'
    | 'query_mode_not_qualified'
    | 'invalid_crop_geometry';
}

export function isValidCropGeometry(g: NormalizedCropGeometry | null | undefined): boolean {
  if (!g || typeof g !== 'object') return false;
  const { x, y, width, height } = g;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return false;
  }
  return (
    x >= 0 &&
    x < 1 &&
    y >= 0 &&
    y < 1 &&
    width > 0 &&
    width <= 1 &&
    height > 0 &&
    height <= 1 &&
    x + width <= 1 + 1e-9 &&
    y + height <= 1 + 1e-9
  );
}

export function evaluateMultimodalEmbeddingQualification(
  spec: MultimodalEmbeddingSpaceSpec,
  req: MultimodalQueryRequest,
): MultimodalQualificationDecision {
  const deny = (reasonCode: MultimodalQualificationDecision['reasonCode']): MultimodalQualificationDecision => ({
    allowed: false,
    visualEmbeddingProvesContent: false,
    reasonCode,
  });

  if (spec.featureEnabled !== true) return deny('feature_disabled');
  if (Number.isSafeInteger(spec.activeSpaceCount) && spec.activeSpaceCount > 1) {
    return deny('multiple_multimodal_spaces_forbidden');
  }
  if (!Number.isSafeInteger(spec.activeSpaceCount) || spec.activeSpaceCount !== 1) {
    return deny('invalid_space_spec');
  }

  const spaceId = nonEmptyString(spec.spaceId);
  const checkpointRev = nonEmptyString(spec.checkpointRevision);
  const indexSpaceId = nonEmptyString(req.indexSpaceId);
  if (
    !spaceId ||
    !checkpointRev ||
    !indexSpaceId ||
    !Number.isSafeInteger(spec.dimensions) ||
    spec.dimensions < 64 ||
    spec.dimensions > 8192 ||
    !Number.isFinite(spec.measuredVisualRecallDelta)
  ) {
    return deny('invalid_space_spec');
  }
  if (spec.measuredVisualRecallDelta <= 0) return deny('visual_recall_not_proven');
  if (spaceId !== indexSpaceId) return deny('space_version_mismatch');

  // S8-R1-F1: Exhaustive explicit allowlist for queryMode (unknown modes ALWAYS fail closed!)
  switch (req.queryMode) {
    case 'text_to_image':
      if (spec.textToImageQualified !== true) return deny('query_mode_not_qualified');
      break;
    case 'image_to_text':
      if (spec.imageToTextQualified !== true) return deny('query_mode_not_qualified');
      if (!isValidCropGeometry(req.cropGeometry)) return deny('invalid_crop_geometry');
      break;
    case 'image_to_image':
      if (spec.imageToImageQualified !== true) return deny('query_mode_not_qualified');
      if (!isValidCropGeometry(req.cropGeometry)) return deny('invalid_crop_geometry');
      break;
    default:
      return deny('query_mode_not_qualified');
  }

  return {
    allowed: true,
    visualEmbeddingProvesContent: false,
    reasonCode: 'qualified_multimodal_retrieval',
  };
}

// ============================================================================
// F23 — Conditional Bounded Reranker & Miss Attribution
// ============================================================================

export interface RerankerAdmissionInput {
  readonly rerankerEnabled: boolean;
  readonly rerankerQualified: boolean;
  readonly candidateCount: number;
  readonly maxCandidates: number; // hard ceiling e.g. 24
  readonly missingRequiredGroups: boolean;
  readonly highRiskQuery: boolean;
  readonly addedCostMicroUsd: bigint;
  readonly remainingEnvelopeMicroUsd: bigint;
}

export interface RerankerAdmissionDecision {
  readonly runReranker: boolean;
  readonly reasonCode:
    | 'admitted_bounded_rerank'
    | 'reranker_disabled_or_unqualified'
    | 'invalid_candidate_bounds'
    | 'candidate_set_exceeds_bound'
    | 'not_warranted_low_risk_complete'
    | 'budget_insufficient';
}

export function evaluateRerankerAdmission(input: RerankerAdmissionInput): RerankerAdmissionDecision {
  if (input.rerankerEnabled !== true || input.rerankerQualified !== true) {
    return { runReranker: false, reasonCode: 'reranker_disabled_or_unqualified' };
  }
  if (
    !Number.isSafeInteger(input.candidateCount) ||
    !Number.isSafeInteger(input.maxCandidates) ||
    input.candidateCount < 1 ||
    input.maxCandidates < 1 ||
    input.maxCandidates > 64
  ) {
    return { runReranker: false, reasonCode: 'invalid_candidate_bounds' };
  }
  if (input.candidateCount > input.maxCandidates) {
    return { runReranker: false, reasonCode: 'candidate_set_exceeds_bound' };
  }
  if (input.missingRequiredGroups !== true && input.highRiskQuery !== true) {
    return { runReranker: false, reasonCode: 'not_warranted_low_risk_complete' };
  }
  if (
    typeof input.addedCostMicroUsd !== 'bigint' ||
    typeof input.remainingEnvelopeMicroUsd !== 'bigint' ||
    input.addedCostMicroUsd < 0n ||
    input.remainingEnvelopeMicroUsd < 0n ||
    input.addedCostMicroUsd > input.remainingEnvelopeMicroUsd
  ) {
    return { runReranker: false, reasonCode: 'budget_insufficient' };
  }
  return { runReranker: true, reasonCode: 'admitted_bounded_rerank' };
}

export interface RetrievalVsRerankerMissAttribution {
  readonly totalRequiredGroups: number;
  readonly retrieverFoundGroupIds: readonly string[];
  readonly retrieverMissedGroupIds: readonly string[];
  readonly rerankerKeptGroupIds: readonly string[];
  readonly rerankerDroppedGroupIds: readonly string[];
}

export function attributeRetrievalVsRerankerMiss(args: {
  readonly requiredGroupIds: readonly string[];
  readonly retrievedCandidateGroupIds: readonly string[];
  readonly rerankedTopKGroupIds: readonly string[];
}): RetrievalVsRerankerMissAttribution {
  const required = [...new Set(args.requiredGroupIds)];
  const retrievedSet = new Set(args.retrievedCandidateGroupIds);
  const rerankedSet = new Set(args.rerankedTopKGroupIds);

  const retrieverFoundGroupIds: string[] = [];
  const retrieverMissedGroupIds: string[] = [];
  const rerankerKeptGroupIds: string[] = [];
  const rerankerDroppedGroupIds: string[] = [];

  for (const gid of required) {
    if (!retrievedSet.has(gid)) {
      retrieverMissedGroupIds.push(gid);
    } else {
      retrieverFoundGroupIds.push(gid);
      if (rerankedSet.has(gid)) {
        rerankerKeptGroupIds.push(gid);
      } else {
        rerankerDroppedGroupIds.push(gid);
      }
    }
  }

  return {
    totalRequiredGroups: required.length,
    retrieverFoundGroupIds,
    retrieverMissedGroupIds,
    rerankerKeptGroupIds,
    rerankerDroppedGroupIds,
  };
}

// ============================================================================
// F31 — Optional Stronger V3 Proof Reviewer Gate
// ============================================================================

export interface V3EscalationInput {
  readonly v3Enabled: boolean;
  readonly v3Qualified: boolean;
  readonly v2ReceiptValid: boolean;
  readonly v2Accepted: boolean;
  readonly highRiskProofComplexity: boolean;
  readonly solverModelFamily: string;
  readonly v2CriticModelFamily: string;
  readonly v3ReviewerModelFamily: string;
  readonly v3ReserveMicroUsd: bigint;
  readonly remainingEnvelopeMicroUsd: bigint;
  readonly remainingDeadlineMs: number;
  readonly minV3DeadlineMs: number;
}

export interface V3EscalationDecision {
  readonly escalateToV3: boolean;
  /** Hard V8.3 F31 invariant: V3 NEVER substitutes for mandatory V2. */
  readonly substitutesForV2: false;
  readonly reasonCode:
    | 'escalate_v3_conditional_on_v2'
    | 'v3_disabled_or_unqualified'
    | 'mandatory_v2_required'
    | 'v2_already_rejected'
    | 'not_high_risk_proof'
    | 'v3_non_independent_model_family'
    | 'budget_or_deadline_insufficient';
}

export function evaluateV3ProofReviewEscalation(input: V3EscalationInput): V3EscalationDecision {
  const deny = (reasonCode: V3EscalationDecision['reasonCode']): V3EscalationDecision => ({
    escalateToV3: false,
    substitutesForV2: false,
    reasonCode,
  });

  if (input.v3Enabled !== true || input.v3Qualified !== true) return deny('v3_disabled_or_unqualified');
  if (input.v2ReceiptValid !== true) return deny('mandatory_v2_required');
  if (input.v2Accepted !== true) return deny('v2_already_rejected');
  if (input.highRiskProofComplexity !== true) return deny('not_high_risk_proof');

  // S8-R1-F1 + N1: Strict pairwise 3-way model-family independence with separator normalization
  const sFam = normModelFamily(input.solverModelFamily);
  const v2Fam = normModelFamily(input.v2CriticModelFamily);
  const v3Fam = normModelFamily(input.v3ReviewerModelFamily);
  if (!sFam || !v2Fam || !v3Fam || sFam === v2Fam || v3Fam === sFam || v3Fam === v2Fam) {
    return deny('v3_non_independent_model_family');
  }

  if (
    typeof input.v3ReserveMicroUsd !== 'bigint' ||
    typeof input.remainingEnvelopeMicroUsd !== 'bigint' ||
    input.v3ReserveMicroUsd < 0n ||
    input.remainingEnvelopeMicroUsd < 0n ||
    input.v3ReserveMicroUsd > input.remainingEnvelopeMicroUsd ||
    !Number.isFinite(input.remainingDeadlineMs) ||
    !Number.isFinite(input.minV3DeadlineMs) ||
    input.minV3DeadlineMs <= 0 ||
    input.remainingDeadlineMs < input.minV3DeadlineMs
  ) {
    return deny('budget_or_deadline_insufficient');
  }

  return {
    escalateToV3: true,
    substitutesForV2: false,
    reasonCode: 'escalate_v3_conditional_on_v2',
  };
}

const VALID_V2_VERDICTS = new Set<string>(['pass', 'needs_repair', 'reject', 'inconclusive']);
const VALID_V3_VERDICTS = new Set<string>(['pass', 'severe_error', 'minor_error', 'inconclusive']);

export function combineV2AndV3Verdicts(args: {
  readonly v2Verdict: 'pass' | 'needs_repair' | 'reject' | 'inconclusive';
  readonly v3Verdict: 'pass' | 'severe_error' | 'minor_error' | 'inconclusive' | null;
}): {
  readonly finalVerdict: 'pass' | 'reject' | 'needs_repair' | 'inconclusive';
  readonly disagreementRecorded: boolean;
} {
  // S8-R1-F1: Fail closed on unknown runtime verdicts; severe_error ALWAYS escalates to reject!
  if (!VALID_V2_VERDICTS.has(args.v2Verdict)) {
    return { finalVerdict: 'inconclusive', disagreementRecorded: true };
  }
  if (args.v3Verdict !== null && !VALID_V3_VERDICTS.has(args.v3Verdict)) {
    return { finalVerdict: 'inconclusive', disagreementRecorded: true };
  }

  if (args.v3Verdict === 'severe_error') {
    return {
      finalVerdict: 'reject',
      disagreementRecorded: args.v2Verdict !== 'reject',
    };
  }

  if (args.v2Verdict !== 'pass') {
    return {
      finalVerdict: args.v2Verdict,
      disagreementRecorded: args.v3Verdict === 'pass',
    };
  }
  if (args.v3Verdict === null || args.v3Verdict === 'pass') {
    return { finalVerdict: 'pass', disagreementRecorded: false };
  }
  if (args.v3Verdict === 'minor_error') {
    return { finalVerdict: 'needs_repair', disagreementRecorded: true };
  }
  return { finalVerdict: 'inconclusive', disagreementRecorded: true };
}
