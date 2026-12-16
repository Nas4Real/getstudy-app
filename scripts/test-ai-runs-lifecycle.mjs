import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RUN_EVENTS,
  V83_NON_TERMINAL_RUN_STATES,
  V83_TERMINAL_RUN_STATES,
  assertLeaseFencedCommit,
  evaluateSafeRunCancellation,
  isNonTerminalRunState,
  isTerminalRunState,
  validateRunStateTransition,
} from '../src/lib/ai/events.ts';
import { handleEvidence } from '../src/lib/ai/evidence.ts';
import { buildDefaultV83FeatureGraph } from '../src/lib/ai/policy-compiler.ts';
import { computeStudioConfigDigest, createDefaultStudioV83Draft } from '../src/lib/ai/prompt-registry.ts';
import { V83_CANDIDATE_MODEL_TEMPLATES } from '../src/lib/ai/studio-models.ts';
import { resolveOperationExecutionPlan } from '../src/lib/ai/model-router.ts';
import { processClaimedRun } from './ai-run-worker.mjs';

function makeMockSupabase({ user = { id: '11111111-1111-4111-8111-111111111111', is_anonymous: false }, rpcImpl }) {
  return async () => ({
    auth: {
      async getUser() {
        if (!user) return { data: { user: null }, error: { name: 'AuthSessionMissingError', status: 401 } };
        return { data: { user }, error: null };
      },
    },
    rpc(name, args) {
      const resultPromise = Promise.resolve(rpcImpl(name, args));
      const chain = {
        abortSignal() {
          return chain;
        },
        throwOnError() {
          return resultPromise.then((data) => ({ data, error: null }));
        },
      };
      return chain;
    },
  });
}

test('T5.1: full V8.3 run state machine enforces valid transitions, terminal immutability & lease-fenced commits', () => {
  assert.equal(V83_NON_TERMINAL_RUN_STATES.length, 4);
  assert.equal(V83_TERMINAL_RUN_STATES.length, 7);
  assert.ok(MAX_RUN_EVENTS >= 32);

  for (const s of ['accepted', 'queued', 'running', 'checking']) {
    assert.equal(isNonTerminalRunState(s), true);
    assert.equal(isTerminalRunState(s), false);
  }
  for (const s of ['completed', 'complete', 'partial', 'clarify', 'unsupported', 'failed', 'cancelled']) {
    assert.equal(isTerminalRunState(s), true);
    assert.equal(isNonTerminalRunState(s), false);
    assert.equal(validateRunStateTransition(s, 'running').ok, false, `terminal ${s} must be immutable`);
  }

  // Valid V8.3 multi-stage trajectory: accepted -> queued -> running -> checking -> running (repair) -> checking -> complete
  assert.equal(validateRunStateTransition('accepted', 'queued').ok, true);
  assert.equal(validateRunStateTransition('queued', 'running').ok, true);
  assert.equal(validateRunStateTransition('running', 'checking').ok, true);
  assert.equal(validateRunStateTransition('checking', 'running').ok, true);
  assert.equal(validateRunStateTransition('checking', 'complete').ok, true);
  assert.equal(validateRunStateTransition('queued', 'complete').ok, false, 'queued cannot skip running');

  const validCommit = {
    currentState: 'checking',
    nextState: 'complete',
    activeLeaseToken: 2,
    workerLeaseToken: 2,
    leaseExpired: false,
    sessionLive: true,
    sourceCurrent: true,
    privacyEpochCurrent: true,
  };
  assert.equal(assertLeaseFencedCommit(validCommit).allowed, true);
  assert.equal(assertLeaseFencedCommit({ ...validCommit, workerLeaseToken: 1 }).reason, 'stale_lease_token');
  assert.equal(assertLeaseFencedCommit({ ...validCommit, leaseExpired: true }).reason, 'lease_expired');
  assert.equal(assertLeaseFencedCommit({ ...validCommit, sessionLive: false }).reason, 'session_revoked');
  assert.equal(assertLeaseFencedCommit({ ...validCommit, sourceCurrent: false }).reason, 'source_retired');
  assert.equal(assertLeaseFencedCommit({ ...validCommit, privacyEpochCurrent: false }).reason, 'privacy_epoch_revoked');
  assert.equal(assertLeaseFencedCommit({ ...validCommit, currentState: 'complete' }).reason, 'terminal_state_immutable');

  // Safe cancel stops unstarted queued stages while strictly preserving settled receipts & uncertain holds
  const cancelActive = evaluateSafeRunCancellation({
    currentState: 'running',
    queuedStageIds: ['stage-critic-v2', 'stage-repair'],
    settledAttemptIds: ['att-solver-1'],
    uncertainAttemptIds: ['att-solver-2-uncertain'],
  });
  assert.equal(cancelActive.nextState, 'cancelled');
  assert.equal(cancelActive.alreadyTerminal, false);
  assert.deepEqual(cancelActive.cancelledQueuedStageIds, ['stage-critic-v2', 'stage-repair']);
  assert.deepEqual(cancelActive.preservedSettledAttemptIds, ['att-solver-1']);
  assert.deepEqual(cancelActive.retainedUncertainAttemptIds, ['att-solver-2-uncertain']);

  const cancelDone = evaluateSafeRunCancellation({
    currentState: 'complete',
    queuedStageIds: [],
    settledAttemptIds: ['att-solver-1', 'att-critic-1'],
    uncertainAttemptIds: [],
  });
  assert.equal(cancelDone.nextState, 'complete');
  assert.equal(cancelDone.alreadyTerminal, true);
});

test('T5.1: handleEvidence (http.ts/evidence.ts) enforces origin, auth, idempotent 202/200/409/429 & safe cancel directly', async (t) => {
  const prevOrigin = process.env.GETSTUDY_AI_FIXTURE_ORIGIN;
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevVercel = process.env.VERCEL;
  process.env.GETSTUDY_AI_FIXTURE_ORIGIN = 'http://127.0.0.1:3100';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:55421';
  delete process.env.VERCEL;
  t.after(() => {
    if (prevOrigin === undefined) delete process.env.GETSTUDY_AI_FIXTURE_ORIGIN;
    else process.env.GETSTUDY_AI_FIXTURE_ORIGIN = prevOrigin;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
  });

  const validBody = JSON.stringify({
    clientRequestId: 'aa45902b-c205-4666-bef8-dfcff0f17b33',
    documentId: 'bf9e7c50-e729-4905-a7ab-b036cc41b790',
    sourceVersion: 'd4b01c83-e2cd-426f-a831-542a99ce09da',
    message: 'Exercice 12',
  });
  const baseHeaders = {
    host: '127.0.0.1:3100',
    origin: 'http://127.0.0.1:3100',
    'content-type': 'application/json',
    prefer: 'respond-async',
  };

  // 1. Cross-site origin rejected 403 before touching Supabase
  const badOriginRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs', {
      method: 'POST',
      headers: { ...baseHeaders, origin: 'https://evil.example' },
      body: validBody,
    }),
    { kind: 'run' },
    makeMockSupabase({ rpcImpl: () => { throw new Error('must not call rpc'); } }),
  );
  assert.equal(badOriginRes.status, 403);

  // 2. Anonymous / unauthenticated user rejected 401
  const anonRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs', {
      method: 'POST',
      headers: baseHeaders,
      body: validBody,
    }),
    { kind: 'run' },
    makeMockSupabase({ user: { id: '11111111-1111-4111-8111-111111111111', is_anonymous: true }, rpcImpl: () => null }),
  );
  assert.equal(anonRes.status, 401);

  // 3. Async enqueue returning V8.3 `checking` or `accepted` state yields HTTP 202
  const calls = [];
  const acceptedRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs', {
      method: 'POST',
      headers: baseHeaders,
      body: validBody,
    }),
    { kind: 'run' },
    makeMockSupabase({
      rpcImpl: (name, args) => {
        calls.push({ name, args });
        return { runId: '77777777-7777-4777-8777-777777777777', state: 'checking' };
      },
    }),
  );
  assert.equal(acceptedRes.status, 202);
  assert.equal(calls[0].name, 'course_ai_enqueue');

  // 4. Payload conflict returns 409; rate_limited returns 429 with Retry-After
  const conflictRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs', {
      method: 'POST',
      headers: baseHeaders,
      body: validBody,
    }),
    { kind: 'run' },
    makeMockSupabase({ rpcImpl: () => ({ error: 'conflict' }) }),
  );
  assert.equal(conflictRes.status, 409);

  const rlRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs', {
      method: 'POST',
      headers: baseHeaders,
      body: validBody,
    }),
    { kind: 'run' },
    makeMockSupabase({ rpcImpl: () => ({ error: 'rate_limited', retryAfter: 17 }) }),
  );
  assert.equal(rlRes.status, 429);
  assert.equal(rlRes.headers.get('retry-after'), '17');

  // 5. Cancel calls `course_ai_cancel` and rejects invalid UUID with 404
  const cancelRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs/77777777-7777-4777-8777-777777777777/cancel', {
      method: 'POST',
      headers: { host: '127.0.0.1:3100', origin: 'http://127.0.0.1:3100' },
    }),
    { kind: 'cancel', id: '77777777-7777-4777-8777-777777777777' },
    makeMockSupabase({ rpcImpl: (name) => (name === 'course_ai_cancel' ? { state: 'cancelled' } : null) }),
  );
  assert.equal(cancelRes.status, 200);
  assert.equal((await cancelRes.json()).state, 'cancelled');

  const badIdRes = await handleEvidence(
    new Request('http://127.0.0.1:3100/api/assistant/runs/not-a-uuid', {
      method: 'GET',
      headers: { host: '127.0.0.1:3100' },
    }),
    { kind: 'snapshot', id: 'not-a-uuid' },
    makeMockSupabase({ rpcImpl: () => null }),
  );
  assert.equal(badIdRes.status, 404);
});

test('S4-R3-N1 polish: explicit null verify.v2 endpointId in profileOverrides denies independent_critic_endpoint_missing', () => {
  const baseGraph = buildDefaultV83FeatureGraph();
  const qualifiedGraph = Object.fromEntries(
    Object.entries(baseGraph).map(([k, v]) => [
      k,
      v.implementationStatus === 'implemented' ? { ...v, qualification: 'qualified' } : v,
    ]),
  );
  const endpoints = new Map();
  for (const tpl of V83_CANDIDATE_MODEL_TEMPLATES) {
    if (tpl.qualification === 'pilot_only') {
      endpoints.set(tpl.endpointId, { ...tpl, privateDataApproved: true, qualification: 'qualified' });
    }
  }
  const base = createDefaultStudioV83Draft('custom');
  const cfg = {
    ...base,
    operations: {
      ...base.operations,
      'study.solve': { ...base.operations['study.solve'], endpointId: 'openrouter-qwen4-35b-a3b-deepinfra' },
      'verify.v2': { ...base.operations['verify.v2'], endpointId: 'openrouter-deepseek-v4-1-flash-together' },
    },
    profileOverrides: {
      custom: {
        'verify.v2': { endpointId: null },
      },
    },
  };
  const plan = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    requestedProfile: 'custom',
    publishedConfig: cfg,
    approvedEvaluationDigest: computeStudioConfigDigest(cfg),
    featureGraph: qualifiedGraph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: '2026-12-16T12:00:00Z',
  });
  assert.equal(plan.admitted, false);
  assert.equal(plan.reasonCode, 'independent_critic_endpoint_missing');
});

test('T6.1: ai-run-worker processClaimedRun fences stale leases, skips ack on crash/loss & acks only after atomic commit', async () => {
  const makeDb = (claimResult, finishResult) => ({
    rpc(name, args) {
      return {
        async throwOnError() {
          if (name === 'course_ai_claim_run') return { data: claimResult, error: null };
          if (name === 'course_ai_finish_run') return { data: finishResult(args), error: null };
          throw new Error(`unexpected rpc ${name}`);
        },
      };
    },
  });

  // 1. Clean commit invokes ack ONLY after DB returns done=true
  let acked = 0;
  const ok = await processClaimedRun(
    makeDb({ runId: 'run-1', attempt: 1, state: 'running' }, () => true),
    { ack: async () => { acked += 1; } },
  );
  assert.equal(ok.state, 'completed');
  assert.equal(ok.acked, true);
  assert.equal(acked, 1);

  // 2. Stale lease (finish returns false because attempt 2 reclaimed it) -> NEVER calls ack, zero duplicate publish
  let staleAcked = 0;
  const stale = await processClaimedRun(
    makeDb({ runId: 'run-1', attempt: 1, state: 'running' }, () => false),
    { ack: async () => { staleAcked += 1; } },
  );
  assert.equal(stale.state, 'not_published');
  assert.equal(stale.acked, false);
  assert.equal(staleAcked, 0);

  // 3. Crash before commit throws cleanly before calling finish or ack
  let crashFinishCalls = 0;
  let crashAcked = 0;
  await assert.rejects(
    processClaimedRun(
      makeDb({ runId: 'run-2', attempt: 1, state: 'running' }, () => { crashFinishCalls += 1; return true; }),
      {
        beforeCommit: async () => { throw new Error('worker_crash_before_commit'); },
        ack: async () => { crashAcked += 1; },
      },
    ),
    /worker_crash_before_commit/,
  );
  assert.equal(crashFinishCalls, 0);
  assert.equal(crashAcked, 0);
});
