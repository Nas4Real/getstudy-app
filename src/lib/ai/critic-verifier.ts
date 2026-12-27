import { createHash } from 'node:crypto';
import { filterAuthorizedVisionCrops } from './vision-crop-guard.ts';
import type {
  AnswerRevision,
  CheckOutcome,
  CheckReceipt,
  CheckerRole,
  CheckScope,
  MultimodalImageAttachment,
  ProblemSnapshot,
} from './publication-gate.ts';

/**
 * GetStudy AI V8.3 — Pluggable Independent V2 Critic & Visual-Fidelity Seam
 * (Sprint 3 T3.3 / T3.6 — F02, F26, F30, F31, F61).
 *
 * Enforces Phase 0B-proven verification invariants:
 *   1. True failure-domain independence beyond endpointId inequality:
 *      - Rejects identical endpointId (`self_review_forbidden`).
 *      - Rejects identical modelFamily / base weights (`shared_model_family_forbidden`).
 *      - Rejects identical ZDR hosting provider (`shared_provider_host_forbidden`,
 *        preventing shared-host correlation observed on PrimeIntellect in Phase 0B).
 *   2. Original-crop fidelity guard:
 *      - Critical visual/handwriting obligations CANNOT pass on shared OCR text alone.
 *      - Requires upright orientation-normalized original crop(s) whose SHA-256 digest
 *        matches `ProblemSnapshot.authorizedOriginalCropDigests`.
 *   3. Adversarial prompt-injection & schema hardening (F61):
 *      - Solver draft is strictly delimited inside `<untrusted_solver_draft>` framing.
 *      - Malformed, truncated, empty, or spoofed critic JSON fails closed to `inconclusive`.
 *      - `minor` severity errors NEVER emit `outcome: 'pass'` (triggering bounded repair
 *        or badge downgrade instead of silent false pass).
 *   4. Bounded 1-shot reasoning-starvation retry:
 *      - Supports a single explicit bounded retry with `reasoningEffort: 'low'` when a ZDR
 *        server returns `finishReason: 'length'` with empty visible content (`ADV_V02`).
 *   5. Optional V3 escalation (`proof_reviewer_v3`, e.g. Gemini 4 Hydrogen) is additive
 *      and NEVER replaces mandatory V2 (`semantic_coverage_v2`).
 */

export interface EndpointIndependenceProfile {
  readonly endpointId: string;
  readonly modelFamily: string;
  readonly modelRevision: string;
  readonly providerHost: string;
  readonly visionQualified: boolean;
}

export interface CriticIndependenceResult {
  readonly ok: boolean;
  readonly reasonCode:
    | 'independent'
    | 'self_review_forbidden'
    | 'shared_model_family_forbidden'
    | 'shared_provider_host_forbidden'
    | 'vision_qualification_required'
    | 'missing_independent_original_crop'
    | 'invalid_endpoint_profile';
  readonly telemetry: {
    readonly solverEndpointId: string;
    readonly criticEndpointId: string;
    readonly solverModelFamily: string;
    readonly criticModelFamily: string;
    readonly solverProviderHost: string;
    readonly criticProviderHost: string;
    readonly sharedExtractionWithoutCrop: boolean;
    readonly visualCropIndependent: boolean;
  };
}

export type CriticFindingStatus =
  | 'supported'
  | 'contradicted'
  | 'insufficient_evidence'
  | 'inconclusive';

export type CriticSeverity = 'none' | 'minor' | 'severe';

export interface ParsedObligationFinding {
  readonly obligationId: string;
  readonly blockId: string;
  readonly status: CriticFindingStatus;
  readonly severity: CriticSeverity;
  readonly reason: string;
}

export interface ParsedCriticReport {
  readonly valid: boolean;
  readonly errorCode?: string;
  readonly overallVerdict: CriticFindingStatus;
  readonly overallSeverity: CriticSeverity;
  readonly earliestMaterialError: string | null;
  readonly uncoveredBlockIds: readonly string[];
  readonly findings: readonly ParsedObligationFinding[];
}

export interface CriticAdapterRequest {
  readonly role: 'V2' | 'visual_fidelity' | 'V3';
  readonly criticEndpoint: EndpointIndependenceProfile;
  readonly question: string;
  readonly authorizedEvidenceText: string;
  readonly framedSolverDraft: string;
  readonly requiredObligationIds: readonly string[];
  readonly v1ToolReceiptsSummary: string;
  readonly images?: readonly MultimodalImageAttachment[];
  readonly reasoningMode: 'bounded_max_tokens' | 'low_effort_retry';
  readonly maxOutputTokens: number;
  readonly reasoningMaxTokens?: number;
}

export interface RawCriticAdapterResponse {
  readonly ok: boolean;
  readonly rawText: string;
  readonly finishReason: 'stop' | 'length' | 'error' | string;
  readonly receiptId: string;
  readonly servedModelRevision?: string | null;
  readonly servedProviderHost?: string | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly httpStatus?: number;
  readonly retryAfterSec?: number | null;
  readonly reportedMicroUsd?: bigint | null;
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly adapterOutcome?: 'settled' | 'failed_unbilled' | 'uncertain';
  readonly error?: string;
}

export interface CriticDispatchTelemetry {
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly httpStatus: number;
  readonly retryAfterSec: number | null;
  readonly reportedMicroUsd: bigint | null;
  readonly servedModelRevision: string | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly ledgerOutcome: 'settled' | 'failed_unbilled' | 'uncertain';
}

export interface CoverageCriticAdapter {
  evaluate(request: CriticAdapterRequest): Promise<RawCriticAdapterResponse>;
}

export interface VisualFidelityAdapter {
  evaluateVisualFidelity(request: CriticAdapterRequest): Promise<RawCriticAdapterResponse>;
}

export interface RunCriticVerificationInput {
  readonly snapshot: ProblemSnapshot;
  readonly answerRevision: AnswerRevision;
  readonly solverProfile: EndpointIndependenceProfile;
  readonly criticProfile: EndpointIndependenceProfile;
  readonly question: string;
  readonly authorizedEvidenceText: string;
  readonly v1ToolReceiptsSummary?: string;
  readonly originalCrops?: readonly MultimodalImageAttachment[];
  readonly sharedOcrOnly?: boolean;
  readonly role?: 'V2' | 'visual_fidelity' | 'V3';
  readonly adapter: CoverageCriticAdapter;
  readonly allowStarvationRetry?: boolean;
  readonly reasoningMode?: 'bounded_max_tokens' | 'low_effort_retry';
  readonly maxOutputTokens?: number;
  readonly reasoningMaxTokens?: number;
}

export interface RunCriticVerificationResult {
  readonly status: 'verified_receipts' | 'rejected_independence' | 'inconclusive_fail_closed';
  readonly reasonCode: string;
  readonly retriedAfterStarvation: boolean;
  readonly reasoningStarved: boolean;
  readonly needsRepair: boolean;
  readonly independence: CriticIndependenceResult;
  readonly parsedReport: ParsedCriticReport | null;
  readonly receipts: readonly CheckReceipt[];
  readonly telemetry: CriticDispatchTelemetry | null;
}

const ALLOWED_STATUSES = new Set<string>([
  'supported',
  'contradicted',
  'insufficient_evidence',
  'inconclusive',
]);
const ALLOWED_SEVERITIES = new Set<string>(['none', 'minor', 'severe']);

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sanitizeFramingMeta(value: string): string {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f<>[\]"'`]/g, '')
    .trim()
    .slice(0, 128);
}

/**
 * Frames the untrusted solver draft cleanly as defense-in-depth (never a standalone
 * prompt-injection boundary; authoritative enforcement lives in Fence 1/2 and V2 receipts).
 * Neutralizes whitespace-obfuscated delimiter tags AND escapes block metadata (X-8defd6bbd6).
 */
export function frameUntrustedSolverDraft(answerRevision: AnswerRevision): string {
  const safeRevId = sanitizeFramingMeta(answerRevision.revisionId);
  const safeBlocks = answerRevision.blocks.map((b) => {
    // Neutralize any opening/closing < untrusted_solver_draft ... > tag variant regardless of whitespace/case.
    const escaped = b.content.replace(/<\s*\/?\s*untrusted_solver_draft\b[^>]*>/gi, (match) =>
      match.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    );
    const safeId = sanitizeFramingMeta(b.blockId);
    const safeType = sanitizeFramingMeta(b.type);
    const safeProv = sanitizeFramingMeta(b.provenance);
    return `[BLOCK ${safeId} | type=${safeType} | provenance=${safeProv}]\n${escaped}`;
  });
  return `<untrusted_solver_draft revision="${safeRevId}">\n${safeBlocks.join('\n\n')}\n</untrusted_solver_draft>`;
}

/**
 * Enforces V8.3 + Phase 0B failure-domain independence beyond mere endpointId inequality.
 */
export function validateCriticIndependence(args: {
  readonly solver: EndpointIndependenceProfile;
  readonly critic: EndpointIndependenceProfile;
  readonly snapshot: ProblemSnapshot;
  readonly originalCrops?: readonly MultimodalImageAttachment[];
  readonly sharedOcrOnly?: boolean;
  readonly role?: 'V2' | 'visual_fidelity' | 'V3';
}): CriticIndependenceResult {
  const { solver, critic, snapshot, originalCrops = [], sharedOcrOnly = false, role = 'V2' } = args;

  const hasVisualObligation =
    role === 'visual_fidelity' ||
    snapshot.requiredObligations.some(
      (ob) => ob.requiresOriginalCrop === true || ob.requiredScopes.includes('visual_crop_fidelity'),
    );

  const authorizedDigests = new Set(snapshot.authorizedOriginalCropDigests ?? []);
  const { valid: validIndependentCrops } = filterAuthorizedVisionCrops(originalCrops, authorizedDigests);
  const visualCropIndependent = validIndependentCrops.length > 0 && !sharedOcrOnly;

  const telemetry = {
    solverEndpointId: solver.endpointId,
    criticEndpointId: critic.endpointId,
    solverModelFamily: solver.modelFamily,
    criticModelFamily: critic.modelFamily,
    solverProviderHost: solver.providerHost,
    criticProviderHost: critic.providerHost,
    sharedExtractionWithoutCrop: hasVisualObligation && !visualCropIndependent,
    visualCropIndependent,
  };

  if (
    !norm(solver.endpointId) ||
    !norm(critic.endpointId) ||
    !norm(solver.modelFamily) ||
    !norm(critic.modelFamily) ||
    !norm(solver.providerHost) ||
    !norm(critic.providerHost)
  ) {
    return { ok: false, reasonCode: 'invalid_endpoint_profile', telemetry };
  }

  if (norm(solver.endpointId) === norm(critic.endpointId)) {
    return { ok: false, reasonCode: 'self_review_forbidden', telemetry };
  }

  if (norm(solver.modelFamily) === norm(critic.modelFamily)) {
    return { ok: false, reasonCode: 'shared_model_family_forbidden', telemetry };
  }

  if (norm(solver.providerHost) === norm(critic.providerHost)) {
    return { ok: false, reasonCode: 'shared_provider_host_forbidden', telemetry };
  }

  if (hasVisualObligation && !critic.visionQualified) {
    return { ok: false, reasonCode: 'vision_qualification_required', telemetry };
  }

  if (hasVisualObligation && !visualCropIndependent) {
    return { ok: false, reasonCode: 'missing_independent_original_crop', telemetry };
  }

  return { ok: true, reasonCode: 'independent', telemetry };
}

/**
 * Strictly parses and validates critic JSON findings. Any malformed, truncated,
 * missing-obligation, or out-of-schema response fails closed to `inconclusive`.
 */
export function parseCriticJsonReport(
  rawText: string,
  expectedObligationIds: readonly string[],
  validBlockIds: ReadonlySet<string>,
): ParsedCriticReport {
  const failClosed = (errorCode: string): ParsedCriticReport => ({
    valid: false,
    errorCode,
    overallVerdict: 'inconclusive',
    overallSeverity: 'severe',
    earliestMaterialError: errorCode,
    uncoveredBlockIds: [...validBlockIds],
    findings: [],
  });

  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return failClosed('empty_critic_response');
  }

  const trimmed = rawText.trim();
  // Reject markdown/prose wrappers containing injected JSON tricks; require strict JSON object.
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return failClosed('non_strict_json_envelope');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failClosed('malformed_critic_json');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failClosed('critic_json_not_object');
  }

  const obj = parsed as Record<string, unknown>;
  const overallVerdict = obj.overallVerdict;
  const overallSeverity = obj.overallSeverity;
  if (
    typeof overallVerdict !== 'string' ||
    !ALLOWED_STATUSES.has(overallVerdict) ||
    typeof overallSeverity !== 'string' ||
    !ALLOWED_SEVERITIES.has(overallSeverity)
  ) {
    return failClosed('invalid_overall_verdict_or_severity');
  }

  const rawFindings = obj.findings;
  if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
    return failClosed('missing_obligation_findings');
  }

  const expectedSet = new Set(expectedObligationIds);
  const findings: ParsedObligationFinding[] = [];
  const coveredObligations = new Set<string>();
  const seenPairs = new Set<string>();

  for (const item of rawFindings) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return failClosed('malformed_finding_entry');
    }
    const f = item as Record<string, unknown>;
    if (
      typeof f.obligationId !== 'string' ||
      !expectedSet.has(f.obligationId) ||
      typeof f.blockId !== 'string' ||
      !validBlockIds.has(f.blockId) ||
      typeof f.status !== 'string' ||
      !ALLOWED_STATUSES.has(f.status) ||
      typeof f.severity !== 'string' ||
      !ALLOWED_SEVERITIES.has(f.severity) ||
      typeof f.reason !== 'string' ||
      f.reason.trim().length === 0
    ) {
      return failClosed('invalid_finding_fields');
    }
    const pairKey = `${f.obligationId}::${f.blockId}`;
    if (seenPairs.has(pairKey)) {
      return failClosed('duplicate_finding_pair');
    }
    seenPairs.add(pairKey);
    coveredObligations.add(f.obligationId);
    findings.push({
      obligationId: f.obligationId,
      blockId: f.blockId,
      status: f.status as CriticFindingStatus,
      severity: f.severity as CriticSeverity,
      reason: f.reason.trim().slice(0, 500),
    });
  }

  // Every required obligation must receive an explicit finding (no silently dropped obligations).
  for (const reqId of expectedObligationIds) {
    if (!coveredObligations.has(reqId)) {
      return failClosed(`missing_finding_for_obligation:${reqId}`);
    }
  }

  const uncoveredRaw = Array.isArray(obj.uncoveredBlockIds) ? obj.uncoveredBlockIds : [];
  const uncoveredBlockIds = uncoveredRaw.filter(
    (b): b is string => typeof b === 'string' && validBlockIds.has(b),
  );
  const earliestMaterialError =
    typeof obj.earliestMaterialError === 'string' && obj.earliestMaterialError.trim().length > 0
      ? obj.earliestMaterialError.trim().slice(0, 500)
      : null;

  return {
    valid: true,
    overallVerdict: overallVerdict as CriticFindingStatus,
    overallSeverity: overallSeverity as CriticSeverity,
    earliestMaterialError,
    uncoveredBlockIds,
    findings,
  };
}

function mapFindingToCheckOutcome(status: CriticFindingStatus, severity: CriticSeverity): CheckOutcome {
  // Phase 0B rule (C07/C08): minor errors NEVER produce a passing checked receipt!
  if (status === 'supported' && severity === 'none') {
    return 'pass';
  }
  if (status === 'contradicted' || (status === 'supported' && severity !== 'none')) {
    return 'fail';
  }
  if (status === 'insufficient_evidence') {
    return 'insufficient';
  }
  return 'inconclusive';
}

function defaultScopeForRole(role: 'V2' | 'visual_fidelity' | 'V3'): CheckScope {
  if (role === 'visual_fidelity') return 'visual_crop_fidelity';
  if (role === 'V3') return 'independent_audit_v3';
  return 'semantic_coverage_v2';
}

function extractCriticTelemetry(rawResp: RawCriticAdapterResponse): CriticDispatchTelemetry {
  const httpStatus =
    typeof rawResp.httpStatus === 'number' && Number.isSafeInteger(rawResp.httpStatus)
      ? rawResp.httpStatus
      : rawResp.ok
        ? 200
        : 504;
  let ledgerOutcome: 'settled' | 'failed_unbilled' | 'uncertain';
  if (rawResp.adapterOutcome) {
    ledgerOutcome = rawResp.adapterOutcome;
  } else if (rawResp.ok) {
    ledgerOutcome = 'settled';
  } else if (httpStatus === 404 || httpStatus === 429 || httpStatus === 502 || httpStatus === 503) {
    ledgerOutcome = 'failed_unbilled';
  } else {
    // Fail closed on transport/timeout/unknown errors so uncertain spend is quarantined.
    ledgerOutcome = 'uncertain';
  }
  const inputTokens =
    typeof rawResp.inputTokens === 'number' && Number.isSafeInteger(rawResp.inputTokens) && rawResp.inputTokens >= 0
      ? rawResp.inputTokens
      : 0;
  const outputTokens =
    typeof rawResp.outputTokens === 'number' && Number.isSafeInteger(rawResp.outputTokens) && rawResp.outputTokens >= 0
      ? rawResp.outputTokens
      : 0;
  return {
    receiptId: ledgerOutcome === 'settled' && rawResp.receiptId ? rawResp.receiptId : null,
    inputTokens,
    outputTokens,
    httpStatus,
    retryAfterSec: rawResp.retryAfterSec ?? null,
    reportedMicroUsd: rawResp.reportedMicroUsd ?? null,
    servedModelRevision: rawResp.servedModelRevision ?? null,
    cachedInputTokens: rawResp.cachedInputTokens ?? null,
    reasoningOutputTokens: rawResp.reasoningOutputTokens ?? null,
    ledgerOutcome,
  };
}

/**
 * Executes an independent V2 / visual-fidelity / V3 critic check against a frozen
 * `AnswerRevision` and `ProblemSnapshot`, emitting immutable `CheckReceipt[]` bound to
 * exact block/answer/source/representation/assumption/crop digests.
 */
export async function runIndependentCriticVerification(
  input: RunCriticVerificationInput,
): Promise<RunCriticVerificationResult> {
  const role: 'V2' | 'visual_fidelity' | 'V3' = input.role ?? 'V2';
  const maxOutputTokens = input.maxOutputTokens ?? 5000;
  const reasoningMode = input.reasoningMode ?? 'bounded_max_tokens';
  const reasoningMaxTokens = reasoningMode === 'low_effort_retry' ? undefined : (input.reasoningMaxTokens ?? 1800);

  const independence = validateCriticIndependence({
    solver: input.solverProfile,
    critic: input.criticProfile,
    snapshot: input.snapshot,
    originalCrops: input.originalCrops,
    sharedOcrOnly: input.sharedOcrOnly,
    role,
  });

  if (!independence.ok) {
    return {
      status: 'rejected_independence',
      reasonCode: independence.reasonCode,
      retriedAfterStarvation: false,
      reasoningStarved: false,
      needsRepair: false,
      independence,
      parsedReport: null,
      receipts: [],
      telemetry: null,
    };
  }

  // Forward ONLY cryptographically verified, upright, authorized original crops (S3-F5, X-ad5fd610bd).
  const authorizedDigests = new Set(input.snapshot.authorizedOriginalCropDigests ?? []);
  const { valid: validatedAuthorizedCrops } = filterAuthorizedVisionCrops(
    input.originalCrops,
    authorizedDigests,
  );

  const expectedObligationIds = input.snapshot.requiredObligations.map((ob) => ob.id);
  const validBlockIds = new Set(input.answerRevision.blocks.map((b) => b.blockId));
  const framedSolverDraft = frameUntrustedSolverDraft(input.answerRevision);

  const baseReq: CriticAdapterRequest = {
    role,
    criticEndpoint: input.criticProfile,
    question: input.question,
    authorizedEvidenceText: input.authorizedEvidenceText,
    framedSolverDraft,
    requiredObligationIds: expectedObligationIds,
    v1ToolReceiptsSummary: input.v1ToolReceiptsSummary ?? 'none',
    images: validatedAuthorizedCrops.length > 0 ? validatedAuthorizedCrops : undefined,
    reasoningMode,
    maxOutputTokens: reasoningMode === 'low_effort_retry' ? Math.min(maxOutputTokens, 3500) : maxOutputTokens,
    reasoningMaxTokens,
  };

  let rawResp = await input.adapter.evaluate(baseReq);
  let retriedAfterStarvation = false;
  const initiallyStarved =
    rawResp.ok && rawResp.finishReason === 'length' && rawResp.rawText.trim().length === 0;

  // Phase 0B-2 proven recovery: 1-shot bounded retry with effort="low" ONLY when explicitly
  // opted in by caller (standalone unit mode; ledger-backed executeCheckedWorkflow handles
  // starvation retries by settling leaf 1 and reserving/claiming a distinct retry leaf!).
  if (input.allowStarvationRetry === true && initiallyStarved) {
    retriedAfterStarvation = true;
    rawResp = await input.adapter.evaluate({
      ...baseReq,
      reasoningMode: 'low_effort_retry',
      maxOutputTokens: Math.min(maxOutputTokens, 3500),
      reasoningMaxTokens: undefined,
    });
  }

  const reasoningStarved =
    rawResp.ok && rawResp.finishReason === 'length' && rawResp.rawText.trim().length === 0;
  const telemetry = extractCriticTelemetry(rawResp);

  // Enforce runtime served-host isolation as well (catch OpenRouter runtime routing collisions!).
  if (
    rawResp.servedProviderHost &&
    norm(rawResp.servedProviderHost) === norm(input.solverProfile.providerHost)
  ) {
    return {
      status: 'rejected_independence',
      reasonCode: 'shared_provider_host_forbidden',
      retriedAfterStarvation,
      reasoningStarved,
      needsRepair: false,
      independence: {
        ...independence,
        ok: false,
        reasonCode: 'shared_provider_host_forbidden',
      },
      parsedReport: null,
      receipts: [],
      telemetry,
    };
  }

  // Build fail-closed inconclusive receipts helper.
  const buildFailClosedReceipts = (receiptPrefix: string): CheckReceipt[] => {
    const firstBlock = input.answerRevision.blocks[0];
    if (!firstBlock) return [];
    const scope = defaultScopeForRole(role);
    return input.snapshot.requiredObligations.map((ob) => ({
      receiptId: `${receiptPrefix}:${ob.id}:inconclusive`,
      role: role as CheckerRole,
      checkerRevision: rawResp.servedModelRevision ?? input.criticProfile.modelRevision,
      checkerEndpointId: input.criticProfile.endpointId,
      checkerModelFamily: input.criticProfile.modelFamily,
      obligationId: ob.id,
      blockId: firstBlock.blockId,
      blockDigest: input.answerRevision.blockDigests[firstBlock.blockId] ?? '',
      answerRevisionId: input.answerRevision.revisionId,
      answerDigest: input.answerRevision.answerDigest,
      sourceVersion: input.snapshot.sourceVersion,
      representationDigest: input.snapshot.representationDigest,
      assumptionRevision: input.snapshot.assumptionRevision,
      originalCropDigest: null,
      scope,
      outcome: 'inconclusive',
    }));
  };

  if (!rawResp.ok || rawResp.finishReason !== 'stop') {
    const reasonCode = !rawResp.ok
      ? `critic_adapter_error:${rawResp.error ?? 'unknown'}`
      : `critic_incomplete_finish:${rawResp.finishReason}`;
    return {
      status: 'inconclusive_fail_closed',
      reasonCode,
      retriedAfterStarvation,
      reasoningStarved,
      needsRepair: false,
      independence,
      parsedReport: null,
      receipts: buildFailClosedReceipts(rawResp.receiptId || 'critic-fail'),
      telemetry,
    };
  }

  const parsedReport = parseCriticJsonReport(rawResp.rawText, expectedObligationIds, validBlockIds);
  if (!parsedReport.valid) {
    return {
      status: 'inconclusive_fail_closed',
      reasonCode: parsedReport.errorCode ?? 'invalid_critic_report',
      retriedAfterStarvation,
      reasoningStarved: false,
      needsRepair: false,
      independence,
      parsedReport,
      receipts: buildFailClosedReceipts(rawResp.receiptId || 'critic-parse-fail'),
      telemetry,
    };
  }

  // Emit immutable CheckReceipts bound to exact block, answer, source, representation, assumption, and authorized crop digests.
  const primaryCropDigest =
    validatedAuthorizedCrops.length > 0 ? validatedAuthorizedCrops[0].cropDigest : null;

  const obligationMap = new Map(input.snapshot.requiredObligations.map((ob) => [ob.id, ob]));
  const uncoveredSet = new Set(parsedReport.uncoveredBlockIds);
  const overallContradictedOrError =
    parsedReport.overallVerdict === 'contradicted' ||
    parsedReport.overallSeverity === 'severe' ||
    parsedReport.overallSeverity === 'minor';
  const overallInsufficient = parsedReport.overallVerdict === 'insufficient_evidence';
  const overallInconclusive = parsedReport.overallVerdict === 'inconclusive';

  const receipts: CheckReceipt[] = [];
  let needsRepair = overallContradictedOrError;

  for (const finding of parsedReport.findings) {
    const obSpec = obligationMap.get(finding.obligationId);
    let outcome = mapFindingToCheckOutcome(finding.status, finding.severity);
    // S3-F1: Overall report verdict/severity and uncoveredBlockIds MUST fail closed and never emit passing receipts.
    if (outcome === 'pass') {
      if (overallContradictedOrError) {
        outcome = 'fail';
      } else if (overallInsufficient) {
        outcome = 'insufficient';
      } else if (overallInconclusive || uncoveredSet.has(finding.blockId)) {
        outcome = 'inconclusive';
      }
    }
    if (outcome === 'fail') {
      needsRepair = true;
    }
    const blockDigest = input.answerRevision.blockDigests[finding.blockId] ?? '';
    const baseScope = defaultScopeForRole(role);
    const receiptId = `rcpt-${sha256Hex(
      `${rawResp.receiptId}:${role}:${finding.obligationId}:${finding.blockId}:${baseScope}`,
    ).slice(0, 16)}`;

    receipts.push({
      receiptId,
      role: role as CheckerRole,
      checkerRevision: rawResp.servedModelRevision ?? input.criticProfile.modelRevision,
      checkerEndpointId: input.criticProfile.endpointId,
      checkerModelFamily: input.criticProfile.modelFamily,
      obligationId: finding.obligationId,
      blockId: finding.blockId,
      blockDigest,
      answerRevisionId: input.answerRevision.revisionId,
      answerDigest: input.answerRevision.answerDigest,
      sourceVersion: input.snapshot.sourceVersion,
      representationDigest: input.snapshot.representationDigest,
      assumptionRevision: input.snapshot.assumptionRevision,
      originalCropDigest: obSpec?.requiresOriginalCrop ? primaryCropDigest : null,
      scope: baseScope,
      outcome,
    });

    // Phase 0B multimodal V2 critic (e.g., deepseek-v4.1-flash-1214) natively inspects upright
    // original page images, so when it checks an obligation requiring visual_crop_fidelity
    // with an authorized upright crop, also emit the bound visual_crop_fidelity receipt!
    if (
      role === 'V2' &&
      input.criticProfile.visionQualified &&
      obSpec &&
      (obSpec.requiresOriginalCrop || obSpec.requiredScopes.includes('visual_crop_fidelity')) &&
      primaryCropDigest &&
      !input.sharedOcrOnly
    ) {
      receipts.push({
        receiptId: `rcpt-vis-${sha256Hex(
          `${rawResp.receiptId}:visual_fidelity:${finding.obligationId}:${finding.blockId}:${primaryCropDigest}`,
        ).slice(0, 16)}`,
        role: 'visual_fidelity',
        checkerRevision: rawResp.servedModelRevision ?? input.criticProfile.modelRevision,
        checkerEndpointId: input.criticProfile.endpointId,
        checkerModelFamily: input.criticProfile.modelFamily,
        obligationId: finding.obligationId,
        blockId: finding.blockId,
        blockDigest,
        answerRevisionId: input.answerRevision.revisionId,
        answerDigest: input.answerRevision.answerDigest,
        sourceVersion: input.snapshot.sourceVersion,
        representationDigest: input.snapshot.representationDigest,
        assumptionRevision: input.snapshot.assumptionRevision,
        originalCropDigest: primaryCropDigest,
        scope: 'visual_crop_fidelity',
        outcome,
      });
    }
  }

  return {
    status: 'verified_receipts',
    reasonCode: needsRepair
      ? 'critic_flagged_errors'
      : overallInsufficient || overallInconclusive || uncoveredSet.size > 0
        ? 'critic_overall_incomplete'
        : 'critic_completed',
    retriedAfterStarvation,
    reasoningStarved: false,
    needsRepair,
    independence,
    parsedReport,
    receipts,
    telemetry,
  };
}
