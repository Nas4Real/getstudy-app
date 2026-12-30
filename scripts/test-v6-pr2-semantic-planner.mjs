import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectMixedWorkspaceAndTutorPrompt,
  routeStudentChatIntent,
} from '../src/lib/ai/chat-intent-router.ts';
import { resolveTurnPlan } from '../src/lib/ai/turn-orchestrator.ts';
import {
  SEMANTIC_INTENT_PLAN_JSON_SCHEMA,
  buildMinimizedSemanticClassifierPrompt,
  dispatchSemanticIntentClassifier,
  isV6SemanticPlannerEnabled,
  parseAndValidateSemanticPlanProposal,
  reconcileSemanticProposalToTurnPlan,
  shouldInvokeSemanticPlanner,
} from '../src/lib/ai/semantic-intent-planner.ts';
import { runLiveSemanticIntentClassificationForAsk } from '../src/lib/ai/live-tutor.ts';
import { createExecutionEnvelope } from '../src/lib/ai/execution-envelope.ts';

function makeQualifiedEndpoint(overrides = {}) {
  return {
    endpointId: 'openrouter-gpt-6-luna-openai',
    provider: 'openai',
    modelRevision: 'openai/gpt-6-luna',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zdr_0d',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 500,
    maxRpm: 60,
    maxTpm: 120000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-02-01T00:00:00Z',
    capabilityProfile: {
      supportsStructuredOutputs: true,
      maxOutputTokens: 1200,
      omitTemperature: true,
    },
    ...overrides,
  };
}

test('v6 PR 2: multilingual paraphrases (FR/EN/AR/Darija), negations/hypotheticals, and mixed intents resolve accurately', () => {
  // 1. Multilingual schedule & overdue tasks (fixes smoke-02, smoke-03, smoke-05)
  assert.equal(routeStudentChatIntent('waqtech el 7essa el jeya ?').intent, 'workspace_read');
  assert.equal(routeStudentChatIntent('waqtech el 7essa el jeya ?').workspaceReadKind, 'schedule');
  assert.equal(routeStudentChatIntent('متى حصتي القادمة؟').intent, 'workspace_read');
  assert.equal(routeStudentChatIntent('متى حصتي القادمة؟').workspaceReadKind, 'schedule');
  assert.equal(routeStudentChatIntent('Quels devoirs sont en retard ?').intent, 'workspace_read');
  assert.equal(routeStudentChatIntent('Quels devoirs sont en retard ?').workspaceReadKind, 'tasks');

  // 2. Negations & hypotheticals NEVER route to workspace_action or workspace_workflow!
  for (const safePrompt of [
    'Explique comment supprimer une tâche',
    'Ne crée pas de tâche, explique-moi juste la méthode',
    "Don't create a flashcard, explain Gauss theorem",
    'What if I deleted my exam tomorrow?',
    'لا تضف مهمة، فقط اشرح لي الدرس',
  ]) {
    const r = routeStudentChatIntent(safePrompt);
    assert.notEqual(r.intent, 'workspace_action', `negated/hypothetical "${safePrompt}" must NOT trigger workspace_action`);
    assert.notEqual(r.intent, 'workspace_workflow', `negated/hypothetical "${safePrompt}" must NOT trigger workspace_workflow`);
  }

  // 3. Mixed workspace_read + tutor split (fixes smoke-06!)
  const split = detectMixedWorkspaceAndTutorPrompt("Quand est mon prochain cours et explique-moi la loi d'Ohm ?");
  assert.ok(split);
  assert.equal(split.workspaceReadKind, 'schedule');
  assert.match(split.tutorSubQuestion, /loi d'Ohm/i);

  const mixedPlan = resolveTurnPlan({
    question: "Quand est mon prochain cours et explique-moi la loi d'Ohm ?",
  });
  assert.equal(mixedPlan.intent, 'mixed');
  assert.equal(mixedPlan.workspaceReadKind, 'schedule');
  assert.ok(mixedPlan.operations.some((op) => op.kind === 'workspace_read'));
  assert.ok(mixedPlan.operations.some((op) => op.kind === 'tutor_generate'));
});

test('v6 PR 2: semantic planner is strictly selective, input-minimized, and rejects malformed/injected/duplicate-key JSON', () => {
  // Feature flag defaults to OFF
  assert.equal(isV6SemanticPlannerEnabled({}), false);
  assert.equal(isV6SemanticPlannerEnabled({ GETSTUDY_AI_V6_SEMANTIC_PLANNER_ENABLED: 'true' }), true);

  // Unambiguous fast paths skip classifier completely
  const hiPlan = resolveTurnPlan({ question: 'hi' });
  assert.equal(shouldInvokeSemanticPlanner(hiPlan, { question: 'hi' }), false);

  const simpleConcept = resolveTurnPlan({ question: "Explique la loi d'Ohm" });
  assert.equal(shouldInvokeSemanticPlanner(simpleConcept, { question: "Explique la loi d'Ohm" }), false);

  const explicitPage = resolveTurnPlan({ question: 'Explique la page 1' });
  assert.equal(shouldInvokeSemanticPlanner(explicitPage, { question: 'Explique la page 1' }), false);

  // Ambiguous multilingual/workspace phrasing that misses deterministic fast-paths invokes selective classifier
  const ambiguousPrompt = 'Tu peux vérifier si j’ai un examen ou des devoirs bientôt ?';
  const ambiguous = resolveTurnPlan({ question: ambiguousPrompt });
  assert.equal(shouldInvokeSemanticPlanner(ambiguous, { question: ambiguousPrompt }), true);

  // Input minimization: payload contains zero PDF passages, calendar rows, tasks, or history
  const minimized = buildMinimizedSemanticClassifierPrompt({
    userMessage: 'Peux-tu vérifier mes cours et me dire quoi faire ?',
    detectedLanguage: 'fr',
    lastFocusDomain: 'calendar',
    hasAvailableResource: true,
    availableResourceTitle: 'Chapitre 5 Les pointeurs',
    activeTopicRef: 'Pointeurs',
  });
  assert.ok(minimized.userText.length < 400);
  assert.equal(minimized.userText.includes('history'), false);

  // Valid proposal parses cleanly
  const validJson = JSON.stringify({
    intent: 'workspace_read',
    workspaceReadKind: 'schedule',
    workflowKind: null,
    evidencePolicy: 'none',
    referent: 'unspecified',
    temporalQueryKind: 'week',
    negatedOrHypothetical: false,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  const okRes = parseAndValidateSemanticPlanProposal(validJson);
  assert.equal(okRes.ok, true);

  // Reject unknown keys, duplicate keys, injected URLs/UUIDs/SQL, and oversized output
  assert.equal(
    parseAndValidateSemanticPlanProposal(
      JSON.stringify({ ...JSON.parse(validJson), ownerId: '1234' }),
    ).ok,
    false,
  );
  assert.equal(
    parseAndValidateSemanticPlanProposal(
      '{"intent":"teach","intent":"workspace_action","workspaceReadKind":null,"workflowKind":null,"evidencePolicy":"none","referent":"unspecified","temporalQueryKind":"unspecified","negatedOrHypothetical":false,"tutorSubQuestion":null,"clarificationKind":null}',
    ).ok,
    false,
  );
  assert.equal(
    parseAndValidateSemanticPlanProposal(
      JSON.stringify({
        ...JSON.parse(validJson),
        intent: 'mixed',
        tutorSubQuestion: 'SELECT * FROM auth.users https://evil.test',
      }),
    ).ok,
    false,
  );
  assert.equal(parseAndValidateSemanticPlanProposal('x'.repeat(2500)).ok, false);

  // Server reconciliation coerces negated workspace_action safely back to teach!
  const coerced = reconcileSemanticProposalToTurnPlan(ambiguous, {
    intent: 'workspace_action',
    workspaceReadKind: null,
    workflowKind: null,
    evidencePolicy: 'none',
    referent: 'unspecified',
    temporalQueryKind: 'unspecified',
    negatedOrHypothetical: true,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  assert.equal(coerced.intent, 'teach');
  assert.equal(coerced.legacyRouteIntent, 'course_tutor');
});

test('v6 PR 2: dispatchSemanticIntentClassifier enforces combined budget, deadline headroom, Fence 1, settlement, and uncertain fail-closed', async () => {
  const endpoint = makeQualifiedEndpoint();
  const baseContext = {
    userMessage: 'Tu peux voir mes cours ?',
    detectedLanguage: 'fr',
    lastFocusDomain: 'none',
    hasAvailableResource: false,
  };

  // 1. Insufficient combined budget skips WITHOUT reserving or calling provider!
  let reserveCalls = 0;
  let transportCalls = 0;
  const noopLedger = {
    reserve: async () => {
      reserveCalls += 1;
      return { attemptId: 'att-1', reservedMicroUsd: 100n };
    },
    claim: async () => ({ attemptId: 'att-1', state: 'sending' }),
    settle: async () => ({ attemptId: 'att-1', state: 'settled', settledMicroUsd: 50n }),
  };

  const budgetSkipped = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: noopLedger,
    transport: {
      sendChatCompletion: async () => {
        transportCalls += 1;
        return { kind: 'transport_error' };
      },
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-0001',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 500n,
    estimatedDownstreamTutorReserveMicroUsd: 1000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(budgetSkipped.status, 'skipped');
  assert.equal(budgetSkipped.reason, 'classifier_combined_budget_exceeded');
  assert.equal(reserveCalls, 0);
  assert.equal(transportCalls, 0);

  // 2. Timeout settles as uncertain AND flags uncertainFinancialState=true so caller blocks second paid leaf!
  const settledOutcomes = [];
  const timeoutLedger = {
    reserve: async () => ({ attemptId: 'att-timeout', reservedMicroUsd: 200n }),
    claim: async () => ({ attemptId: 'att-timeout', state: 'sending' }),
    settle: async (arg) => {
      settledOutcomes.push(arg.outcome);
      return { attemptId: 'att-timeout', state: 'uncertain_quarantined', settledMicroUsd: 0n };
    },
  };
  const timeoutRes = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: timeoutLedger,
    transport: { sendChatCompletion: async () => ({ kind: 'transport_error' }) },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-0002',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(timeoutRes.status, 'fallback_clarify');
  assert.equal(timeoutRes.uncertainFinancialState, true);
  assert.deepEqual(settledOutcomes, ['uncertain']);

  // 3. Successful classified response settles BEFORE validation and returns typed proposal
  const okLedgerEvents = [];
  const okLedger = {
    reserve: async (arg) => {
      okLedgerEvents.push(`reserve:${arg.idempotencyKey}`);
      return { attemptId: 'att-ok', reservedMicroUsd: 200n };
    },
    claim: async () => {
      okLedgerEvents.push('claim');
      return { attemptId: 'att-ok', state: 'sending' };
    },
    settle: async (arg) => {
      okLedgerEvents.push(`settle:${arg.outcome}`);
      return { attemptId: 'att-ok', state: 'settled', settledMicroUsd: 42n };
    },
  };
  const okRes = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: okLedger,
    transport: {
      sendChatCompletion: async () => ({
        kind: 'http_200',
        retryAfterSec: null,
        bodyText: JSON.stringify({
          id: 'gen-cls-1',
          model: 'openai/gpt-6-luna',
          usage: { prompt_tokens: 180, completion_tokens: 45, cost: 0.000042 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  intent: 'workspace_read',
                  workspaceReadKind: 'schedule',
                  workflowKind: null,
                  evidencePolicy: 'none',
                  referent: 'unspecified',
                  temporalQueryKind: 'next',
                  negatedOrHypothetical: false,
                  tutorSubQuestion: null,
                  clarificationKind: null,
                }),
              },
            },
          ],
        }),
      }),
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-0003',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => {
      okLedgerEvents.push('fence1');
      return { authorized: true };
    },
  });
  assert.equal(okRes.status, 'classified');
  assert.equal(okRes.proposal.intent, 'workspace_read');
  assert.equal(okRes.proposal.workspaceReadKind, 'schedule');
  assert.equal(okRes.settledMicroUsd, 42);
  // P0-3: Fence 1 MUST run BEFORE ledger.reserve()!
  assert.deepEqual(okLedgerEvents, [
    'fence1',
    'reserve:turn-idem-0003:intent_classifier',
    'claim',
    'settle:settled',
  ]);
});

test('v6 PR 2 review regressions: settlement errors, provider drift, transport throw, abort isolation, and config/posture gates', async () => {
  const endpoint = makeQualifiedEndpoint();
  const baseContext = {
    userMessage: 'Tu peux voir mes cours ?',
    detectedLanguage: 'fr',
    lastFocusDomain: 'none',
    hasAvailableResource: false,
  };

  // P0-1: Billed HTTP 200 whose ledger.settle fails MUST return uncertainFinancialState=true (never silent 0!)
  const settleFailBilled = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: {
      reserve: async () => ({ attemptId: 'att-sfb', reservedMicroUsd: 200n }),
      claim: async () => ({ attemptId: 'att-sfb', state: 'sending' }),
      settle: async () => ({ error: 'ledger_unavailable' }),
    },
    transport: {
      sendChatCompletion: async () => ({
        kind: 'http_200',
        retryAfterSec: null,
        bodyText: JSON.stringify({
          id: 'gen-cls-sfb',
          model: 'openai/gpt-6-luna',
          usage: { prompt_tokens: 180, completion_tokens: 45, cost: 0.000042 },
          choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
        }),
      }),
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-sfb',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(settleFailBilled.status, 'fallback_clarify');
  assert.equal(settleFailBilled.uncertainFinancialState, true);
  assert.match(settleFailBilled.reason, /^classifier_settlement_failed:/);

  // P0-1: Non-billed failure whose ledger.settle fails MUST ALSO return uncertainFinancialState=true!
  const settleFailUnbilled = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: {
      reserve: async () => ({ attemptId: 'att-sfu', reservedMicroUsd: 200n }),
      claim: async () => ({ attemptId: 'att-sfu', state: 'sending' }),
      settle: async () => ({ error: 'db_write_failed' }),
    },
    transport: {
      sendChatCompletion: async () => ({ kind: 'http_non_200', httpStatus: 503, retryAfterSec: null }),
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-sfu',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(settleFailUnbilled.status, 'fallback_clarify');
  assert.equal(settleFailUnbilled.uncertainFinancialState, true);

  // P0-3: Provider drift on HTTP 200 MUST be blocked after settlement
  const driftRes = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: {
      reserve: async () => ({ attemptId: 'att-drift', reservedMicroUsd: 200n }),
      claim: async () => ({ attemptId: 'att-drift', state: 'sending' }),
      settle: async () => ({ attemptId: 'att-drift', state: 'settled', settledMicroUsd: 35n }),
    },
    transport: {
      sendChatCompletion: async () => ({
        kind: 'http_200',
        retryAfterSec: null,
        bodyText: JSON.stringify({
          id: 'gen-cls-drift',
          model: 'openai/gpt-6-luna',
          provider: 'different-unapproved-provider',
          usage: { prompt_tokens: 180, completion_tokens: 45, cost: 0.000035 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  intent: 'workspace_read',
                  workspaceReadKind: 'schedule',
                  workflowKind: null,
                  evidencePolicy: 'none',
                  referent: 'unspecified',
                  temporalQueryKind: 'next',
                  negatedOrHypothetical: false,
                  tutorSubQuestion: null,
                  clarificationKind: null,
                }),
              },
            },
          ],
        }),
      }),
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-drift',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(driftRes.status, 'fallback_clarify');
  assert.equal(driftRes.reason, 'classifier_provider_drift_blocked');

  // P0-3: Thrown error inside transport MUST settle claimed attempt as uncertain (never leak orphan sending!)
  const thrownOutcomes = [];
  const thrownRes = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: {
      reserve: async () => ({ attemptId: 'att-throw', reservedMicroUsd: 200n }),
      claim: async () => ({ attemptId: 'att-throw', state: 'sending' }),
      settle: async (arg) => {
        thrownOutcomes.push(arg.outcome);
        return { attemptId: 'att-throw', state: 'uncertain_quarantined', settledMicroUsd: 0n };
      },
    },
    transport: {
      sendChatCompletion: async () => {
        throw new Error('ECONNRESET');
      },
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-throw',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(thrownRes.status, 'fallback_clarify');
  assert.equal(thrownRes.uncertainFinancialState, true);
  assert.deepEqual(thrownOutcomes, ['uncertain']);

  // P0-3: Client AbortSignal aborted AFTER claim MUST NOT abort the provider transport signal
  const clientAbort = new AbortController();
  let transportSignalAborted = false;
  const abortIsolatedRes = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: {
      reserve: async () => ({ attemptId: 'att-iso', reservedMicroUsd: 200n }),
      claim: async () => {
        clientAbort.abort();
        return { attemptId: 'att-iso', state: 'sending' };
      },
      settle: async () => ({ attemptId: 'att-iso', state: 'settled', settledMicroUsd: 25n }),
    },
    transport: {
      sendChatCompletion: async (req) => {
        transportSignalAborted = req.signal.aborted;
        return {
          kind: 'http_200',
          retryAfterSec: null,
          bodyText: JSON.stringify({
            id: 'gen-cls-iso',
            model: 'openai/gpt-6-luna',
            usage: { prompt_tokens: 180, completion_tokens: 45, cost: 0.000025 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    intent: 'chat',
                    workspaceReadKind: null,
                    workflowKind: null,
                    evidencePolicy: 'none',
                    referent: 'unspecified',
                    temporalQueryKind: 'unspecified',
                    negatedOrHypothetical: false,
                    tutorSubQuestion: null,
                    clarificationKind: null,
                  }),
                },
              },
            ],
          }),
        };
      },
    },
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-iso',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
    signal: clientAbort.signal,
  });
  assert.equal(transportSignalAborted, false);
  assert.equal(abortIsolatedRes.status, 'classified');

  // P0-3: Invalid origin, invalid apiKey, and expired endpoint fail closed without throwing or reserving
  let badReserveCount = 0;
  const badLedger = {
    reserve: async () => {
      badReserveCount += 1;
      return { attemptId: 'never', reservedMicroUsd: 0n };
    },
    claim: async () => ({ attemptId: 'never', state: 'sending' }),
    settle: async () => ({ attemptId: 'never', state: 'settled', settledMicroUsd: 0n }),
  };
  const badOrigin = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'http://evil.example.com',
    ledger: badLedger,
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-bad-origin',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(badOrigin.status, 'skipped');
  assert.equal(badOrigin.reason, 'classifier_invalid_origin');

  const badKey = await dispatchSemanticIntentClassifier({
    endpoint,
    apiKey: 'bad\r\nheader-injection',
    origin: 'https://openrouter.ai',
    ledger: badLedger,
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-bad-key',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(badKey.status, 'skipped');
  assert.equal(badKey.reason, 'classifier_invalid_api_key');

  const expiredEp = await dispatchSemanticIntentClassifier({
    endpoint: makeQualifiedEndpoint({ expiresAt: '2020-01-01T00:00:00Z' }),
    apiKey: 'sk-or-v1-testkey12345',
    origin: 'https://openrouter.ai',
    ledger: badLedger,
    userId: 'u-1',
    periodKey: '2026-12',
    parentIdempotencyKey: 'turn-idem-expired',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    remainingRouteBudgetMicroUsd: 50_000n,
    estimatedDownstreamTutorReserveMicroUsd: 5_000n,
    authorizeInputManifest: async () => ({ authorized: true }),
  });
  assert.equal(expiredEp.status, 'skipped');
  assert.equal(expiredEp.reason, 'classifier_endpoint_unapproved');
  assert.equal(badReserveCount, 0);

  // P0-2: runLiveSemanticIntentClassificationForAsk fails closed on CANARY undefined, accountPaused, lean profile
  const makeRoutingRpc = (overrides = {}) => ({
    rpc: async (fn) => {
      if (fn !== 'get_active_routing_state') return { data: null, error: { message: 'unexpected' } };
      return {
        data: {
          environment: 'production',
          generation: 6,
          configValid: true,
          reviewCurrent: true,
          releasePosture: 'CANARY',
          ...(overrides.canaryEligible !== undefined ? { canaryEligible: overrides.canaryEligible } : {}),
          activeProfile: overrides.activeProfile ?? 'affordable',
          configJson: {
            schemaVersion: 'ai-studio-config-v1',
            routing: {
              routineTutorEndpointId:
                overrides.routineTutorEndpointId !== undefined
                  ? overrides.routineTutorEndpointId
                  : 'openrouter-gpt-6-luna-openai',
              routineTutorBackupEndpointId: null,
              escalationTutorEndpointId: null,
              escalationTutorBackupEndpointId: null,
            },
            retrieval: {
              embeddingSpaceId: 'e5-small-v1',
              denseFallbackEnabled: true,
              rrfK: 60,
              maxEvidenceSpans: 6,
            },
            prompts: {
              courseExplainerVersion: 'v2',
            },
            skills: {
              enabledBuiltins: ['course_explainer_v1', 'general_tutor_v1'],
            },
            cachePolicy: {
              privateResponseCacheEnabled: false,
              retrievalEpochCacheEnabled: false,
            },
            deferredCapabilities: {
              accountWritesEnabled: false,
              deepRouteEnabled: false,
              visualRouteEnabled: false,
              voiceEnabled: false,
              memoryEnabled: false,
            },
            v83Policy: {
              activeProfile: overrides.publishedProfile ?? 'affordable',
              highRigorEnabled: false,
              advancedMathEnabled: false,
              scientificCriticEnabled: false,
              visualDiagramEnabled: false,
              sandboxComputeEnabled: false,
            },
          },
          emergencyControls: {
            globalAiDisabled: false,
            externalInferenceDisabled: false,
            ingestionDisabled: false,
          },
          budget: {
            periodKey: '2026-12',
            accountPaused: overrides.accountPaused ?? false,
            policyConfigured: true,
            remainingBudgetMicroUsd: overrides.remainingBudget ?? '50000',
          },
          primaryEndpoint: makeQualifiedEndpoint(),
        },
        error: null,
      };
    },
  });

  const liveEnv = {
    GETSTUDY_AI_V6_SEMANTIC_PLANNER_ENABLED: 'true',
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key_value',
    OPENROUTER_API_KEY: 'sk-or-v1-testkey12345',
    GETSTUDY_AI_ENVIRONMENT: 'production',
    GETSTUDY_AI_RELEASE_POSTURE: 'CANARY',
  };

  const canaryUndefined = await runLiveSemanticIntentClassificationForAsk({
    userId: 'u-1',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    authorizeInputManifest: async () => ({ authorized: true }),
    env: liveEnv,
    serviceRpcClient: makeRoutingRpc({ canaryEligible: undefined }),
  });
  assert.equal(canaryUndefined.status, 'skipped');
  assert.equal(canaryUndefined.reason, 'semantic_planner_posture_blocked');

  const pausedAccount = await runLiveSemanticIntentClassificationForAsk({
    userId: 'u-1',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    authorizeInputManifest: async () => ({ authorized: true }),
    env: liveEnv,
    serviceRpcClient: makeRoutingRpc({ canaryEligible: true, accountPaused: true }),
  });
  assert.equal(pausedAccount.status, 'skipped');
  assert.equal(pausedAccount.reason, 'semantic_planner_routing_unavailable_or_disabled');

  const leanPublished = await runLiveSemanticIntentClassificationForAsk({
    userId: 'u-1',
    context: baseContext,
    executionEnvelope: createExecutionEnvelope({ requestStartedAtMs: performance.now(), hardCeilingMs: 26_000 }),
    authorizeInputManifest: async () => ({ authorized: true }),
    env: liveEnv,
    serviceRpcClient: makeRoutingRpc({ canaryEligible: true, publishedProfile: 'lean' }),
  });
  assert.equal(leanPublished.status, 'skipped');
  assert.equal(leanPublished.reason, 'semantic_planner_routing_unavailable_or_disabled');
});

test('v6 PR 2 review regressions: P1-7 multilingual workspace reads/mixed splits, P2-8 reconciliation, P2-9 strict schema', () => {
  // P1-7: Non-pedagogical interrogatives for schedule & tasks MUST route to workspace_read!
  for (const [prompt, expectedKind] of [
    ['What is my next class?', 'schedule'],
    ["Qu'est-ce que j'ai demain ?", 'schedule'],
    ['ما هي المهام المتأخرة؟', 'tasks'],
  ]) {
    const routed = routeStudentChatIntent(prompt);
    assert.equal(routed.intent, 'workspace_read', `"${prompt}" must route to workspace_read`);
    assert.equal(routed.workspaceReadKind, expectedKind, `"${prompt}" kind must be ${expectedKind}`);
  }

  // P1-7: Accented & English mixed prompts MUST split cleanly!
  const mixedCases = [
    ["What is my next class and explain Ohm's law?", 'schedule', /Ohm/i],
    ['Quels sont mes examens et résume-moi les intégrales ?', 'exams', /intégrales/i],
    ['What are my tasks today and summarize chapter 2?', 'tasks', /chapter 2/i],
  ];
  for (const [prompt, kind, tutorRe] of mixedCases) {
    const split = detectMixedWorkspaceAndTutorPrompt(prompt);
    assert.ok(split, `expected mixed split for "${prompt}"`);
    assert.equal(split.workspaceReadKind, kind);
    assert.match(split.tutorSubQuestion, tutorRe);
  }

  // P2-9: Mid-sentence Arabic & French negations never trigger workspace_action/workflow
  for (const safePrompt of [
    'من فضلك لا تضف مهمة، اشرح فقط',
    'Ne mets pas de rappel, explique simplement',
  ]) {
    const r = routeStudentChatIntent(safePrompt);
    assert.notEqual(r.intent, 'workspace_action');
    assert.notEqual(r.intent, 'workspace_workflow');
  }

  // P2-8: Explicit chat handling, incomplete proposals fail closed to clarify, exact_extract -> passage_lookup
  const basePlan = resolveTurnPlan({ question: 'Peux-tu vérifier ça ?' });
  const chatPlan = reconcileSemanticProposalToTurnPlan(basePlan, {
    intent: 'chat',
    workspaceReadKind: null,
    workflowKind: null,
    evidencePolicy: 'none',
    referent: 'unspecified',
    temporalQueryKind: 'unspecified',
    negatedOrHypothetical: false,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  assert.equal(chatPlan.intent, 'chat');
  assert.equal(chatPlan.legacyRouteIntent, 'greeting');

  const incompleteRead = reconcileSemanticProposalToTurnPlan(basePlan, {
    intent: 'workspace_read',
    workspaceReadKind: null,
    workflowKind: null,
    evidencePolicy: 'none',
    referent: 'unspecified',
    temporalQueryKind: 'unspecified',
    negatedOrHypothetical: false,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  assert.equal(incompleteRead.intent, 'clarify');

  const incompleteMixed = reconcileSemanticProposalToTurnPlan(basePlan, {
    intent: 'mixed',
    workspaceReadKind: 'schedule',
    workflowKind: null,
    evidencePolicy: 'none',
    referent: 'unspecified',
    temporalQueryKind: 'unspecified',
    negatedOrHypothetical: false,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  assert.equal(incompleteMixed.intent, 'clarify');

  const extractPlan = reconcileSemanticProposalToTurnPlan(basePlan, {
    intent: 'teach',
    workspaceReadKind: null,
    workflowKind: null,
    evidencePolicy: 'exact_extract',
    referent: 'explicit_page',
    temporalQueryKind: 'unspecified',
    negatedOrHypothetical: false,
    tutorSubQuestion: null,
    clarificationKind: null,
  });
  assert.equal(extractPlan.legacyRouteIntent, 'passage_lookup');

  // P2-9: Strict JSON Schema uses anyOf for nullable fields (no array type syntax)
  const props = SEMANTIC_INTENT_PLAN_JSON_SCHEMA.properties;
  assert.ok(Array.isArray(props.workspaceReadKind.anyOf));
  assert.ok(Array.isArray(props.tutorSubQuestion.anyOf));
});
