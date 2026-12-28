import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  ADAPTIVE_V83_MAX_CHARS,
  ADAPTIVE_V83_MAX_PASSAGES,
  decomposeComplexStemQuery,
  selectDiverseAdaptivePassages,
} from '../src/lib/ai/v83-adaptive-retrieval.ts';
import {
  executeAdvancedV83VerifiedStemRun,
  executeV83LongExerciseDag,
} from '../src/lib/ai/v83-advanced-stem.ts';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// Valid minimal 1x1 PNG bytes
const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const VALID_PNG_DIGEST = sha256(VALID_PNG_BYTES);
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`;

const SOLVER_PROFILE = {
  endpointId: 'ep-solver-qwen-vl',
  modelFamily: 'qwen3-vl',
  modelRevision: 'qwen/qwen3-vl-235b@rev1',
  providerHost: 'host-a-eu',
  visionQualified: true,
};

const CRITIC_PROFILE = {
  endpointId: 'ep-critic-deepseek-vl',
  modelFamily: 'deepseek-v4',
  modelRevision: 'deepseek/deepseek-v4@rev1',
  providerHost: 'host-b-eu',
  visionQualified: true,
};

function makeAdvancedDb({ ownerId, runId, maxRepairs = 1, authorizedCropDigests = [], requiresCrop = false }) {
  const state = {
    run: {
      runId,
      ownerId,
      conversationId: 'conv-adv-bac-1',
      environment: 'local',
      studentVisibleState: 'queued',
      financialState: 'idle',
      maxRepairs,
      deploymentEpoch: 1,
      deadlineUtc: new Date(Date.now() + 180_000).toISOString(),
      cancelRequestedAt: null,
      gateBlockedReason: null,
      sourcesAuthorized: true,
      manifest: {
        questionText: '1) Déterminer le domaine de définition de f(x) = ln(x - 1)/(x - 2). 2) Calculer la dérivée et dresser le tableau de variations.',
        questionDigest: sha256(Buffer.from('prob-adv-bac-2026', 'utf8')),
        sourceDocuments: [{ documentId: randomUUID(), sourceVersion: 'obj1:v1' }],
        requiredObligations: [
          {
            id: 'ob_main',
            kind: requiresCrop ? 'visual_crop' : 'domain',
            critical: true,
            requiredScopes: requiresCrop ? ['semantic_coverage_v2', 'visual_crop_fidelity'] : ['semantic_coverage_v2'],
            requiresOriginalCrop: requiresCrop,
          },
        ],
        authorizedCropDigests,
        evidenceExcerpts: ['Cours Analyse : ln(u) est défini pour u > 0 et dérivable de dérivée u\'/u.'],
        representationDigest: 'rep-v1',
        assumptionRevision: 'assump-v1',
        memoryEpoch: '1',
        policyEpoch: '1',
        permissionEpoch: '1',
        leaseEpoch: '1',
      },
      latestRevision: null,
      receipts: [],
    },
    revisions: new Map(),
    invalidatedIds: new Set(),
    published: null,
    terminal: null,
  };

  const db = {
    async loadRunForWorker() {
      return state.run;
    },
    async saveAnswerRevision(args) {
      const revisionId = randomUUID();
      const rec = {
        revisionId,
        revisionNumber: args.revisionNumber,
        solverEndpointId: args.solverEndpointId,
        solverModelFamily: args.solverModelFamily,
        answerDigest: args.answerDigest,
        blocks: args.blocks,
        blockDigests: args.blockDigests,
      };
      state.revisions.set(revisionId, rec);
      state.run.latestRevision = rec;
      state.run.financialState = args.financialState;
      return { ok: true, revisionId, cancelled: state.run.cancelRequestedAt !== null };
    },
    async invalidateAnswerRevision(args) {
      if (!state.revisions.has(args.revisionId)) return { invalidated: false, error: 'revision_not_found' };
      state.invalidatedIds.add(args.revisionId);
      return { invalidated: true, idempotent: false };
    },
    async recordCheckReceipts(args) {
      state.run.receipts.push({ revisionId: args.revisionId, stageName: args.stageName, receipts: args.receipts });
      if (args.financialState) state.run.financialState = args.financialState;
      return { ok: true, recorded: args.receipts.length };
    },
    async publishRun(args) {
      if (state.invalidatedIds.has(args.revisionId)) {
        return { published: false, reason: 'revision_invalid_or_missing' };
      }
      state.published = args;
      state.run.studentVisibleState = 'published';
      return { published: true, idempotent: false };
    },
    async markRunTerminal(args) {
      state.terminal = args;
      state.run.studentVisibleState = args.studentVisibleState;
      if (args.financialState) state.run.financialState = args.financialState;
      return { ok: true };
    },
  };

  return { state, db };
}

function makeLiveFence(run, overrides = {}) {
  const sourceVersion = run.manifest.sourceDocuments.map((d) => `${d.documentId}:${d.sourceVersion}`).join(',');
  return {
    ownerId: run.ownerId,
    sessionId: 'sess-adv-1',
    sourceVersion,
    representationDigest: run.manifest.representationDigest,
    assumptionRevision: run.manifest.assumptionRevision,
    memoryEpoch: run.manifest.memoryEpoch,
    policyEpoch: run.manifest.policyEpoch,
    permissionEpoch: run.manifest.permissionEpoch,
    leaseEpoch: run.manifest.leaseEpoch,
    sessionLive: true,
    ...overrides,
  };
}

test('PR B2b Adaptive Retrieval: query decomposition, 10-passage/18,000-char budget, MMR diversity reranking & multimodal qualification', () => {
  const parts = decomposeComplexStemQuery(
    '1) Montrer que la suite (u_n) est croissante et majorée. 2) En déduire qu\'elle converge et calculer sa limite. 3) Étudier la série associée.',
  );
  assert.equal(parts.length, 3);

  const candidates = Array.from({ length: 14 }, (_, i) => ({
    id: `p-${i}`,
    documentId: `doc-${i % 3}`,
    pageNumber: i + 1,
    groupId: `grp-${i % 4}`,
    // First two passages near-duplicates; later passages carry distinct sub-query terms
    text: i < 2
      ? 'Théorème de convergence monotone : toute suite croissante et majorée converge vers sa borne supérieure.'
      : `Passage unique ${i} couvrant le thème distinct ${i * 17} : ${'analyse '.repeat(220)}`,
    baseScore: 1 - i * 0.04,
    matchedSubQueryIndices: [i % 3],
  }));

  const pack = selectDiverseAdaptivePassages({
    question: '1) Convergence monotone. 2) Limite. 3) Série.',
    candidates,
    requiredGroupIds: ['grp-0', 'grp-1', 'grp-2', 'grp-missing'],
    rerankerInput: {
      rerankerEnabled: true,
      rerankerQualified: true,
      maxCandidates: 24,
      missingRequiredGroups: true,
      highRiskQuery: true,
      addedCostMicroUsd: 500n,
      remainingEnvelopeMicroUsd: 5000n,
    },
    multimodalSpec: {
      spaceId: 'mm-space-v1',
      checkpointRevision: 'rev-1',
      dimensions: 512,
      textToImageQualified: true,
      imageToTextQualified: false,
      imageToImageQualified: false,
      measuredVisualRecallDelta: 0.12,
      activeSpaceCount: 1,
      featureEnabled: true,
    },
    multimodalRequest: {
      queryMode: 'text_to_image',
      indexSpaceId: 'mm-space-v1',
    },
  });

  assert.equal(pack.adaptiveBudgetUsed, true);
  assert.equal(pack.maxPassages, ADAPTIVE_V83_MAX_PASSAGES);
  assert.equal(pack.maxChars, ADAPTIVE_V83_MAX_CHARS);
  assert.ok(pack.selected.length <= ADAPTIVE_V83_MAX_PASSAGES);
  assert.ok(pack.totalChars <= ADAPTIVE_V83_MAX_CHARS);
  assert.equal(pack.rerankerDecision?.runReranker, true);
  assert.deepEqual(pack.missAttribution?.retrieverMissedGroupIds, ['grp-missing']);
  assert.equal(pack.multimodalDecision?.allowed, true);
  assert.equal(pack.multimodalDecision?.visualEmbeddingProvesContent, false);

  // Edge cases (F6): outlier negative score, duplicate/out-of-range subQuery indices, oversized whitespace-padded candidate
  const edgePack = selectDiverseAdaptivePassages({
    question: '1) Part A. 2) Part B.',
    candidates: [
      { id: 'ws-big', documentId: 'd0', pageNumber: 1, text: '   '.repeat(7000) + 'late', baseScore: 0.99 },
      { id: 'neg-outlier', documentId: 'd1', pageNumber: 1, text: 'Irrelevant outlier text.', baseScore: -100 },
      { id: 'good-1', documentId: 'd2', pageNumber: 2, text: 'Relevant theorem A for part 1.', baseScore: 0.9, matchedSubQueryIndices: [0, 0, 0, 99] },
      { id: 'good-2', documentId: 'd3', pageNumber: 3, text: 'Relevant theorem B for part 2.', baseScore: 0.85, matchedSubQueryIndices: [1] },
    ],
  });
  assert.ok(edgePack.selected.some((c) => c.id === 'good-1'));
  assert.ok(edgePack.selected.some((c) => c.id === 'good-2'));
});

test('PR B2b Visual Crops: valid upright PNG crop yields visual_crop_fidelity + independently_checked; rotated/unauthorized crop blocked fail-closed', async () => {
  const ownerId = randomUUID();
  const runOk = randomUUID();
  const ctxOk = makeAdvancedDb({
    ownerId,
    runId: runOk,
    maxRepairs: 0,
    authorizedCropDigests: [VALID_PNG_DIGEST],
    requiresCrop: true,
  });

  let solverCropCount = 0;
  let criticCropCount = 0;
  const resOk = await executeAdvancedV83VerifiedStemRun({
    input: { runId: runOk, deploymentEpoch: 1 },
    db: ctxOk.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    originalCrops: [
      { dataUrl: VALID_PNG_DATA_URL, cropDigest: VALID_PNG_DIGEST, orientationNormalized: true, pageNumber: 1 },
      // Unauthorized rotated crop MUST be stripped before Solver & Critic!
      { dataUrl: VALID_PNG_DATA_URL, cropDigest: VALID_PNG_DIGEST, orientationNormalized: false, pageNumber: 2 },
    ],
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    runSolver: async (ctx) => {
      solverCropCount = ctx.authorizedCrops.length;
      return {
        ok: true,
        financialState: 'settled',
        blocks: [{ blockId: 'blk-vis', type: 'text_block', provenance: 'derived', content: 'Graphe lu : f(0) = 2.' }],
      };
    },
    criticAdapter: {
      async evaluate(req) {
        criticCropCount = req.images?.length ?? 0;
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-vis-1',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'supported',
            overallSeverity: 'none',
            earliestMaterialError: null,
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_main', blockId: 'blk-vis', status: 'supported', severity: 'none', reason: 'Crop matches graph.' }],
          }),
        };
      },
    },
  });

  assert.equal(solverCropCount, 1);
  assert.equal(criticCropCount, 1);
  assert.equal(resOk.rejectedCropCount, 1);
  assert.equal(resOk.studentVisibleState, 'published');
  assert.equal(resOk.verificationLabel, 'independently_checked');

  // If ONLY an unnormalized/unauthorized crop is supplied for a requiresOriginalCrop obligation -> blocked BEFORE Solver!
  const runBad = randomUUID();
  const ctxBad = makeAdvancedDb({
    ownerId,
    runId: runBad,
    maxRepairs: 0,
    authorizedCropDigests: [VALID_PNG_DIGEST],
    requiresCrop: true,
  });
  let solverCalled = false;
  const resBad = await executeAdvancedV83VerifiedStemRun({
    input: { runId: runBad, deploymentEpoch: 1 },
    db: ctxBad.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    originalCrops: [
      { dataUrl: VALID_PNG_DATA_URL, cropDigest: VALID_PNG_DIGEST, orientationNormalized: false, pageNumber: 1 },
    ],
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    runSolver: async () => {
      solverCalled = true;
      throw new Error('must not run solver');
    },
    criticAdapter: {
      async evaluate() {
        throw new Error('must not run critic');
      },
    },
  });
  assert.equal(solverCalled, false);
  assert.equal(resBad.studentVisibleState, 'failed');
  assert.equal(resBad.reasonCode, 'missing_independent_original_crop');
});

test('PR B2b Bounded Repair (maxRepairs = 1): reserves envelope FIRST, invalidates rev1 completely, rechecks rev2 fully, never loops, and respects denied envelope', async () => {
  const ownerId = randomUUID();
  const runId = randomUUID();
  const ctx = makeAdvancedDb({ ownerId, runId, maxRepairs: 1 });
  const events = [];
  let solverCalls = 0;
  let criticCalls = 0;

  const res = await executeAdvancedV83VerifiedStemRun({
    input: { runId, deploymentEpoch: 1 },
    db: ctx.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    reserveRepairEnvelope: async (info) => {
      events.push(`reserve_repair:${info.invalidatedRevisionId}`);
      return { reserved: true };
    },
    runSolver: async (sCtx) => {
      solverCalls += 1;
      events.push(`solver:${sCtx.mode}`);
      if (sCtx.mode === 'initial') {
        return {
          ok: true,
          financialState: 'settled',
          blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'x = 2 est solution (faux!).' }],
        };
      }
      assert.ok(sCtx.priorErrors.length > 0, 'repair solver must receive prior critic error reasons');
      return {
        ok: true,
        financialState: 'settled',
        blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'Domaine x > 1 et x != 2 : aucune racine en x = 2.' }],
      };
    },
    criticAdapter: {
      async evaluate() {
        criticCalls += 1;
        events.push(`critic:${criticCalls}`);
        if (criticCalls === 1) {
          return {
            ok: true,
            finishReason: 'stop',
            receiptId: 'or-rep-c1',
            servedProviderHost: CRITIC_PROFILE.providerHost,
            rawText: JSON.stringify({
              overallVerdict: 'contradicted',
              overallSeverity: 'severe',
              earliestMaterialError: 'x = 2 violates denominator != 0',
              uncoveredBlockIds: [],
              findings: [{ obligationId: 'ob_main', blockId: 'blk-1', status: 'contradicted', severity: 'severe', reason: 'x = 2 excluded from domain' }],
            }),
          };
        }
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-rep-c2',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'supported',
            overallSeverity: 'none',
            earliestMaterialError: null,
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_main', blockId: 'blk-1', status: 'supported', severity: 'none', reason: 'Domain and solution fully verified.' }],
          }),
        };
      },
    },
  });

  assert.equal(solverCalls, 2);
  assert.equal(criticCalls, 2);
  assert.equal(res.repairAttempted, true);
  assert.equal(res.repairRechecked, true);
  assert.ok(res.invalidatedRevisionId);
  assert.ok(res.publishedRevisionId);
  assert.notEqual(res.invalidatedRevisionId, res.publishedRevisionId);
  assert.equal(ctx.state.invalidatedIds.has(res.invalidatedRevisionId), true);
  assert.equal(res.studentVisibleState, 'published');
  assert.equal(res.verificationLabel, 'independently_checked');
  assert.equal(events[0], 'solver:initial');
  assert.equal(events[1], 'critic:1');
  assert.ok(events[2].startsWith('reserve_repair:'));
  assert.equal(events[3], 'solver:repair');
  assert.equal(events[4], 'critic:2');

  // When repair envelope is DENIED -> zero repair solver call, rev1 NOT published as independently_checked!
  const runDenied = randomUUID();
  const ctxDenied = makeAdvancedDb({ ownerId, runId: runDenied, maxRepairs: 1 });
  let deniedSolverCalls = 0;
  const resDenied = await executeAdvancedV83VerifiedStemRun({
    input: { runId: runDenied, deploymentEpoch: 1 },
    db: ctxDenied.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    reserveRepairEnvelope: async () => ({ reserved: false, reason: 'budget_exhausted' }),
    runSolver: async () => {
      deniedSolverCalls += 1;
      return {
        ok: true,
        financialState: 'settled',
        blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'bad draft' }],
      };
    },
    criticAdapter: {
      async evaluate() {
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-den-c1',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'contradicted',
            overallSeverity: 'severe',
            earliestMaterialError: 'wrong',
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_main', blockId: 'blk-1', status: 'contradicted', severity: 'severe', reason: 'wrong' }],
          }),
        };
      },
    },
  });
  assert.equal(deniedSolverCalls, 1, 'Repair solver MUST NOT execute when repair envelope is denied');
  assert.equal(resDenied.repairAttempted, false);
  assert.equal(resDenied.verificationLabel, 'verification_inconclusive');
  assert.equal(resDenied.reasonCode, 'published_inconclusive_repair_denied');

  // F2: When repair solver (rev2) fails unbilled after rev1 settled, financial_state MUST stay 'settled' (NEVER 'released') AND repair envelope release() MUST fire!
  const runRepFail = randomUUID();
  const ctxRepFail = makeAdvancedDb({ ownerId, runId: runRepFail, maxRepairs: 1 });
  let envelopeReleased = false;
  let repFailCalls = 0;
  const resRepFail = await executeAdvancedV83VerifiedStemRun({
    input: { runId: runRepFail, deploymentEpoch: 1 },
    db: ctxRepFail.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    reserveRepairEnvelope: async () => ({
      reserved: true,
      release: async () => {
        envelopeReleased = true;
      },
    }),
    runSolver: async (sCtx) => {
      repFailCalls += 1;
      if (sCtx.mode === 'initial') {
        return {
          ok: true,
          financialState: 'settled',
          blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'rev1 wrong' }],
        };
      }
      return { ok: false, financialState: 'failed_unbilled', reasonCode: 'provider_502' };
    },
    criticAdapter: {
      async evaluate() {
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-rf-c1',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'contradicted',
            overallSeverity: 'severe',
            earliestMaterialError: 'wrong',
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_main', blockId: 'blk-1', status: 'contradicted', severity: 'severe', reason: 'wrong' }],
          }),
        };
      },
    },
  });
  assert.equal(repFailCalls, 2);
  assert.equal(resRepFail.studentVisibleState, 'failed');
  assert.equal(ctxRepFail.state.run.financialState, 'settled', 'Rev1 settled spend MUST NOT be overwritten to released');
  assert.equal(envelopeReleased, true, 'Reserved repair envelope MUST be released on rev2 failure');
});

test('PR B2b Long-Exercise DAG: executes 3-part Bac problem with transitive assumption invalidation, preserved spend, and 100%-part wholeSolutionVerified', async () => {
  const attemptsByPart = { partA: 0, partB: 0, partC: 0 };
  const res = await executeV83LongExerciseDag({
    plan: {
      jobId: 'dag-bac-2026-1',
      ownerId: randomUUID(),
      totalBudgetMicroUsd: 10_000n,
      deadlineMs: 60_000,
      parts: [
        { partId: 'partA', label: 'Partie A : Étude auxiliaire', dependsOnPartIds: [], estimatedMicroUsd: 1500n, assumptionHash: 'a1' },
        { partId: 'partB', label: 'Partie B : Variations de f', dependsOnPartIds: ['partA'], estimatedMicroUsd: 1500n, assumptionHash: 'b1' },
        { partId: 'partC', label: 'Partie C : Calcul intégral', dependsOnPartIds: ['partB'], estimatedMicroUsd: 1500n, assumptionHash: 'c1' },
      ],
    },
    executePart: async (partId) => {
      attemptsByPart[partId] += 1;
      // On first pass of partB, simulate an assumption refinement that invalidates partB & downstream partC!
      const updatedAssumptionHash = partId === 'partB' && attemptsByPart.partB === 1 ? 'b2-refined' : undefined;
      return {
        outcome: 'checked_passed',
        v2ReceiptDigest: sha256(Buffer.from(`${partId}:${attemptsByPart[partId]}`, 'utf8')),
        billedMicroUsd: 1200n,
        updatedAssumptionHash,
        elapsedMs: 5_000 * (attemptsByPart.partA + attemptsByPart.partB + attemptsByPart.partC),
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.wholeSolutionVerified, true);
  assert.equal(res.verificationLabel, 'independently_checked');
  assert.deepEqual(res.invalidatedPartIds, ['partB', 'partC']);
  assert.equal(attemptsByPart.partA, 1);
  assert.equal(attemptsByPart.partB, 2);
  assert.equal(attemptsByPart.partC, 1);
  // All 4 billed attempts preserved in totalSettledMicroUsd (4 * 1200 = 4800)
  assert.equal(res.state?.totalSettledMicroUsd, 4800n);

  // F5: Failed part with updatedAssumptionHash MUST NOT loop infinitely; cancellation yields verification_inconclusive
  let failAttempts = 0;
  const resFailNoLoop = await executeV83LongExerciseDag({
    plan: {
      jobId: 'dag-fail-noloop',
      ownerId: randomUUID(),
      totalBudgetMicroUsd: 10_000n,
      deadlineMs: 60_000,
      parts: [{ partId: 'p1', label: 'P1', dependsOnPartIds: [], estimatedMicroUsd: 500n, assumptionHash: 'h1' }],
    },
    executePart: async () => {
      failAttempts += 1;
      return { outcome: 'failed', v2ReceiptDigest: null, billedMicroUsd: 500n, updatedAssumptionHash: `h-${failAttempts}`, elapsedMs: 1000 };
    },
  });
  assert.equal(failAttempts, 1, 'Failed part must NOT be re-invalidated into a retry loop');
  assert.equal(resFailNoLoop.verificationLabel, 'verification_inconclusive');

  const resCancelled = await executeV83LongExerciseDag({
    plan: {
      jobId: 'dag-cancel',
      ownerId: randomUUID(),
      totalBudgetMicroUsd: 10_000n,
      deadlineMs: 60_000,
      parts: [
        { partId: 'p1', label: 'P1', dependsOnPartIds: [], estimatedMicroUsd: 500n, assumptionHash: 'h1' },
        { partId: 'p2', label: 'P2', dependsOnPartIds: ['p1'], estimatedMicroUsd: 500n, assumptionHash: 'h2' },
      ],
    },
    isCancelled: () => true,
    executePart: async () => {
      throw new Error('must not execute after cancel');
    },
  });
  assert.equal(resCancelled.reasonCode, 'job_cancelled');
  assert.equal(resCancelled.verificationLabel, 'verification_inconclusive');
});
