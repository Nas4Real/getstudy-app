import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  deriveV83VerificationLabelFromSummary,
  getV83VerificationBadgeInfo,
} from '../src/lib/ai/tutor-types.ts';
import {
  buildDurableRunRecoveryKey,
  canRenderPublishedV83Run,
  V83ConversationRunGuard,
} from '../src/lib/ai/v83-run-recovery.ts';
import {
  classifyV83VerificationLabel,
  executeBasicV83VerifiedStemRun,
  V83_BASIC_MAX_REPAIRS,
} from '../src/lib/ai/v83-verified-stem.ts';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const SOLVER_PROFILE = {
  endpointId: 'ep-solver-qwen',
  modelFamily: 'qwen3-vl',
  modelRevision: 'qwen/qwen3-vl-235b@rev1',
  providerHost: 'host-a-eu',
  visionQualified: true,
};

const CRITIC_PROFILE = {
  endpointId: 'ep-critic-deepseek',
  modelFamily: 'deepseek-v4',
  modelRevision: 'deepseek/deepseek-v4@rev1',
  providerHost: 'host-b-eu',
  visionQualified: true,
};

function makeInMemoryRunAndDb({ ownerId, runId, conversationId = 'conv-bac-math-1' }) {
  const state = {
    run: {
      runId,
      ownerId,
      conversationId,
      environment: 'local',
      studentVisibleState: 'queued',
      financialState: 'idle',
      maxRepairs: V83_BASIC_MAX_REPAIRS,
      deploymentEpoch: 1,
      deadlineUtc: new Date(Date.now() + 180_000).toISOString(),
      cancelRequestedAt: null,
      gateBlockedReason: null,
      sourcesAuthorized: true,
      manifest: {
        questionText: 'Résoudre (x^2 - 4)/(x - 2) = 5 dans R \\ {2}.',
        questionDigest: sha256('prob-bac-2026'),
        sourceDocuments: [{ documentId: randomUUID(), sourceVersion: 'obj1:v1' }],
        requiredObligations: [
          { id: 'ob_domain_root', kind: 'domain', critical: true, requiredScopes: ['semantic_coverage_v2'] },
        ],
        authorizedCropDigests: [],
        evidenceExcerpts: ['Théorème : pour tout x != 2, (x^2 - 4)/(x - 2) = x + 2.'],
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
    published: null,
    terminal: null,
  };

  const db = {
    async loadRunForWorker() {
      return state.run;
    },
    async saveAnswerRevision(args) {
      const revisionId = randomUUID();
      state.run.latestRevision = {
        revisionId,
        revisionNumber: args.revisionNumber,
        solverEndpointId: args.solverEndpointId,
        solverModelFamily: args.solverModelFamily,
        answerDigest: args.answerDigest,
        blocks: args.blocks,
        blockDigests: args.blockDigests,
      };
      state.run.financialState = args.financialState;
      return { ok: true, revisionId, cancelled: state.run.cancelRequestedAt !== null };
    },
    async recordCheckReceipts(args) {
      state.run.receipts.push(...args.receipts);
      if (args.financialState) state.run.financialState = args.financialState;
      return { ok: true, recorded: args.receipts.length };
    },
    async publishRun(args) {
      if (state.run.cancelRequestedAt) {
        return { published: false, reason: 'run_cancelled' };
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
    sessionId: 'sess-live-1',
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

test('PR B2a Labels: 4 honest Master Plan v2.1 verification labels & exact disclaimer copy', () => {
  const ind = getV83VerificationBadgeInfo('independently_checked');
  assert.equal(ind.label, 'Independently checked');
  assert.equal(ind.disclaimer, 'Specified checks and independent critic completed. Not a guarantee of correctness.');

  assert.equal(getV83VerificationBadgeInfo('partially_checked').label, 'Partially checked');
  assert.equal(getV83VerificationBadgeInfo('course_grounded_answer').label, 'Course-grounded answer');
  assert.equal(getV83VerificationBadgeInfo('verification_inconclusive').label, 'Verification inconclusive');

  assert.equal(
    deriveV83VerificationLabelFromSummary({ passed: true, scope: 'v2_independently_checked', verifiedFormulaCount: 2, verifiedStepCount: 3 }),
    'independently_checked',
  );
  assert.equal(
    deriveV83VerificationLabelFromSummary({ passed: true, scope: 'v1_arithmetic_only', verifiedFormulaCount: 1, verifiedStepCount: 0 }),
    'partially_checked',
  );
  assert.equal(
    deriveV83VerificationLabelFromSummary({ passed: true, scope: 'none', verifiedFormulaCount: 0, verifiedStepCount: 0 }),
    'course_grounded_answer',
  );
  assert.equal(
    deriveV83VerificationLabelFromSummary({ passed: false, scope: 'v1_arithmetic_only', verifiedFormulaCount: 0, verifiedStepCount: 0 }),
    'verification_inconclusive',
  );
});

test('PR B2a Pipeline: 1 Solver + contract-bound Scientific Sandbox + 1 Independent V2 Critic + live Fence 1/2 -> independently_checked', async () => {
  const ownerId = randomUUID();
  const runId = randomUUID();
  const { state, db } = makeInMemoryRunAndDb({ ownerId, runId });
  const fencePhases = [];
  let capturedSandboxReq = null;

  const outcome = await executeBasicV83VerifiedStemRun({
    input: { runId, deploymentEpoch: 1 },
    db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run, phase) => {
      fencePhases.push(phase);
      return makeLiveFence(run);
    },
    runSolver: async () => ({
      ok: true,
      financialState: 'settled',
      blocks: [
        {
          blockId: 'blk-1',
          type: 'steps_block',
          provenance: 'derived',
          content: 'Pour x != 2, x + 2 = 5 donc x = 3.',
        },
      ],
      scientificChecks: [
        {
          kind: 'domain_roots_check',
          variable: 'x',
          lhs: '(x**2 - 4)/(x - 2)',
          rhs: '5',
          candidateRoots: ['3'],
        },
      ],
    }),
    runSandbox: async (req) => {
      capturedSandboxReq = req;
      return {
        status: 'passed',
        checkKind: req.kind,
        residualSummary: 'all 1 candidate root(s) satisfy domain and exact equation',
        toolVersions: { sympy: '1.14.0' },
        domainAssumptions: {},
        durationMs: 11,
        receiptDigest: sha256('sandbox-ok'),
      };
    },
    criticAdapter: {
      async evaluate() {
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-critic-1',
          servedModelRevision: CRITIC_PROFILE.modelRevision,
          servedProviderHost: CRITIC_PROFILE.providerHost,
          inputTokens: 200,
          outputTokens: 120,
          rawText: JSON.stringify({
            overallVerdict: 'supported',
            overallSeverity: 'none',
            earliestMaterialError: null,
            uncoveredBlockIds: [],
            findings: [
              {
                obligationId: 'ob_domain_root',
                blockId: 'blk-1',
                status: 'supported',
                severity: 'none',
                reason: 'Domain x != 2 and root x = 3 verified.',
              },
            ],
          }),
        };
      },
    },
  });

  assert.equal(outcome.studentVisibleState, 'published');
  assert.equal(outcome.verificationLabel, 'independently_checked');
  assert.deepEqual(fencePhases, ['pre_disclosure', 'pre_disclosure', 'pre_release']);
  assert.equal(capturedSandboxReq.problemDigest, state.run.manifest.questionDigest);
  assert.equal(capturedSandboxReq.answerRevisionDigest, state.run.latestRevision.answerDigest);
  assert.equal(capturedSandboxReq.originalProblemRef, `v83:${runId}:chk0`);
  assert.equal(state.published.verificationLabel, 'independently_checked');
});

test('PR B2a Security Fences: live Fence 1 before Critic blocks egress; live Fence 2 before Publish blocks publication; domain check failure downgrades to verification_inconclusive', async () => {
  // 1. Fence 1 revoked BEFORE Critic -> zero Critic call, zero publish!
  const ownerId = randomUUID();
  const run1 = randomUUID();
  const ctx1 = makeInMemoryRunAndDb({ ownerId, runId: run1 });
  let fenceCallCount = 0;
  let criticCalled = false;

  const res1 = await executeBasicV83VerifiedStemRun({
    input: { runId: run1, deploymentEpoch: 1 },
    db: ctx1.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run) => {
      fenceCallCount += 1;
      return makeLiveFence(run, { sessionLive: fenceCallCount === 1 });
    },
    runSolver: async () => ({
      ok: true,
      financialState: 'settled',
      blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'x = 3' }],
    }),
    criticAdapter: {
      async evaluate() {
        criticCalled = true;
        throw new Error('must not be called');
      },
    },
  });
  assert.equal(criticCalled, false, 'Critic MUST NOT run when live Fence 1 fails before Critic');
  assert.equal(res1.studentVisibleState, 'failed');
  assert.equal(res1.reasonCode, 'fence1_critic_blocked');
  assert.equal(ctx1.state.published, null);

  // 2. Fence 2 revoked BEFORE Publish -> zero publish!
  const run2 = randomUUID();
  const ctx2 = makeInMemoryRunAndDb({ ownerId, runId: run2 });
  let fence2Calls = 0;
  const res2 = await executeBasicV83VerifiedStemRun({
    input: { runId: run2, deploymentEpoch: 1 },
    db: ctx2.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run, phase) => {
      fence2Calls += 1;
      return makeLiveFence(run, { sessionLive: phase !== 'pre_release' });
    },
    runSolver: async () => ({
      ok: true,
      financialState: 'settled',
      blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'x = 3' }],
    }),
    criticAdapter: {
      async evaluate() {
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-critic-2',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'supported',
            overallSeverity: 'none',
            earliestMaterialError: null,
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_domain_root', blockId: 'blk-1', status: 'supported', severity: 'none', reason: 'ok' }],
          }),
        };
      },
    },
  });
  assert.equal(fence2Calls, 3);
  assert.equal(res2.studentVisibleState, 'failed');
  assert.equal(res2.reasonCode, 'fence2_publish_blocked');
  assert.equal(ctx2.state.published, null);

  // 3. Scientific sandbox domain failure MUST NOT produce independently_checked or partially_checked
  const labelOnFail = classifyV83VerificationLabel({
    gate: {
      allowedForCheckedPublication: false,
      outcome: 'blocked',
      reasons: ['receipt_not_passed:ob_domain_root:domain_ic_v1:fail'],
      displaySummaryLabel: 'Blocked',
      blockBadges: [],
      coveredObligationIds: [],
      missingObligationIds: ['ob_domain_root'],
    },
    hasCourseEvidence: true,
    hasAnyScientificCheck: true,
    hasAnyFailedCheck: true,
  });
  assert.equal(labelOnFail, 'verification_inconclusive');

  // 4. V1 scientific checks pass while independent V2 critic unavailable -> honest partially_checked
  const labelPartial = classifyV83VerificationLabel({
    gate: {
      allowedForCheckedPublication: false,
      outcome: 'draft_scoped_only',
      reasons: ['missing_required_scope:ob_domain_root:semantic_coverage_v2', 'missing_independent_checker_receipt'],
      displaySummaryLabel: 'Draft',
      blockBadges: [],
      coveredObligationIds: [],
      missingObligationIds: ['ob_domain_root'],
    },
    hasCourseEvidence: true,
    hasAnyScientificCheck: true,
    hasAnyFailedCheck: false,
  });
  assert.equal(labelPartial, 'partially_checked');

  // 5. Runtime critic independence rejection (shared_provider_host_forbidden) with course evidence MUST be verification_inconclusive (NEVER course_grounded_answer)
  const labelCriticRejected = classifyV83VerificationLabel({
    gate: {
      allowedForCheckedPublication: false,
      outcome: 'blocked',
      reasons: ['missing_required_scope:ob_domain_root:semantic_coverage_v2', 'missing_independent_checker_receipt', 'unchecked_answer_block:blk-1'],
      displaySummaryLabel: 'Blocked',
      blockBadges: [],
      coveredObligationIds: [],
      missingObligationIds: ['ob_domain_root'],
    },
    hasCourseEvidence: true,
    hasAnyScientificCheck: false,
    hasAnyFailedCheck: false,
    criticRejectedOrFailed: true,
  });
  assert.equal(labelCriticRejected, 'verification_inconclusive');

  // 6. Receipt persistence failure fails closed & preserves Solver uncertain_quarantined financialState
  const run3 = randomUUID();
  const ctx3 = makeInMemoryRunAndDb({ ownerId, runId: run3 });
  ctx3.db.recordCheckReceipts = async () => ({ ok: false, error: 'rpc_error' });
  const res3 = await executeBasicV83VerifiedStemRun({
    input: { runId: run3, deploymentEpoch: 1 },
    db: ctx3.db,
    solverProfile: SOLVER_PROFILE,
    criticProfile: CRITIC_PROFILE,
    evaluateDeliveryFence: async (run) => makeLiveFence(run),
    runSolver: async () => ({
      ok: true,
      financialState: 'uncertain_quarantined',
      blocks: [{ blockId: 'blk-1', type: 'text_block', provenance: 'derived', content: 'x = 3' }],
    }),
    criticAdapter: {
      async evaluate() {
        return {
          ok: true,
          finishReason: 'stop',
          receiptId: 'or-critic-3',
          servedProviderHost: CRITIC_PROFILE.providerHost,
          rawText: JSON.stringify({
            overallVerdict: 'supported',
            overallSeverity: 'none',
            earliestMaterialError: null,
            uncoveredBlockIds: [],
            findings: [{ obligationId: 'ob_domain_root', blockId: 'blk-1', status: 'supported', severity: 'none', reason: 'ok' }],
          }),
        };
      },
    },
  });
  assert.equal(res3.studentVisibleState, 'failed');
  assert.equal(res3.reasonCode, 'critic_receipt_persist_failed');
  assert.equal(ctx3.state.published, null);
  assert.equal(ctx3.state.run.financialState, 'uncertain_quarantined');
});

test('PR B2a Multi-Tab / Cross-Device Recovery & Conversation-Switch Isolation Guard', () => {
  // Deterministic cross-device recovery key independent of doc order or extra whitespace
  const kLaptop = buildDurableRunRecoveryKey('conv-math-1', 'Résoudre  x^2 - 4 = 0', ['doc-b', 'doc-a']);
  const kPhone = buildDurableRunRecoveryKey('conv-math-1', 'Résoudre x^2 - 4 = 0', ['doc-a', 'doc-b']);
  assert.equal(kLaptop, kPhone);
  assert.match(kLaptop, /^v83r-[0-9a-f]{32}$/);

  // Conversation-switch guard drops late responses from Conv A once student switches to Conv B!
  const guard = new V83ConversationRunGuard();
  const snapA = guard.selectConversation('conv-A');
  const snapB = guard.selectConversation('conv-B');
  assert.notEqual(snapA.epoch, snapB.epoch);

  const runFromA = {
    runId: randomUUID(),
    conversationId: 'conv-A',
    studentVisibleState: 'published',
    financialState: 'settled',
    verificationLabel: 'independently_checked',
    sourceAuthorized: true,
    redactedReason: null,
    publishedRevisionId: randomUUID(),
    answerDigest: sha256('ans-A'),
    blocks: [{ blockId: 'b1', type: 'text_block', content: 'Answer for Conv A' }],
  };
  const runFromB = {
    ...runFromA,
    runId: randomUUID(),
    conversationId: 'conv-B',
  };

  assert.equal(guard.acceptRuns(snapA, [runFromA]), null, 'Late poll from Conv A must be dropped after switching to Conv B');
  const acceptedB = guard.acceptRuns(snapB, [runFromA, runFromB]);
  assert.equal(acceptedB?.length, 1);
  assert.equal(acceptedB?.[0].conversationId, 'conv-B');

  // Deduplication & source-revocation guard on rendering recovered runs
  const applied = new Set();
  assert.equal(canRenderPublishedV83Run(runFromB, 'conv-B', applied), true);
  assert.equal(canRenderPublishedV83Run(runFromB, 'conv-A', applied), false, 'Wrong conversationId must not render');
  applied.add(runFromB.runId);
  assert.equal(canRenderPublishedV83Run(runFromB, 'conv-B', applied), false, 'Duplicate runId must not re-render');
  assert.equal(
    canRenderPublishedV83Run({ ...runFromB, runId: randomUUID(), sourceAuthorized: false }, 'conv-B', new Set()),
    false,
    'Source-revoked run must never render blocks',
  );
});

test('PR B2a Workflow Static Audit: uses Workflow SDK v5 directives, maxRetries = 0, FatalError & pseudonymous boundary', () => {
  const wfSrc = readFileSync('src/workflows/v83-verified-stem-workflow.ts', 'utf8');
  assert.match(wfSrc, /'use workflow'/);
  assert.match(wfSrc, /'use step'/);
  assert.match(wfSrc, /executeV83BasicStemStep\.maxRetries\s*=\s*0/);
  assert.match(wfSrc, /FatalError/);
  assert.match(wfSrc, /assertPseudonymousWorkflowPayload/);
});
