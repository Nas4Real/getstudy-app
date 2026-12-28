import { createHash } from 'node:crypto';

/**
 * GetStudy AI V8.3 — Server-Owned Obligation Templates, Immutable Answer-Revision
 * Publication Gate & Independent Obligation-Extraction Evaluator (F07, F26, F27, F30, F33 / T2.3).
 *
 * Pure, zero-I/O deep module enforcing:
 *   1. Complete 9 identity/epoch fields + live-session = 10 C04 delivery fence checks.
 *   2. Immutable canonical SHA-256 binding across whole AnswerRevision and every visible block
 *      (zero unchecked prose added after verification).
 *   3. Strict checker independence: distinct endpoint ID AND distinct model family / failure domain
 *      for V2, visual_fidelity, and V3 receipts.
 *   4. Scope qualification: V1 arithmetic/citation checks NEVER grant V2 semantic/proof or
 *      visual crop fidelity badges; critical visual/handwriting obligations require an
 *      independently verified original-crop receipt bound to an authorized crop SHA-256.
 *   5. Separate rubric-backed obligation-extraction recall evaluation (`evaluateObligationRecall`)
 *      so checking an incomplete obligation list cannot manufacture a false pass.
 */

export interface MultimodalImageAttachment {
  readonly dataUrl: string;
  readonly cropDigest: string;
  readonly orientationNormalized: boolean;
  readonly pageNumber?: number;
}

export type CheckerRole = 'V0' | 'V1' | 'V2' | 'visual_fidelity' | 'V3';

export type CheckScope =
  | 'citation_quote'
  | 'arithmetic_v1'
  | 'domain_ic_v1'
  | 'semantic_coverage_v2'
  | 'visual_crop_fidelity'
  | 'independent_audit_v3';

export type CheckOutcome = 'pass' | 'fail' | 'insufficient' | 'inconclusive';

export type ObligationKind =
  | 'equation'
  | 'domain'
  | 'initial_condition'
  | 'completeness'
  | 'proof_step'
  | 'units'
  | 'visual_crop'
  | 'source_truth'
  | 'custom';

export interface ObligationSpec {
  readonly id: string;
  readonly kind: ObligationKind;
  readonly critical: boolean;
  readonly requiredScopes: readonly CheckScope[];
  readonly requiresOriginalCrop?: boolean;
}

export interface ProblemSnapshot {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly questionDigest: string;
  readonly sourceVersion: string;
  readonly representationDigest: string;
  readonly assumptionRevision: string;
  readonly memoryEpoch: string;
  readonly policyEpoch: string;
  readonly permissionEpoch: string;
  readonly leaseEpoch: string;
  readonly requiredEvidenceGroups: readonly string[];
  readonly requiredObligations: readonly ObligationSpec[];
  readonly authorizedOriginalCropDigests?: readonly string[];
}

export interface DeliveryFenceState {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly sourceVersion: string;
  readonly representationDigest: string;
  readonly assumptionRevision: string;
  readonly memoryEpoch: string;
  readonly policyEpoch: string;
  readonly permissionEpoch: string;
  readonly leaseEpoch: string;
  readonly sessionLive: boolean;
}

export interface VisibleAnswerBlock {
  readonly blockId: string;
  readonly type:
    | 'text_block'
    | 'formula_block'
    | 'steps_block'
    | 'callout_block'
    | 'table_block'
    | 'variation_table_block'
    | 'plot_block';
  readonly provenance: 'source' | 'general' | 'derived' | 'account_receipt';
  readonly content: string;
}

export interface AnswerRevision {
  readonly revisionId: string;
  readonly answerDigest: string;
  readonly solverEndpointId: string;
  readonly solverModelFamily: string;
  readonly blocks: readonly VisibleAnswerBlock[];
  readonly blockDigests: Readonly<Record<string, string>>;
  readonly postCheckUncheckedProseAdded?: boolean;
}

export interface CheckReceipt {
  readonly receiptId: string;
  readonly role: CheckerRole;
  readonly checkerRevision: string;
  readonly checkerEndpointId: string;
  readonly checkerModelFamily: string;
  readonly obligationId: string;
  readonly blockId: string;
  readonly blockDigest: string;
  readonly answerRevisionId: string;
  readonly answerDigest: string;
  readonly sourceVersion: string;
  readonly representationDigest: string;
  readonly assumptionRevision: string;
  readonly originalCropDigest?: string | null;
  readonly scope: CheckScope;
  readonly outcome: CheckOutcome;
}

export type BlockBadgeKind =
  | 'v2_independently_checked'
  | 'visual_crop_verified'
  | 'v1_arithmetic_only'
  | 'unchecked';

export interface ScopedBlockBadge {
  readonly blockId: string;
  readonly badge: BlockBadgeKind;
  readonly label: string;
  readonly verifiedScopes: readonly CheckScope[];
}

export type PublicationOutcome =
  | 'published_checked'
  | 'draft_scoped_only'
  | 'blocked';

export interface PublicationGateResult {
  readonly allowedForCheckedPublication: boolean;
  readonly outcome: PublicationOutcome;
  readonly reasons: readonly string[];
  readonly displaySummaryLabel: string;
  readonly blockBadges: readonly ScopedBlockBadge[];
  readonly coveredObligationIds: readonly string[];
  readonly missingObligationIds: readonly string[];
}

export interface ObligationRecallInput {
  readonly goldRubricObligations: readonly Pick<ObligationSpec, 'id' | 'critical'>[];
  readonly extractedObligations: readonly Pick<ObligationSpec, 'id' | 'critical'>[];
  readonly minTotalRecall?: number;
  readonly minCriticalRecall?: number;
}

export interface ObligationRecallResult {
  readonly qualified: boolean;
  readonly status: 'qualified' | 'obligation_extraction_unqualified';
  readonly totalRecall: number;
  readonly criticalRecall: number;
  readonly missingObligationIds: readonly string[];
  readonly missingCriticalIds: readonly string[];
  readonly extraObligationIds: readonly string[];
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const ROLE_ALLOWED_SCOPES: ReadonlyMap<CheckerRole, ReadonlySet<CheckScope>> = new Map<
  CheckerRole,
  ReadonlySet<CheckScope>
>([
  ['V0', new Set<CheckScope>(['citation_quote'])],
  ['V1', new Set<CheckScope>(['citation_quote', 'arithmetic_v1', 'domain_ic_v1'])],
  ['V2', new Set<CheckScope>(['semantic_coverage_v2'])],
  ['visual_fidelity', new Set<CheckScope>(['visual_crop_fidelity'])],
  ['V3', new Set<CheckScope>(['semantic_coverage_v2', 'independent_audit_v3'])],
]);

const INDEPENDENT_ROLES = new Set<CheckerRole>(['V2', 'visual_fidelity', 'V3']);
const DRAFT_ONLY_ALLOWED_REASON_PREFIXES = [
  'missing_required_scope:',
  'missing_original_crop_receipt:',
  'unchecked_answer_block:',
];
const DRAFT_ONLY_ALLOWED_EXACT_REASONS = new Set<string>([
  'missing_independent_checker_receipt',
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computeBlockDigest(block: VisibleAnswerBlock): string {
  return sha256Hex(
    JSON.stringify({
      blockId: block.blockId,
      type: block.type,
      provenance: block.provenance,
      content: block.content,
    }),
  );
}

export function computeAnswerDigest(blocks: readonly VisibleAnswerBlock[]): string {
  const canonical = blocks.map((b) => ({
    blockId: b.blockId,
    digest: computeBlockDigest(b),
  }));
  return sha256Hex(JSON.stringify(canonical));
}

export function createAnswerRevision(input: {
  readonly revisionId: string;
  readonly solverEndpointId: string;
  readonly solverModelFamily: string;
  readonly blocks: readonly VisibleAnswerBlock[];
  readonly postCheckUncheckedProseAdded?: boolean;
}): AnswerRevision {
  const blockDigests: Record<string, string> = {};
  for (const b of input.blocks) {
    blockDigests[b.blockId] = computeBlockDigest(b);
  }
  return {
    revisionId: input.revisionId,
    answerDigest: computeAnswerDigest(input.blocks),
    solverEndpointId: input.solverEndpointId,
    solverModelFamily: input.solverModelFamily,
    blocks: [...input.blocks],
    blockDigests,
    postCheckUncheckedProseAdded: input.postCheckUncheckedProseAdded === true,
  };
}

function normalizeFamily(family: string): string {
  return family.trim().toLowerCase();
}

function buildBlockBadge(blockId: string, scopes: ReadonlySet<CheckScope>): ScopedBlockBadge {
  const ordered = [...scopes].sort();
  const hasIndependentSemantic =
    scopes.has('semantic_coverage_v2') || scopes.has('independent_audit_v3');
  const hasVisualCrop = scopes.has('visual_crop_fidelity');

  if (hasIndependentSemantic && hasVisualCrop) {
    return {
      blockId,
      badge: 'visual_crop_verified',
      label: 'Independently checked (V2/V3 coverage + original visual crop)',
      verifiedScopes: ordered,
    };
  }
  if (hasVisualCrop) {
    return {
      blockId,
      badge: 'visual_crop_verified',
      label: 'Independently checked (original visual crop fidelity)',
      verifiedScopes: ordered,
    };
  }
  if (hasIndependentSemantic) {
    return {
      blockId,
      badge: 'v2_independently_checked',
      label: 'Independently checked (V2 semantic coverage)',
      verifiedScopes: ordered,
    };
  }
  if (scopes.has('arithmetic_v1') || scopes.has('domain_ic_v1')) {
    return {
      blockId,
      badge: 'v1_arithmetic_only',
      label: 'V1 arithmetic/domain check only (not proof-verified)',
      verifiedScopes: ordered,
    };
  }
  return {
    blockId,
    badge: 'unchecked',
    label: 'Unchecked draft block',
    verifiedScopes: ordered,
  };
}

function isDraftScopedEligibleReason(reason: string): boolean {
  if (DRAFT_ONLY_ALLOWED_EXACT_REASONS.has(reason)) return true;
  return DRAFT_ONLY_ALLOWED_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix));
}

/**
 * Normative server-owned publication gate.
 * Returns `allowedForCheckedPublication: true` ONLY when delivery fence, immutable
 * answer/block digests, independent V2/visual/V3 receipts, original crop digests,
 * and complete critical obligation coverage ALL pass with zero gaps.
 */
export function validateDeliveryFenceMatchesSnapshot(
  snapshot: ProblemSnapshot,
  deliveryFence: DeliveryFenceState,
  actorUserId?: string,
): { readonly ok: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (actorUserId !== undefined && actorUserId !== snapshot.ownerId) {
    reasons.push('publication_fence_actor_owner_mismatch');
  }
  if (!deliveryFence || deliveryFence.sessionLive !== true) {
    reasons.push('publication_fence_session_revoked');
  }
  if (typeof snapshot.questionDigest !== 'string' || !SHA256_HEX_RE.test(snapshot.questionDigest)) {
    reasons.push('invalid_question_digest');
  }
  const fenceFields = [
    'ownerId',
    'sessionId',
    'sourceVersion',
    'representationDigest',
    'assumptionRevision',
    'memoryEpoch',
    'policyEpoch',
    'permissionEpoch',
    'leaseEpoch',
  ] as const;
  for (const field of fenceFields) {
    if (!deliveryFence || snapshot[field] !== deliveryFence[field] || !snapshot[field]) {
      reasons.push(`publication_fence_stale:${field}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function evaluatePublicationGate(input: {
  readonly snapshot: ProblemSnapshot;
  readonly deliveryFence: DeliveryFenceState;
  readonly answerRevision: AnswerRevision;
  readonly receipts: readonly CheckReceipt[];
}): PublicationGateResult {
  const { snapshot, deliveryFence, answerRevision, receipts } = input;
  const reasons: string[] = [];

  // 1. Complete 9 identity/epoch fields + live-session = 10 C04 delivery fence checks
  const fenceResult = validateDeliveryFenceMatchesSnapshot(snapshot, deliveryFence);
  reasons.push(...fenceResult.reasons);

  // 2. Non-empty required obligations (V10)
  if (!Array.isArray(snapshot.requiredObligations) || snapshot.requiredObligations.length === 0) {
    reasons.push('empty_required_obligations');
  }

  // 3. Immutable visible AnswerRevision & block digest verification
  if (!Array.isArray(answerRevision.blocks) || answerRevision.blocks.length === 0) {
    reasons.push('empty_answer_blocks');
  }
  if (answerRevision.postCheckUncheckedProseAdded) {
    reasons.push('unchecked_post_check_prose');
  }

  const blockIds = new Set<string>();
  const computedBlockDigests = new Map<string, string>();
  for (const b of answerRevision.blocks) {
    if (!b.blockId || blockIds.has(b.blockId)) {
      reasons.push(`duplicate_or_empty_block_id:${b.blockId || 'empty'}`);
      continue;
    }
    blockIds.add(b.blockId);
    const actualDigest = computeBlockDigest(b);
    computedBlockDigests.set(b.blockId, actualDigest);
    if (answerRevision.blockDigests[b.blockId] !== actualDigest) {
      reasons.push(`block_digest_mismatch:${b.blockId}`);
    }
  }
  const expectedAnswerDigest = computeAnswerDigest(answerRevision.blocks);
  if (answerRevision.answerDigest !== expectedAnswerDigest) {
    reasons.push('answer_revision_mutated');
  }

  // 4. Index server-owned obligations & authorized original crop digests
  const obligationsById = new Map<string, ObligationSpec>();
  for (const ob of snapshot.requiredObligations) {
    if (!ob.id || obligationsById.has(ob.id)) {
      reasons.push(`duplicate_or_empty_obligation_id:${ob.id || 'empty'}`);
      continue;
    }
    if (!Array.isArray(ob.requiredScopes) || ob.requiredScopes.length === 0) {
      reasons.push(`empty_required_scopes:${ob.id}`);
    }
    obligationsById.set(ob.id, ob);
  }
  const authorizedCrops = new Set<string>(
    (snapshot.authorizedOriginalCropDigests ?? []).filter((d) => SHA256_HEX_RE.test(d)),
  );

  // 5. Validate every receipt strictly against role, independence, digests, and scope
  const seenReceiptIds = new Set<string>();
  const passingScopesByObligation = new Map<string, Set<CheckScope>>();
  const passingScopesByBlock = new Map<string, Set<CheckScope>>();
  const independentPassingBlocks = new Set<string>();
  const passingV1ScopesByBlock = new Map<string, Set<CheckScope>>();
  const cropVerifiedObligations = new Set<string>();
  const solverFamily = normalizeFamily(answerRevision.solverModelFamily || '');
  let hasAnyV1Pass = false;
  let hasAnyIndependentPass = false;

  for (const r of receipts) {
    if (!r.receiptId || seenReceiptIds.has(r.receiptId)) {
      reasons.push(`duplicate_or_empty_receipt_id:${r.receiptId || 'empty'}`);
      continue;
    }
    seenReceiptIds.add(r.receiptId);

    if (typeof r.checkerRevision !== 'string' || r.checkerRevision.trim().length === 0) {
      reasons.push(`missing_checker_revision:${r.receiptId}`);
      continue;
    }

    // Role must be legally qualified for the claimed scope (safe Map lookup prevents prototype crashes)
    const allowedScopes = ROLE_ALLOWED_SCOPES.get(r.role);
    if (!allowedScopes || !allowedScopes.has(r.scope)) {
      reasons.push(`unqualified_checker_scope:${String(r.role)}:${String(r.scope)}`);
      continue;
    }

    // Strict independence for V2, visual_fidelity, and V3 (no self-review AND distinct model family)
    if (INDEPENDENT_ROLES.has(r.role)) {
      if (!r.checkerEndpointId || r.checkerEndpointId === answerRevision.solverEndpointId) {
        reasons.push(`checker_self_approval_forbidden:${r.receiptId}`);
        continue;
      }
      const checkerFamily = normalizeFamily(r.checkerModelFamily || '');
      if (!checkerFamily || !solverFamily || checkerFamily === solverFamily) {
        reasons.push(`checker_not_independent_family:${r.receiptId}`);
        continue;
      }
    }

    // Immutable bindings: revision, answerDigest, sourceVersion, representationDigest, assumptionRevision, block
    if (
      r.answerRevisionId !== answerRevision.revisionId ||
      r.answerDigest !== expectedAnswerDigest
    ) {
      reasons.push(`stale_receipt_answer_binding:${r.receiptId}`);
      continue;
    }
    if (r.sourceVersion !== snapshot.sourceVersion) {
      reasons.push(`stale_receipt_source_version:${r.receiptId}`);
      continue;
    }
    if (r.representationDigest !== snapshot.representationDigest) {
      reasons.push(`stale_receipt_representation_digest:${r.receiptId}`);
      continue;
    }
    if (r.assumptionRevision !== snapshot.assumptionRevision) {
      reasons.push(`stale_receipt_assumption_revision:${r.receiptId}`);
      continue;
    }
    const actualBlockDigest = computedBlockDigests.get(r.blockId);
    if (!actualBlockDigest || r.blockDigest !== actualBlockDigest) {
      reasons.push(`stale_receipt_block_binding:${r.receiptId}`);
      continue;
    }

    const ob = obligationsById.get(r.obligationId);
    if (!ob) {
      reasons.push(`unknown_obligation_receipt:${r.obligationId}`);
      continue;
    }

    // Original crop requirement for visual_fidelity scope
    if (r.scope === 'visual_crop_fidelity') {
      const cropDigest = typeof r.originalCropDigest === 'string' ? r.originalCropDigest.trim() : '';
      if (!SHA256_HEX_RE.test(cropDigest) || !authorizedCrops.has(cropDigest)) {
        reasons.push(`missing_or_unauthorized_original_crop_digest:${r.receiptId}`);
        continue;
      }
    }

    if (r.outcome !== 'pass') {
      reasons.push(`receipt_not_passed:${r.obligationId}:${r.scope}:${r.outcome}`);
      continue;
    }

    if (r.role === 'V1' && (r.scope === 'arithmetic_v1' || r.scope === 'domain_ic_v1')) {
      hasAnyV1Pass = true;
      if (!passingV1ScopesByBlock.has(r.blockId)) {
        passingV1ScopesByBlock.set(r.blockId, new Set<CheckScope>());
      }
      passingV1ScopesByBlock.get(r.blockId)!.add(r.scope);
    }
    if (INDEPENDENT_ROLES.has(r.role)) {
      hasAnyIndependentPass = true;
      independentPassingBlocks.add(r.blockId);
    }

    if (!passingScopesByObligation.has(r.obligationId)) {
      passingScopesByObligation.set(r.obligationId, new Set<CheckScope>());
    }
    passingScopesByObligation.get(r.obligationId)!.add(r.scope);

    if (!passingScopesByBlock.has(r.blockId)) {
      passingScopesByBlock.set(r.blockId, new Set<CheckScope>());
    }
    passingScopesByBlock.get(r.blockId)!.add(r.scope);

    if (r.scope === 'visual_crop_fidelity') {
      cropVerifiedObligations.add(r.obligationId);
    }
  }

  // 6. Verify every required obligation has every required scope passing (and original crop if required)
  const coveredObligationIds: string[] = [];
  const missingObligationIds: string[] = [];
  for (const ob of obligationsById.values()) {
    const passedScopes = passingScopesByObligation.get(ob.id) ?? new Set<CheckScope>();
    const missingScopes = ob.requiredScopes.filter((s) => !passedScopes.has(s));
    const missingCrop = ob.requiresOriginalCrop === true && !cropVerifiedObligations.has(ob.id);

    if (missingScopes.length === 0 && !missingCrop) {
      coveredObligationIds.push(ob.id);
    } else {
      missingObligationIds.push(ob.id);
      for (const ms of missingScopes) {
        reasons.push(`missing_required_scope:${ob.id}:${ms}`);
      }
      if (missingCrop) {
        reasons.push(`missing_original_crop_receipt:${ob.id}`);
      }
    }
  }

  // 7. Require at least one passing independent checker receipt (V2 / visual_fidelity / V3)
  // so V1/V0-only checks NEVER grant checked publication or "Independently checked" status.
  if (!hasAnyIndependentPass) {
    reasons.push('missing_independent_checker_receipt');
  }

  // 8. Every visible answer block must be covered by a genuine independent checker receipt (V2/visual/V3),
  //    never allowing V0/V1 deterministic checks alone to grant published_checked on an unchecked block (X-f0216b1921).
  for (const b of answerRevision.blocks) {
    const scopes = passingScopesByBlock.get(b.blockId);
    if (!scopes || scopes.size === 0 || !independentPassingBlocks.has(b.blockId)) {
      reasons.push(`unchecked_answer_block:${b.blockId}`);
    }
  }

  const allowedForCheckedPublication = reasons.length === 0;
  let outcome: PublicationOutcome;
  let displaySummaryLabel: string;
  let blockBadges: ScopedBlockBadge[];

  if (allowedForCheckedPublication) {
    outcome = 'published_checked';
    blockBadges = answerRevision.blocks.map((b) =>
      buildBlockBadge(b.blockId, passingScopesByBlock.get(b.blockId) ?? new Set<CheckScope>()),
    );
    const hasVisual = blockBadges.some((b) => b.badge === 'visual_crop_verified');
    const hasSemantic = blockBadges.some(
      (b) =>
        b.verifiedScopes.includes('semantic_coverage_v2') ||
        b.verifiedScopes.includes('independent_audit_v3'),
    );
    if (hasVisual && hasSemantic) {
      displaySummaryLabel = 'Independently checked (V2 coverage + original visual crop)';
    } else if (hasVisual) {
      displaySummaryLabel = 'Independently checked (original visual crop fidelity)';
    } else {
      displaySummaryLabel = 'Independently checked (V2 semantic coverage)';
    }
  } else if (
    hasAnyV1Pass &&
    reasons.every((r) => isDraftScopedEligibleReason(r))
  ) {
    outcome = 'draft_scoped_only';
    displaySummaryLabel = 'Course-cited draft · V1 arithmetic checks only (not proof-verified)';
    // Never leak independent V2/visual badges when overall checked publication was denied.
    blockBadges = answerRevision.blocks.map((b) =>
      buildBlockBadge(b.blockId, passingV1ScopesByBlock.get(b.blockId) ?? new Set<CheckScope>()),
    );
  } else {
    outcome = 'blocked';
    displaySummaryLabel = 'Blocked — independent verification incomplete or stale';
    // Never emit verified badges on blocked/stale/tampered responses.
    blockBadges = answerRevision.blocks.map((b) => ({
      blockId: b.blockId,
      badge: 'unchecked',
      label: 'Blocked — verification invalid or stale',
      verifiedScopes: [],
    }));
  }

  return {
    allowedForCheckedPublication,
    outcome,
    reasons,
    displaySummaryLabel,
    blockBadges,
    coveredObligationIds,
    missingObligationIds,
  };
}

/**
 * Separately evaluates automatic/template obligation extraction recall against an
 * independently authored STEM rubric (Reviewer A). Checking 100% of an incomplete
 * extracted obligation list is insufficient and MUST fail qualification.
 */
export function evaluateObligationRecall(
  input: ObligationRecallInput,
): ObligationRecallResult {
  const minTotalRecall = input.minTotalRecall ?? 0.95;
  const minCriticalRecall = input.minCriticalRecall ?? 1.0;

  const goldById = new Map<string, boolean>();
  for (const g of input.goldRubricObligations) {
    if (g.id) goldById.set(g.id, Boolean(g.critical));
  }
  const extractedIds = new Set<string>(
    input.extractedObligations.map((e) => e.id).filter(Boolean),
  );

  if (goldById.size === 0) {
    return {
      qualified: false,
      status: 'obligation_extraction_unqualified',
      totalRecall: 0,
      criticalRecall: 0,
      missingObligationIds: [],
      missingCriticalIds: [],
      extraObligationIds: [...extractedIds],
    };
  }

  const missingObligationIds: string[] = [];
  const missingCriticalIds: string[] = [];
  let totalMatched = 0;
  let criticalTotal = 0;
  let criticalMatched = 0;

  for (const [id, isCritical] of goldById.entries()) {
    if (isCritical) criticalTotal += 1;
    if (extractedIds.has(id)) {
      totalMatched += 1;
      if (isCritical) criticalMatched += 1;
    } else {
      missingObligationIds.push(id);
      if (isCritical) missingCriticalIds.push(id);
    }
  }

  const extraObligationIds = [...extractedIds].filter((id) => !goldById.has(id));
  const totalRecall = totalMatched / goldById.size;
  const criticalRecall = criticalTotal === 0 ? 1 : criticalMatched / criticalTotal;
  const qualified = totalRecall >= minTotalRecall && criticalRecall >= minCriticalRecall;

  return {
    qualified,
    status: qualified ? 'qualified' : 'obligation_extraction_unqualified',
    totalRecall,
    criticalRecall,
    missingObligationIds,
    missingCriticalIds,
    extraObligationIds,
  };
}
