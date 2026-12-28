import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  assertPseudonymousWorkflowPayload,
  executeV83DurableStage,
  orchestrateV83OutboxStart,
  WORKFLOW_START_OPTIONS,
  WORKFLOW_TARGET_REGION,
  WorkflowPrivacyViolationError,
} from '../src/lib/ai/v83-durable-workflow.ts';
import { evaluateStagingIsolation } from './check-staging-isolation.mjs';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('PR B0 Config & Build Guardrails: Workflow v5.13.2 pinned, cdg1 + retention:0, proxy exclusion & maxRetries=0', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.match(pkg.dependencies.workflow, /^5\.\d+\.\d+/, 'workflow dependency must be pinned >= 5.0.0');

  assert.equal(WORKFLOW_TARGET_REGION, 'cdg1');
  assert.equal(WORKFLOW_START_OPTIONS.region, 'cdg1');
  assert.equal(WORKFLOW_START_OPTIONS.experimental_retention, 0);

  const nextCfg = readFileSync('next.config.ts', 'utf8');
  assert.match(nextCfg, /withWorkflow\(/);
  assert.match(nextCfg, /withSentryConfig\(/);
  assert.match(nextCfg, /sourcemap:\s*false/);

  const proxySrc = readFileSync('src/proxy.ts', 'utf8');
  assert.match(proxySrc, /\.well-known\/workflow\//, 'src/proxy.ts matcher MUST exclude .well-known/workflow/');

  const wfSrc = readFileSync('src/workflows/v83-qualification-workflow.ts', 'utf8');
  assert.match(wfSrc, /'use workflow'/);
  assert.match(wfSrc, /'use step'/);
  assert.match(wfSrc, /\.maxRetries\s*=\s*0\b/, 'paid-boundary step MUST set maxRetries = 0');
  assert.match(wfSrc, /FatalError/);

  const routeSrc = readFileSync('src/app/api/ops/workflow-qualification/route.ts', 'utf8');
  assert.match(routeSrc, /GETSTUDY_WORKFLOW_QUALIFICATION_ENABLED/);
  assert.match(routeSrc, /WORKFLOW_START_OPTIONS/);
  assert.match(routeSrc, /status:\s*404/);
});

test('PR B0 Privacy Boundary: assertPseudonymousWorkflowPayload blocks student content, user IDs, and content-derived SHA-256 digests', () => {
  const valid = {
    runId: randomUUID(),
    stageName: 'solver',
    repairGen: 0,
    deploymentEpoch: 1,
    outcome: 'settled_checkpointed',
    disclosureAllowed: false,
    reasonCode: null,
  };
  assert.doesNotThrow(() => assertPseudonymousWorkflowPayload(valid));

  const forbiddenPayloads = [
    { runId: randomUUID(), question: 'Résoudre x^2=4' },
    { runId: randomUUID(), prompt: 'System prompt' },
    { runId: randomUUID(), documentTitle: 'Cours Maths.pdf' },
    { runId: randomUUID(), payloadSha256: sha256('student content') },
    { runId: randomUUID(), opaqueField: sha256('student content') }, // 64-hex digest rejected even under neutral key!
    { runId: randomUUID(), userId: randomUUID() },
    { runId: randomUUID(), ownerId: randomUUID() },
    { runId: randomUUID(), reasonCode: 'Contains spaces and free-form text' },
    { runId: randomUUID(), longToken: 'a'.repeat(65) },
    new Map([['question', 'Student secret homework prose']]),
    new Set(['raw student text']),
    new Error('Leaked prompt text'),
    new URL('https://example.com/?q=secret'),
    Object.defineProperty({ runId: randomUUID() }, 'toJSON', {
      value: () => ({ secret: 'hidden' }),
      enumerable: false,
    }),
    { runId: randomUUID(), [Symbol('hidden')]: 'secret' },
  ];
  for (const bad of forbiddenPayloads) {
    assert.throws(
      () => assertPseudonymousWorkflowPayload(bad),
      WorkflowPrivacyViolationError,
      `expected privacy rejection for ${JSON.stringify(bad)}`,
    );
  }
});

test('PR B0 Staging Isolation Guard: blocks production Workflow env/project targeting in CI and Preview', () => {
  const previewProdWfEnv = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: 'https://stagingref0000000001.supabase.co',
      WORKFLOW_VERCEL_ENV: 'production',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(previewProdWfEnv.ok, false);

  const previewProdWfProject = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: 'https://stagingref0000000001.supabase.co',
      WORKFLOW_VERCEL_PROJECT: 'prj_0TWdvJZh2o741Y8ja27psDxBRx77',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(previewProdWfProject.ok, false);

  const ciVercelWorldWithoutDeployId = evaluateStagingIsolation(
    {
      GITHUB_ACTIONS: 'true',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
      WORKFLOW_TARGET_WORLD: 'vercel',
    },
    { mode: 'ci' },
  );
  assert.equal(ciVercelWorldWithoutDeployId.ok, false);

  const ciScopedVercelWorldWithoutDeployId = evaluateStagingIsolation(
    {
      GITHUB_ACTIONS: 'true',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
      WORKFLOW_TARGET_WORLD: '@workflow/world-vercel',
    },
    { mode: 'ci' },
  );
  assert.equal(ciScopedVercelWorldWithoutDeployId.ok, false);
});

test('PR B0 Orchestrator State Machine: enforces zero double-dispatch, checkpoint replay, uncertain quarantine, mid-flight cancel, and outbox contention', async () => {
  const runId = randomUUID();
  const ownerId = randomUUID();
  const baseStage = {
    runId,
    ownerId,
    stageName: 'solver',
    repairGen: 0,
    endpointId: 'ep-1',
    capability: 'tutor',
    periodKey: '2026-12',
    payloadSha256: sha256('problem'),
    estInputTokens: 100,
    estOutputTokens: 100,
    deploymentEpoch: 1,
  };

  // Fault #2: Already-claimed unresolved attempt NEVER dispatches provider a second time
  let providerCalls = 0;
  const alreadyClaimedPort = {
    async enqueueOutbox() { throw new Error('unused'); },
    async claimOutboxStart() { throw new Error('unused'); },
    async bindWorkflowRunId() { throw new Error('unused'); },
    async cancelWorkflowRun() { throw new Error('unused'); },
    async claimStageDispatch() {
      return { status: 'already_claimed_uncertain', dispatchAllowed: false, attemptId: randomUUID() };
    },
    async settleAndCheckpointStage() { throw new Error('must not settle'); },
  };
  const r2 = await executeV83DurableStage({
    port: alreadyClaimedPort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: true }),
    dispatchProvider: async () => {
      providerCalls += 1;
      throw new Error('must not dispatch');
    },
  });
  assert.equal(r2.outcome, 'already_claimed_uncertain');
  assert.equal(r2.disclosureAllowed, false);
  assert.equal(providerCalls, 0);

  // Fault #5: Settled+checkpointed stage replays exact outcome with ZERO second dispatch
  const replayPort = {
    ...alreadyClaimedPort,
    async claimStageDispatch() {
      return {
        status: 'replay_checkpoint',
        dispatchAllowed: false,
        attemptId: randomUUID(),
        settledMicroUsd: 120,
        disclosureAllowed: true,
        checkpoint: { ok: true },
      };
    },
  };
  const r5 = await executeV83DurableStage({
    port: replayPort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: true }),
    dispatchProvider: async () => {
      providerCalls += 1;
      throw new Error('must not dispatch');
    },
  });
  assert.equal(r5.outcome, 'replay_checkpoint');
  assert.equal(r5.disclosureAllowed, true);
  assert.equal(providerCalls, 0);

  // Fault #3: Provider transport crash quarantines uncertainty (never fails silently or retries blindly)
  const settledOutcomes = [];
  const uncertainPort = {
    ...alreadyClaimedPort,
    async claimStageDispatch() {
      return { status: 'claimed', dispatchAllowed: true, attemptId: randomUUID() };
    },
    async settleAndCheckpointStage(inp) {
      settledOutcomes.push(inp.outcome);
      return { ok: true, state: 'uncertain_quarantined', disclosureAllowed: false };
    },
  };
  const r3 = await executeV83DurableStage({
    port: uncertainPort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: true }),
    dispatchProvider: async () => {
      throw new Error('socket hang up after request sent');
    },
  });
  assert.equal(r3.outcome, 'uncertain_quarantined');
  assert.equal(r3.disclosureAllowed, false);
  assert.deepEqual(settledOutcomes, ['uncertain']);

  // Fault #6 / #10: Mid-flight cancellation or security rollback settles billed tokens while suppressing disclosure
  const cancelMidFlightPort = {
    ...alreadyClaimedPort,
    async claimStageDispatch() {
      return { status: 'claimed', dispatchAllowed: true, attemptId: randomUUID() };
    },
    async settleAndCheckpointStage(inp) {
      return {
        ok: true,
        state: 'settled',
        claimState: 'settled_checkpointed',
        settledMicroUsd: inp.reportedMicroUsd ?? 100,
        disclosureAllowed: false,
        gateBlockedReason: 'run_cancelled',
      };
    },
  };
  const r6 = await executeV83DurableStage({
    port: cancelMidFlightPort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: true }),
    dispatchProvider: async () => ({
      outcome: 'settled',
      receiptId: 'gen-mid-cancel',
      inputTokens: 100,
      outputTokens: 50,
      httpStatus: 200,
      retryAfterSec: null,
      reportedMicroUsd: 150,
      servedModelRevision: 'qwen/qwen-2.5-72b-instruct',
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      servedProvider: 'DeepInfra',
      checkpointJson: { draft: 'suppressed' },
    }),
  });
  assert.equal(r6.outcome, 'settled_checkpointed');
  assert.equal(r6.disclosureAllowed, false);
  assert.equal(r6.reasonCode, 'run_cancelled');

  // Fault #9: Outbox start only triggers startWorkflow when claimOutboxStart succeeds
  let starts = 0;
  const losingWorkerPort = {
    ...alreadyClaimedPort,
    async claimOutboxStart() {
      return { claimed: false, reason: 'already_claimed' };
    },
  };
  const lost = await orchestrateV83OutboxStart({
    port: losingWorkerPort,
    runId,
    workerClaimToken: randomUUID(),
    deploymentEpoch: 1,
    startWorkflow: async () => {
      starts += 1;
      return { workflowRunId: 'wrun_never' };
    },
  });
  assert.equal(lost.started, false);
  assert.equal(lost.reason, 'already_claimed');
  assert.equal(starts, 0);

  // Finding #1: Billed provider call whose settlement RPC fails MUST classify as uncertain_quarantined (NEVER failed_unbilled)
  // AND raw multi-word Postgres error text must be sanitized to opaque reasonCode without throwing WorkflowPrivacyViolationError
  const failedSettlePort = {
    ...alreadyClaimedPort,
    async claimStageDispatch() {
      return { status: 'claimed', dispatchAllowed: true, attemptId: randomUUID() };
    },
    async settleAndCheckpointStage() {
      return {
        ok: false,
        disclosureAllowed: false,
        error: 'canceling statement due to lock timeout',
      };
    },
  };
  const rSettleFail = await executeV83DurableStage({
    port: failedSettlePort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: true }),
    dispatchProvider: async () => ({
      outcome: 'settled',
      receiptId: 'gen-billed-settle-fail',
      inputTokens: 100,
      outputTokens: 50,
      httpStatus: 200,
      retryAfterSec: null,
      reportedMicroUsd: 150,
      servedModelRevision: 'qwen/qwen-2.5-72b-instruct',
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      servedProvider: 'DeepInfra',
      checkpointJson: { ok: true },
    }),
  });
  assert.equal(rSettleFail.outcome, 'uncertain_quarantined');
  assert.equal(rSettleFail.disclosureAllowed, false);
  assert.equal(rSettleFail.reasonCode, 'settlement_persist_failed');

  // Finding #2: replay_checkpoint re-runs live authorizePreDisclosure and blocks disclosure if student revoked source
  const rReplayRevoked = await executeV83DurableStage({
    port: replayPort,
    stage: baseStage,
    authorizePreDisclosure: async () => ({ authorized: false, reason: 'document deleted by student' }),
    dispatchProvider: async () => {
      throw new Error('must not dispatch');
    },
  });
  assert.equal(rReplayRevoked.outcome, 'replay_checkpoint');
  assert.equal(rReplayRevoked.disclosureAllowed, false);
  assert.equal(rReplayRevoked.reasonCode, 'evidence_revoked');
});
