import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attributeRetrievalVsRerankerMiss,
  combineV2AndV3Verdicts,
  evaluateMultimodalEmbeddingQualification,
  evaluateRerankerAdmission,
  evaluateV3ProofReviewEscalation,
} from '../src/lib/ai/retrieval-advanced.ts';

test('F22: multimodal embeddings enforce single space, measured visual recall gain, exact modality, crop geometry, and never prove content', () => {
  const baseSpec = {
    spaceId: 'nemotron-3.5-embed-1b-2048d',
    checkpointRevision: 'nvidia/nemotron-3.5-embed-1b@202612',
    dimensions: 2048,
    textToImageQualified: true,
    imageToTextQualified: false,
    imageToImageQualified: true,
    measuredVisualRecallDelta: 0.14,
    activeSpaceCount: 1,
    featureEnabled: true,
  };

  const ok = evaluateMultimodalEmbeddingQualification(baseSpec, {
    queryMode: 'text_to_image',
    indexSpaceId: 'nemotron-3.5-embed-1b-2048d',
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.visualEmbeddingProvesContent, false);

  assert.equal(
    evaluateMultimodalEmbeddingQualification({ ...baseSpec, featureEnabled: false }, {
      queryMode: 'text_to_image',
      indexSpaceId: baseSpec.spaceId,
    }).reasonCode,
    'feature_disabled',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification({ ...baseSpec, activeSpaceCount: 2 }, {
      queryMode: 'text_to_image',
      indexSpaceId: baseSpec.spaceId,
    }).reasonCode,
    'multiple_multimodal_spaces_forbidden',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification({ ...baseSpec, measuredVisualRecallDelta: 0 }, {
      queryMode: 'text_to_image',
      indexSpaceId: baseSpec.spaceId,
    }).reasonCode,
    'visual_recall_not_proven',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification(baseSpec, {
      queryMode: 'image_to_text',
      indexSpaceId: baseSpec.spaceId,
    }).reasonCode,
    'query_mode_not_qualified',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification(baseSpec, {
      queryMode: 'image_to_image',
      indexSpaceId: baseSpec.spaceId,
      cropGeometry: { x: 0.8, y: 0.1, width: 0.5, height: 0.2 }, // x+w > 1!
    }).reasonCode,
    'invalid_crop_geometry',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification(baseSpec, {
      queryMode: 'image_to_image',
      indexSpaceId: baseSpec.spaceId,
      cropGeometry: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
    }).allowed,
    true,
  );
});

test('F23: bounded reranker admission respects caps/risk/budget and separates retriever misses from reranker misses', () => {
  const base = {
    rerankerEnabled: true,
    rerankerQualified: true,
    candidateCount: 12,
    maxCandidates: 24,
    missingRequiredGroups: true,
    highRiskQuery: false,
    addedCostMicroUsd: 120n,
    remainingEnvelopeMicroUsd: 500n,
  };
  assert.equal(evaluateRerankerAdmission(base).runReranker, true);
  assert.equal(
    evaluateRerankerAdmission({ ...base, rerankerEnabled: false }).reasonCode,
    'reranker_disabled_or_unqualified',
  );
  assert.equal(
    evaluateRerankerAdmission({ ...base, candidateCount: 30 }).reasonCode,
    'candidate_set_exceeds_bound',
  );
  assert.equal(
    evaluateRerankerAdmission({ ...base, missingRequiredGroups: false, highRiskQuery: false }).reasonCode,
    'not_warranted_low_risk_complete',
  );
  assert.equal(
    evaluateRerankerAdmission({ ...base, addedCostMicroUsd: 600n }).reasonCode,
    'budget_insufficient',
  );

  const attr = attributeRetrievalVsRerankerMiss({
    requiredGroupIds: ['g1', 'g2', 'g3'],
    retrievedCandidateGroupIds: ['g1', 'g2', 'g9'],
    rerankedTopKGroupIds: ['g1', 'g9'],
  });
  assert.deepEqual(attr.retrieverMissedGroupIds, ['g3']);
  assert.deepEqual(attr.rerankerKeptGroupIds, ['g1']);
  assert.deepEqual(attr.rerankerDroppedGroupIds, ['g2']);
});

test('F31: optional V3 proof reviewer requires mandatory V2, 3-way model independence, budget/deadline, and never upgrades V2 rejects', () => {
  const base = {
    v3Enabled: true,
    v3Qualified: true,
    v2ReceiptValid: true,
    v2Accepted: true,
    highRiskProofComplexity: true,
    solverModelFamily: 'qwen4',
    v2CriticModelFamily: 'deepseek-v4',
    v3ReviewerModelFamily: 'gemini-4',
    v3ReserveMicroUsd: 1200n,
    remainingEnvelopeMicroUsd: 3000n,
    remainingDeadlineMs: 8000,
    minV3DeadlineMs: 4000,
  };

  const ok = evaluateV3ProofReviewEscalation(base);
  assert.equal(ok.escalateToV3, true);
  assert.equal(ok.substitutesForV2, false);

  assert.equal(
    evaluateV3ProofReviewEscalation({ ...base, v2ReceiptValid: false }).reasonCode,
    'mandatory_v2_required',
  );
  assert.equal(
    evaluateV3ProofReviewEscalation({ ...base, v3ReviewerModelFamily: 'Qwen4 ' }).reasonCode,
    'v3_non_independent_model_family',
  );
  assert.equal(
    evaluateV3ProofReviewEscalation({ ...base, v3ReviewerModelFamily: 'DeepSeek-V4' }).reasonCode,
    'v3_non_independent_model_family',
  );
  assert.equal(
    evaluateV3ProofReviewEscalation({ ...base, remainingDeadlineMs: Number.NaN }).reasonCode,
    'budget_or_deadline_insufficient',
  );

  // V3 can catch errors after V2 pass, but NEVER upgrade a V2 reject to pass
  assert.deepEqual(combineV2AndV3Verdicts({ v2Verdict: 'pass', v3Verdict: 'severe_error' }), {
    finalVerdict: 'reject',
    disagreementRecorded: true,
  });
  assert.deepEqual(combineV2AndV3Verdicts({ v2Verdict: 'reject', v3Verdict: 'pass' }), {
    finalVerdict: 'reject',
    disagreementRecorded: true,
  });

  // S8-R1-F1 regressions: unknown queryMode, activeSpaceCount=0, crop x>=1/width>1, non-BigInt, sFam===v2Fam, unknown v2Verdict, severe_error escalation
  assert.equal(
    evaluateMultimodalEmbeddingQualification(
      {
        spaceId: 'sp1',
        checkpointRevision: 'rev1',
        dimensions: 2048,
        textToImageQualified: false,
        imageToTextQualified: false,
        imageToImageQualified: false,
        measuredVisualRecallDelta: 0.1,
        activeSpaceCount: 1,
        featureEnabled: true,
      },
      { queryMode: 'audio_to_image', indexSpaceId: 'sp1' },
    ).reasonCode,
    'query_mode_not_qualified',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification(
      {
        spaceId: 'sp1',
        checkpointRevision: 'rev1',
        dimensions: 2048,
        textToImageQualified: true,
        imageToTextQualified: true,
        imageToImageQualified: true,
        measuredVisualRecallDelta: 0.1,
        activeSpaceCount: 0,
        featureEnabled: true,
      },
      { queryMode: 'text_to_image', indexSpaceId: 'sp1' },
    ).reasonCode,
    'invalid_space_spec',
  );
  assert.equal(
    evaluateMultimodalEmbeddingQualification(
      {
        spaceId: 'sp1',
        checkpointRevision: 'rev1',
        dimensions: 2048,
        textToImageQualified: true,
        imageToTextQualified: true,
        imageToImageQualified: true,
        measuredVisualRecallDelta: 0.1,
        activeSpaceCount: 1,
        featureEnabled: true,
      },
      { queryMode: 'image_to_image', indexSpaceId: 'sp1', cropGeometry: { x: 1, y: 0, width: 1e-10, height: 0.5 } },
    ).reasonCode,
    'invalid_crop_geometry',
  );
  assert.equal(
    evaluateRerankerAdmission({
      rerankerEnabled: true,
      rerankerQualified: true,
      candidateCount: 4,
      maxCandidates: 24,
      missingRequiredGroups: true,
      highRiskQuery: false,
      addedCostMicroUsd: Number.NaN,
      remainingEnvelopeMicroUsd: 500n,
    }).reasonCode,
    'budget_insufficient',
  );
  assert.equal(
    evaluateV3ProofReviewEscalation({
      ...base,
      solverModelFamily: 'qwen4',
      v2CriticModelFamily: 'qwen4',
      v3ReviewerModelFamily: 'gemini-4',
    }).reasonCode,
    'v3_non_independent_model_family',
  );
  assert.equal(
    evaluateV3ProofReviewEscalation({
      ...base,
      v2CriticModelFamily: 'deepseek v4',
      v3ReviewerModelFamily: 'deepseek-v4',
    }).reasonCode,
    'v3_non_independent_model_family',
  );
  assert.deepEqual(combineV2AndV3Verdicts({ v2Verdict: 'approved_unknown', v3Verdict: null }), {
    finalVerdict: 'inconclusive',
    disagreementRecorded: true,
  });
  assert.deepEqual(combineV2AndV3Verdicts({ v2Verdict: 'needs_repair', v3Verdict: 'severe_error' }), {
    finalVerdict: 'reject',
    disagreementRecorded: true,
  });
});
