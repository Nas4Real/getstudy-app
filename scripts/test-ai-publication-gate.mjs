import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAnswerRevision,
  evaluateObligationRecall,
  evaluatePublicationGate,
} from '../src/lib/ai/publication-gate.ts';

const CROP_HASH = 'c'.repeat(64);
const REP_HASH = 'r'.repeat(64);
const Q_HASH = 'a'.repeat(64);

function makeValidFixture() {
  const snapshot = {
    ownerId: 'u1',
    sessionId: 'sess-1',
    questionDigest: Q_HASH,
    sourceVersion: 'v1',
    representationDigest: REP_HASH,
    assumptionRevision: 'asm-v1',
    memoryEpoch: 'mem-v1',
    policyEpoch: 'pol-v1',
    permissionEpoch: 'perm-v1',
    leaseEpoch: 'lease-v1',
    requiredEvidenceGroups: ['grp-ode', 'grp-ic'],
    authorizedOriginalCropDigests: [CROP_HASH],
    requiredObligations: [
      { id: 'ob-eq', kind: 'equation', critical: true, requiredScopes: ['arithmetic_v1', 'semantic_coverage_v2'] },
      { id: 'ob-ic', kind: 'initial_condition', critical: true, requiredScopes: ['domain_ic_v1', 'semantic_coverage_v2'] },
      { id: 'ob-crop', kind: 'visual_crop', critical: true, requiredScopes: ['visual_crop_fidelity'], requiresOriginalCrop: true },
    ],
  };
  const deliveryFence = {
    ownerId: 'u1',
    sessionId: 'sess-1',
    sourceVersion: 'v1',
    representationDigest: REP_HASH,
    assumptionRevision: 'asm-v1',
    memoryEpoch: 'mem-v1',
    policyEpoch: 'pol-v1',
    permissionEpoch: 'perm-v1',
    leaseEpoch: 'lease-v1',
    sessionLive: true,
  };
  const answerRevision = createAnswerRevision({
    revisionId: 'rev-1',
    solverEndpointId: 'ep-solver-qwen',
    solverModelFamily: 'qwen',
    blocks: [
      { blockId: 'b1', type: 'formula_block', provenance: 'derived', content: 'y(t) = 2 e^{-t}' },
      { blockId: 'b2', type: 'steps_block', provenance: 'derived', content: 'y(0) = 2 e^0 = 2 matches initial condition.' },
    ],
  });
  const baseReceipt = (overrides) => ({
    receiptId: 'rcpt-default',
    role: 'V2',
    checkerRevision: 'deepseek-v4.1-flash-1214',
    checkerEndpointId: 'ep-critic-deepseek',
    checkerModelFamily: 'deepseek',
    obligationId: 'ob-eq',
    blockId: 'b1',
    blockDigest: answerRevision.blockDigests.b1,
    answerRevisionId: answerRevision.revisionId,
    answerDigest: answerRevision.answerDigest,
    sourceVersion: snapshot.sourceVersion,
    representationDigest: snapshot.representationDigest,
    assumptionRevision: snapshot.assumptionRevision,
    scope: 'semantic_coverage_v2',
    outcome: 'pass',
    ...overrides,
  });

  const receipts = [
    baseReceipt({ receiptId: 'r1', role: 'V1', checkerEndpointId: 'local-v1', checkerModelFamily: 'deterministic-v1', obligationId: 'ob-eq', blockId: 'b1', scope: 'arithmetic_v1' }),
    baseReceipt({ receiptId: 'r2', role: 'V2', obligationId: 'ob-eq', blockId: 'b1', scope: 'semantic_coverage_v2' }),
    baseReceipt({ receiptId: 'r3', role: 'V1', checkerEndpointId: 'local-v1', checkerModelFamily: 'deterministic-v1', obligationId: 'ob-ic', blockId: 'b2', blockDigest: answerRevision.blockDigests.b2, scope: 'domain_ic_v1' }),
    baseReceipt({ receiptId: 'r4', role: 'V2', obligationId: 'ob-ic', blockId: 'b2', blockDigest: answerRevision.blockDigests.b2, scope: 'semantic_coverage_v2' }),
    baseReceipt({ receiptId: 'r5', role: 'visual_fidelity', checkerEndpointId: 'ep-vis-gemini', checkerModelFamily: 'gemini', obligationId: 'ob-crop', blockId: 'b1', scope: 'visual_crop_fidelity', originalCropDigest: CROP_HASH }),
  ];

  return { snapshot, deliveryFence, answerRevision, receipts, baseReceipt };
}

test('evaluatePublicationGate passes a complete, independent, bound multi-scope fixture with scoped badges (never blanket Verified)', () => {
  const { snapshot, deliveryFence, answerRevision, receipts } = makeValidFixture();
  const res = evaluatePublicationGate({ snapshot, deliveryFence, answerRevision, receipts });
  assert.equal(res.allowedForCheckedPublication, true);
  assert.equal(res.outcome, 'published_checked');
  assert.deepEqual(res.reasons, []);
  assert.deepEqual(res.missingObligationIds, []);
  assert.equal(res.blockBadges.length, 2);
  assert.equal(res.blockBadges[0].badge, 'visual_crop_verified');
  assert.equal(res.blockBadges[1].badge, 'v2_independently_checked');
  assert.ok(!/^verified$/i.test(res.displaySummaryLabel));
});

test('evaluatePublicationGate rejects all 18+ mutated invalid states (C04 fence + C05 receipts + V8.3 T2.3 traps)', () => {
  // 1. All 9 fence fields mutated + session revoked (10 C04 cases)
  for (const field of ['ownerId', 'sessionId', 'sourceVersion', 'representationDigest', 'assumptionRevision', 'memoryEpoch', 'policyEpoch', 'permissionEpoch', 'leaseEpoch']) {
    const f = makeValidFixture();
    f.deliveryFence[field] = 'mutated-v2';
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false, `mutated fence ${field} must fail`);
    assert.equal(res.outcome, 'blocked');
    assert.ok(res.reasons.includes(`publication_fence_stale:${field}`));
  }
  {
    const f = makeValidFixture();
    f.deliveryFence.sessionLive = false;
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('publication_fence_session_revoked'));
  }

  // 2. Empty receipts (V10-like / no checks)
  {
    const f = makeValidFixture();
    f.receipts = [];
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
  }

  // 3. Empty required obligations (V10)
  {
    const f = makeValidFixture();
    f.snapshot.requiredObligations = [];
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('empty_required_obligations'));
  }

  // 4. Omitted domain / IC obligation receipt (V02)
  {
    const f = makeValidFixture();
    f.receipts = f.receipts.filter((r) => r.obligationId !== 'ob-ic');
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.missingObligationIds.includes('ob-ic'));
    // Still shows V1 scoped draft label, NOT blanket Verified
    assert.equal(res.outcome, 'draft_scoped_only');
    assert.match(res.displaySummaryLabel, /V1 arithmetic checks only/i);
  }

  // 5. Extra unchecked visible block added after checking
  {
    const f = makeValidFixture();
    const extraBlock = { blockId: 'b3', type: 'text_block', provenance: 'general', content: 'Unchecked extra claim.' };
    const nextRev = createAnswerRevision({
      revisionId: 'rev-1',
      solverEndpointId: 'ep-solver-qwen',
      solverModelFamily: 'qwen',
      blocks: [...f.answerRevision.blocks, extraBlock],
    });
    // Even if receipts were re-bound to nextRev.answerDigest, b3 has zero receipts!
    f.answerRevision = nextRev;
    f.receipts = f.receipts.map((r) => ({ ...r, answerDigest: nextRev.answerDigest }));
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('unchecked_answer_block:b3'));
  }

  // 6. Unchecked post-check prose flag
  {
    const f = makeValidFixture();
    f.answerRevision = { ...f.answerRevision, postCheckUncheckedProseAdded: true };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('unchecked_post_check_prose'));
  }

  // 7. Edited answer text after receipts issued (answerDigest / blockDigest mismatch)
  {
    const f = makeValidFixture();
    f.answerRevision.blocks[0] = { ...f.answerRevision.blocks[0], content: 'y(t) = 2 e^{+t} (tampered)' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('answer_revision_mutated'));
    assert.ok(res.reasons.includes('block_digest_mismatch:b1'));
  }

  // 8. Stale sourceVersion, representationDigest, assumptionRevision on receipt
  for (const [key, expectedReasonPrefix] of [
    ['sourceVersion', 'stale_receipt_source_version'],
    ['representationDigest', 'stale_receipt_representation_digest'],
    ['assumptionRevision', 'stale_receipt_assumption_revision'],
  ]) {
    const f = makeValidFixture();
    f.receipts[1] = { ...f.receipts[1], [key]: 'stale-value' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.some((r) => r.startsWith(expectedReasonPrefix)));
  }

  // 9. Solver self-approval (same endpoint ID) AND same model-family failure domain (T3.3 / T2.3)
  {
    const f = makeValidFixture();
    f.receipts[1] = { ...f.receipts[1], checkerEndpointId: 'ep-solver-qwen' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.some((r) => r.startsWith('checker_self_approval_forbidden')));
  }
  {
    const f = makeValidFixture();
    // Different endpoint ID, SAME model family ('qwen') -> MUST still be rejected!
    f.receipts[1] = { ...f.receipts[1], checkerEndpointId: 'ep-other-qwen-region', checkerModelFamily: 'Qwen' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.some((r) => r.startsWith('checker_not_independent_family')));
  }

  // 10. Text-only V1 or V2 checker trying to claim visual_crop_fidelity -> rejected!
  {
    const f = makeValidFixture();
    f.receipts[4] = { ...f.receipts[4], role: 'V2', scope: 'visual_crop_fidelity' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('unqualified_checker_scope:V2:visual_crop_fidelity'));
    assert.ok(res.reasons.includes('missing_original_crop_receipt:ob-crop'));
  }

  // 11. visual_fidelity receipt missing or using unauthorized crop digest -> rejected!
  {
    const f = makeValidFixture();
    f.receipts[4] = { ...f.receipts[4], originalCropDigest: '0'.repeat(64) };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.some((r) => r.startsWith('missing_or_unauthorized_original_crop_digest')));
  }

  // 12. V1 checker claiming semantic_coverage_v2 -> rejected!
  {
    const f = makeValidFixture();
    f.receipts[1] = { ...f.receipts[1], role: 'V1', scope: 'semantic_coverage_v2' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes('unqualified_checker_scope:V1:semantic_coverage_v2'));
  }

  // 13. Inconclusive / insufficient / failed critic outcome -> rejected (V03 / V06 / V07)
  for (const badOutcome of ['fail', 'insufficient', 'inconclusive']) {
    const f = makeValidFixture();
    f.receipts[1] = { ...f.receipts[1], outcome: badOutcome };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.ok(res.reasons.includes(`receipt_not_passed:ob-eq:semantic_coverage_v2:${badOutcome}`));
  }

  // 14. Duplicate / forged receipt ID -> rejected AND outcome MUST be 'blocked' with all badges downgraded to 'unchecked'!
  {
    const f = makeValidFixture();
    f.receipts.push({ ...f.receipts[1] });
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.equal(res.outcome, 'blocked');
    assert.ok(res.blockBadges.every((b) => b.badge === 'unchecked'));
    assert.ok(res.reasons.includes('duplicate_or_empty_receipt_id:r2'));
  }

  // 15. F1: V1/V0-only obligations or empty requiredScopes NEVER pass as published_checked
  {
    const f = makeValidFixture();
    f.snapshot.requiredObligations = [
      { id: 'ob-eq', kind: 'equation', critical: true, requiredScopes: ['arithmetic_v1'] },
    ];
    f.receipts = [
      f.baseReceipt({ receiptId: 'r-v1-a', role: 'V1', checkerEndpointId: 'local-v1', checkerModelFamily: 'det', obligationId: 'ob-eq', blockId: 'b1', scope: 'arithmetic_v1' }),
      f.baseReceipt({ receiptId: 'r-v1-b', role: 'V1', checkerEndpointId: 'local-v1', checkerModelFamily: 'det', obligationId: 'ob-eq', blockId: 'b2', blockDigest: f.answerRevision.blockDigests.b2, scope: 'arithmetic_v1' }),
    ];
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.equal(res.outcome, 'draft_scoped_only');
    assert.ok(res.reasons.includes('missing_independent_checker_receipt'));
    assert.ok(res.blockBadges.every((b) => b.badge === 'v1_arithmetic_only'));
  }
  {
    const f = makeValidFixture();
    f.snapshot.requiredObligations = [
      { id: 'ob-empty-scopes', kind: 'equation', critical: true, requiredScopes: [] },
    ];
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.equal(res.outcome, 'blocked');
    assert.ok(res.reasons.includes('empty_required_scopes:ob-empty-scopes'));
  }

  // 16. F1: visual-crop-only block gets 'visual_crop_verified' (never 'unchecked'), and prototype role key fails closed safely
  {
    const f = makeValidFixture();
    f.snapshot.requiredObligations = [
      { id: 'ob-eq', kind: 'equation', critical: true, requiredScopes: ['semantic_coverage_v2'] },
      { id: 'ob-crop', kind: 'visual_crop', critical: true, requiredScopes: ['visual_crop_fidelity'], requiresOriginalCrop: true },
    ];
    f.receipts = [
      f.baseReceipt({ receiptId: 'r-sem', role: 'V2', obligationId: 'ob-eq', blockId: 'b1', scope: 'semantic_coverage_v2' }),
      f.baseReceipt({ receiptId: 'r-vis-only', role: 'visual_fidelity', checkerEndpointId: 'ep-vis', checkerModelFamily: 'gemini', obligationId: 'ob-crop', blockId: 'b2', blockDigest: f.answerRevision.blockDigests.b2, scope: 'visual_crop_fidelity', originalCropDigest: CROP_HASH }),
    ];
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, true);
    assert.equal(res.blockBadges[1].badge, 'visual_crop_verified');
    assert.match(res.displaySummaryLabel, /original visual crop/i);
  }
  {
    const f = makeValidFixture();
    f.receipts[0] = { ...f.receipts[0], role: 'constructor' };
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.equal(res.outcome, 'blocked');
    assert.ok(res.reasons.some((r) => r.startsWith('unqualified_checker_scope:constructor')));
  }

  // 17. F2: post-check prose, explicit critic fail, self-approval, stale receipt, and revoked fence ALL yield outcome='blocked' & zero verified badges
  for (const mutate of [
    (f) => { f.answerRevision = { ...f.answerRevision, postCheckUncheckedProseAdded: true }; },
    (f) => { f.receipts[1] = { ...f.receipts[1], outcome: 'fail' }; },
    (f) => { f.receipts[1] = { ...f.receipts[1], checkerEndpointId: 'ep-solver-qwen' }; },
    (f) => { f.receipts[1] = { ...f.receipts[1], sourceVersion: 'stale-v0' }; },
    (f) => { f.deliveryFence.sessionLive = false; },
    (f) => { f.snapshot.questionDigest = 'not-a-sha'; },
    (f) => { f.receipts[1] = { ...f.receipts[1], checkerRevision: '  ' }; },
  ]) {
    const f = makeValidFixture();
    mutate(f);
    const res = evaluatePublicationGate(f);
    assert.equal(res.allowedForCheckedPublication, false);
    assert.equal(res.outcome, 'blocked');
    assert.ok(res.blockBadges.every((b) => b.badge === 'unchecked' && b.verifiedScopes.length === 0));
  }
});

test('evaluateObligationRecall catches incomplete automatic obligation extraction even when checker passes 100% of extracted list', () => {
  const goldRubricObligations = [
    { id: 'ob-eq', critical: true },
    { id: 'ob-domain', critical: true },
    { id: 'ob-ic', critical: true },
    { id: 'ob-units', critical: false },
  ];

  // Trap: extractor omitted critical 'ob-domain' -> checking the incomplete list passes 100%,
  // but rubric evaluation MUST fail with obligation_extraction_unqualified!
  const incomplete = evaluateObligationRecall({
    goldRubricObligations,
    extractedObligations: [
      { id: 'ob-eq', critical: true },
      { id: 'ob-ic', critical: true },
      { id: 'ob-units', critical: false },
    ],
  });
  assert.equal(incomplete.qualified, false);
  assert.equal(incomplete.status, 'obligation_extraction_unqualified');
  assert.deepEqual(incomplete.missingCriticalIds, ['ob-domain']);
  assert.equal(incomplete.totalRecall, 0.75);
  assert.ok(incomplete.criticalRecall < 1);

  // Full recall passes qualification
  const complete = evaluateObligationRecall({
    goldRubricObligations,
    extractedObligations: [...goldRubricObligations, { id: 'ob-bonus', critical: false }],
  });
  assert.equal(complete.qualified, true);
  assert.equal(complete.status, 'qualified');
  assert.equal(complete.totalRecall, 1);
  assert.equal(complete.criticalRecall, 1);
  assert.deepEqual(complete.extraObligationIds, ['ob-bonus']);
});
