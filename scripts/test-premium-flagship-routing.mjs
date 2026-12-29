import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import {
  GatewayPolicyError,
  PREMIUM_STANDARD_HARD_SECONDS,
  PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD,
  validateRouteEnvelope,
} from '../src/lib/ai/gateway-policy.ts';
import { buildOpenRouterTutorRequest } from '../src/lib/ai/gateway/protocol.ts';
import {
  TUTOR_ANSWER_STRICT_SCHEMA_TOKENS,
  defaultRoutineReasoningControl,
  doesEndpointOmitTemperature,
  estimateStrictSchemaOverheadTokens,
  isStructuredOutputQualified,
} from '../src/lib/ai/gateway/structured-schema.ts';
import { OpenRouterGatewayError } from '../src/lib/ai/gateway/types.ts';
import { runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
import { compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = new Date('2026-12-29T12:00:00Z');
const PERIOD = '2026-12';

const FLAGSHIP_PRIMARY = {
  endpointId: 'openrouter-claude-sonnet-5-6-google',
  provider: 'Google',
  modelRevision: 'anthropic/claude-sonnet-5.6',
  modality: 'text',
  capabilityClass: 'routine_tutor',
  region: 'eu-west',
  retentionPolicy: 'zero_data_retention',
  zdrEnforced: true,
  allowDataCollection: false,
  privateDataApproved: true,
  inputNanoUsdPerToken: 2000,
  outputNanoUsdPerToken: 10000,
  maxRpm: 60,
  maxTpm: 80000,
  maxConcurrency: 4,
  approvalStatus: 'approved',
  expiresAt: '2027-06-01T00:00:00Z',
};

const FLAGSHIP_BACKUP = {
  endpointId: 'openrouter-gpt-5-4-openai',
  provider: 'OpenAI',
  modelRevision: 'openai/gpt-5.4',
  modality: 'text',
  capabilityClass: 'routine_tutor',
  region: 'eu-west',
  retentionPolicy: 'zero_data_retention',
  zdrEnforced: true,
  allowDataCollection: false,
  privateDataApproved: true,
  inputNanoUsdPerToken: 2500,
  outputNanoUsdPerToken: 15000,
  maxRpm: 60,
  maxTpm: 80000,
  maxConcurrency: 4,
  approvalStatus: 'approved',
  expiresAt: '2027-06-01T00:00:00Z',
};

const STANDARD_GPT4O_MINI = {
  ...FLAGSHIP_BACKUP,
  endpointId: 'openrouter-gpt-4o-mini-openai',
  modelRevision: 'openai/gpt-4o-mini-2024-07-18',
  inputNanoUsdPerToken: 150,
  outputNanoUsdPerToken: 600,
};

function makeSpan() {
  const quote = 'Un pointeur est une variable qui stocke une adresse memoire.';
  return {
    id: 'span-ptr-1',
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: '22222222-2222-4222-8222-222222222222',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha(quote),
  };
}

function makeConfig(v83Policy) {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: FLAGSHIP_PRIMARY.endpointId,
      routineTutorBackupEndpointId: FLAGSHIP_BACKUP.endpointId,
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: true,
      rrfK: 60,
      maxEvidenceSpans: 6,
    },
    prompts: {
      courseExplainerVersion: '1.2.0',
    },
    skills: {
      enabledBuiltins: ['course_explainer_v1', 'general_tutor_v1'],
    },
    cachePolicy: {
      privateResponseCacheEnabled: false,
      retrievalEpochCacheEnabled: true,
    },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
    ...(v83Policy !== undefined ? { v83Policy } : {}),
  };
}

function makeMemoryLedger() {
  let seq = 0;
  const reserves = [];
  return {
    reserves,
    async reserve(input) {
      seq += 1;
      reserves.push(input);
      return {
        attemptId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
        reservedMicroUsd: input.reservedMicroUsd,
      };
    },
    async claim(attemptId) {
      return { attemptId, state: 'sending' };
    },
    async settle(input) {
      const backupAuthorized =
        input.outcome === 'failed_unbilled' &&
        [404, 502, 503].includes(input.httpStatus) &&
        input.retryAfterSec === null;
      return {
        attemptId: input.attemptId,
        state: input.outcome === 'uncertain' ? 'uncertain_quarantined' : input.outcome,
        settledMicroUsd: input.outcome === 'settled' ? 8_000n : 0n,
        backupAuthorized,
      };
    },
  };
}

function makeRoutingState(configJson, primaryEndpoint = FLAGSHIP_PRIMARY, backupEndpoint = FLAGSHIP_BACKUP) {
  return {
    environment: 'local',
    generation: 3,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'c'.repeat(64),
    configJson,
    reviewCurrent: true,
    configValid: true,
    releasePosture: 'GO',
    canaryEligible: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint,
    backupEndpoint,
    budget: {
      periodKey: PERIOD,
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 500_000n,
    },
  };
}

async function withMockOpenRouter(handler, fn) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await handler(req, body, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    return await fn(origin);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('structured output, temperature omission, and bounded reasoning defaults are strictly provider-pair pinned', () => {
  assert.equal(isStructuredOutputQualified(FLAGSHIP_PRIMARY), true);
  assert.equal(doesEndpointOmitTemperature(FLAGSHIP_PRIMARY), true);
  assert.deepEqual(defaultRoutineReasoningControl(FLAGSHIP_PRIMARY), { effort: 'low' });
  assert.equal(
    estimateStrictSchemaOverheadTokens(FLAGSHIP_PRIMARY),
    TUTOR_ANSWER_STRICT_SCHEMA_TOKENS + 2000,
  );

  assert.equal(isStructuredOutputQualified(FLAGSHIP_BACKUP), true);
  assert.equal(doesEndpointOmitTemperature(FLAGSHIP_BACKUP), true);
  assert.deepEqual(defaultRoutineReasoningControl(FLAGSHIP_BACKUP), { effort: 'low' });
  assert.equal(estimateStrictSchemaOverheadTokens(FLAGSHIP_BACKUP), TUTOR_ANSWER_STRICT_SCHEMA_TOKENS);

  assert.equal(isStructuredOutputQualified(STANDARD_GPT4O_MINI), true);
  assert.equal(doesEndpointOmitTemperature(STANDARD_GPT4O_MINI), false);
  assert.equal(defaultRoutineReasoningControl(STANDARD_GPT4O_MINI), undefined);
  assert.equal(estimateStrictSchemaOverheadTokens(STANDARD_GPT4O_MINI), TUTOR_ANSWER_STRICT_SCHEMA_TOKENS);

  const wrongProvider = { ...FLAGSHIP_PRIMARY, provider: 'Anthropic' };
  assert.equal(isStructuredOutputQualified(wrongProvider), false);
  assert.equal(doesEndpointOmitTemperature(wrongProvider), false);
  assert.equal(defaultRoutineReasoningControl(wrongProvider), undefined);
  assert.equal(estimateStrictSchemaOverheadTokens(wrongProvider), TUTOR_ANSWER_STRICT_SCHEMA_TOKENS);
});

test('buildOpenRouterTutorRequest omits temperature and preserves strict ZDR + json_schema for flagship pairs', () => {
  const span = makeSpan();
  const compiledPrompt = compileTutorPrompt({
    question: 'Explique les pointeurs.',
    skillId: 'course_explainer_v1',
    groundingMode: 'course_grounded',
    evidence: [span],
    preferences: {
      language: 'fr',
      style: 'step_by_step',
      depth: 'standard',
      courseFirst: true,
    },
    maxTotalChars: 12000,
  });

  const claudeReq = buildOpenRouterTutorRequest({
    endpoint: FLAGSHIP_PRIMARY,
    compiledPrompt,
    maxOutputTokens: 2800,
    temperature: 0.1,
    useStrictSchema: true,
    now: NOW,
  });
  assert.equal('temperature' in claudeReq.body, false);
  assert.equal(claudeReq.body.max_tokens, 2800);
  assert.deepEqual(claudeReq.body.reasoning, { effort: 'low' });
  assert.equal(claudeReq.body.response_format.type, 'json_schema');
  assert.equal(claudeReq.body.response_format.json_schema.strict, true);
  assert.deepEqual(claudeReq.body.provider, {
    order: ['Google'],
    only: ['Google'],
    allow_fallbacks: false,
    data_collection: 'deny',
    zdr: true,
    require_parameters: true,
  });

  const gptReq = buildOpenRouterTutorRequest({
    endpoint: FLAGSHIP_BACKUP,
    compiledPrompt,
    maxOutputTokens: 2800,
    temperature: 0.1,
    useStrictSchema: true,
    now: NOW,
  });
  assert.equal('temperature' in gptReq.body, false);
  assert.equal(gptReq.body.max_tokens, 2800);
  assert.deepEqual(gptReq.body.reasoning, { effort: 'low' });
  assert.equal(gptReq.body.response_format.type, 'json_schema');
  assert.equal(gptReq.body.provider.only[0], 'OpenAI');
  assert.equal(gptReq.body.provider.require_parameters, true);

  const standardReq = buildOpenRouterTutorRequest({
    endpoint: STANDARD_GPT4O_MINI,
    compiledPrompt,
    maxOutputTokens: 1150,
    temperature: 0.1,
    useStrictSchema: true,
    now: NOW,
  });
  assert.equal(standardReq.body.temperature, 0.1);
  assert.equal('reasoning' in standardReq.body, false);
  assert.throws(
    () =>
      buildOpenRouterTutorRequest({
        endpoint: STANDARD_GPT4O_MINI,
        compiledPrompt,
        maxOutputTokens: 2800,
        temperature: 0.1,
        useStrictSchema: true,
        now: NOW,
      }),
    OpenRouterGatewayError,
  );
});

test('validateRouteEnvelope enforces 3000n/15s by default and strictly bounds premium standard overrides to 60,000n/26s', () => {
  const baseUsage = {
    elapsedSeconds: 1,
    plansPerRound: [1],
    newSubquestions: 0,
    remoteAttempts: 1,
    reservedMicroUsd: 3000n,
  };
  assert.deepEqual(validateRouteEnvelope('standard', baseUsage), { ok: true });
  assert.deepEqual(validateRouteEnvelope('standard', { ...baseUsage, reservedMicroUsd: 3001n }), {
    ok: false,
    reason: 'route_cost_cap_exceeded',
  });
  assert.deepEqual(validateRouteEnvelope('standard', { ...baseUsage, elapsedSeconds: 16 }), {
    ok: false,
    reason: 'hard_deadline_exceeded',
  });

  assert.deepEqual(
    validateRouteEnvelope(
      'standard',
      { ...baseUsage, reservedMicroUsd: 49_500n, elapsedSeconds: 20 },
      {
        maxReservedMicroUsdOverride: PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD,
        hardSecondsOverride: PREMIUM_STANDARD_HARD_SECONDS,
      },
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateRouteEnvelope(
      'standard',
      { ...baseUsage, reservedMicroUsd: 60_000n, elapsedSeconds: 26 },
      {
        maxReservedMicroUsdOverride: PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD,
        hardSecondsOverride: PREMIUM_STANDARD_HARD_SECONDS,
      },
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateRouteEnvelope(
      'standard',
      { ...baseUsage, reservedMicroUsd: 60_001n },
      { maxReservedMicroUsdOverride: PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD },
    ),
    { ok: false, reason: 'route_cost_cap_exceeded' },
  );
  assert.deepEqual(
    validateRouteEnvelope(
      'standard',
      { ...baseUsage, elapsedSeconds: 27 },
      { hardSecondsOverride: PREMIUM_STANDARD_HARD_SECONDS },
    ),
    { ok: false, reason: 'hard_deadline_exceeded' },
  );

  assert.throws(
    () => validateRouteEnvelope('standard', baseUsage, { maxReservedMicroUsdOverride: 60_001n }),
    GatewayPolicyError,
  );
  assert.throws(
    () => validateRouteEnvelope('standard', baseUsage, { hardSecondsOverride: 27 }),
    GatewayPolicyError,
  );
  assert.throws(
    () => validateRouteEnvelope('standard', baseUsage, { hardSecondsOverride: 14 }),
    GatewayPolicyError,
  );
  assert.throws(
    () => validateRouteEnvelope('standard', baseUsage, { hardSecondsOverride: 20.5 }),
    GatewayPolicyError,
  );
  assert.throws(
    () =>
      validateRouteEnvelope(
        'discovery',
        { ...baseUsage, reservedMicroUsd: 2000n },
        { hardSecondsOverride: PREMIUM_STANDARD_HARD_SECONDS },
      ),
    GatewayPolicyError,
  );
  assert.throws(
    () => validateRouteEnvelope('standard', baseUsage, { maxReservedMicroUsdOverride: 2999n }),
    GatewayPolicyError,
  );
  assert.throws(
    () =>
      validateRouteEnvelope(
        'discovery',
        { ...baseUsage, reservedMicroUsd: 2000n },
        { maxReservedMicroUsdOverride: PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD },
      ),
    GatewayPolicyError,
  );
});

test('executeRoutedTutorTurn gates flagship reserve ceiling strictly on v83Policy.activeProfile === premium', async () => {
  const span = makeSpan();
  let calls = 0;

  await withMockOpenRouter(
    (_req, _body, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'gen-unexpected' }));
    },
    async (origin) => {
      for (const config of [makeConfig(undefined), makeConfig({ activeProfile: 'affordable' })]) {
        const res = await executeRoutedTutorTurn({
          question: 'Explique la premiere page.',
          route: 'standard',
          routingState: makeRoutingState(config),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-or-test-key',
          allowLoopbackMock: true,
          ledger: makeMemoryLedger(),
          actor: {
            userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
            runId: '44444444-4444-4444-8444-444444444444',
            periodKey: PERIOD,
            baseIdempotencyKey: 'ask:non-premium-cap-test',
          },
          canonicalSpans: [span],
          maxOutputTokens: 1150,
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.reason, 'route_cost_cap_exceeded');
      }
    },
  );
  assert.equal(calls, 0, 'non-premium config must never dispatch flagship endpoint');
});

test('executeRoutedTutorTurn dispatches flagship primary & backup cleanly under premium profile and enforces 60k hard cap', async () => {
  const span = makeSpan();
  const seenBodies = [];
  let failPrimary = false;

  const validDraft = JSON.stringify({
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        text: 'Un pointeur contient directement une adresse memoire.',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
        citations: [{ spanId: span.id, quote: span.quote }],
      },
    ],
  });

  await withMockOpenRouter(
    (_req, body, res) => {
      seenBodies.push(body);
      if (failPrimary && body.model === FLAGSHIP_PRIMARY.modelRevision) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-${seenBodies.length}`,
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: validDraft } }],
          usage: { prompt_tokens: 450, completion_tokens: 80 },
        }),
      );
    },
    async (origin) => {
      // 1. Primary succeeds under premium profile
      const primaryOk = await executeRoutedTutorTurn({
        question: 'Explique la premiere page.',
        route: 'standard',
        routingState: makeRoutingState(makeConfig({ activeProfile: 'premium' })),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: makeMemoryLedger(),
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '55555555-5555-4555-8555-555555555555',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:premium-primary-ok',
        },
        canonicalSpans: [span],
        maxOutputTokens: 2800,
        now: () => NOW,
      });
      assert.equal(primaryOk.mode, 'generated');
      assert.equal(primaryOk.usedBackup, false);
      assert.equal(seenBodies.length, 1);
      assert.equal(seenBodies[0].model, FLAGSHIP_PRIMARY.modelRevision);
      assert.equal('temperature' in seenBodies[0], false);
      assert.equal(seenBodies[0].max_tokens, 2800);
      assert.deepEqual(seenBodies[0].reasoning, { effort: 'low' });
      assert.equal(seenBodies[0].response_format.type, 'json_schema');

      // 2. Primary 503 fails over cleanly to GPT-5.4 flagship backup at 2800 tokens + low reasoning
      //    and drops Anthropic's +2000 strict-schema input reserve buffer on OpenAI backup.
      failPrimary = true;
      const failoverLedger = makeMemoryLedger();
      const backupOk = await executeRoutedTutorTurn({
        question: 'Explique la premiere page.',
        route: 'standard',
        routingState: makeRoutingState(makeConfig({ activeProfile: 'premium' })),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: failoverLedger,
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '66666666-6666-4666-8666-666666666666',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:premium-backup-ok',
        },
        canonicalSpans: [span],
        maxOutputTokens: 2800,
        now: () => NOW,
      });
      assert.equal(backupOk.mode, 'generated');
      assert.equal(backupOk.usedBackup, true);
      assert.equal(failoverLedger.reserves.length, 2);
      assert.equal(
        failoverLedger.reserves[0].estInputTokens - failoverLedger.reserves[1].estInputTokens,
        2000,
      );
      assert.equal(seenBodies.length, 3);
      assert.equal(seenBodies[2].model, FLAGSHIP_BACKUP.modelRevision);
      assert.equal('temperature' in seenBodies[2], false);
      assert.equal(seenBodies[2].max_tokens, 2800);
      assert.deepEqual(seenBodies[2].reasoning, { effort: 'low' });
      assert.equal(seenBodies[2].provider.only[0], 'OpenAI');

      // 3. Non-reasoning backup fails closed when maxOutputTokens > 1200
      const mismatchedConfig = {
        ...makeConfig({ activeProfile: 'premium' }),
        routing: {
          routineTutorEndpointId: FLAGSHIP_PRIMARY.endpointId,
          routineTutorBackupEndpointId: STANDARD_GPT4O_MINI.endpointId,
        },
      };
      const mismatchedBackup = await executeRoutedTutorTurn({
        question: 'Explique la premiere page.',
        route: 'standard',
        routingState: makeRoutingState(mismatchedConfig, FLAGSHIP_PRIMARY, STANDARD_GPT4O_MINI),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: makeMemoryLedger(),
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '66666666-6666-4666-8666-666666666667',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:premium-backup-mismatch',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1600,
        now: () => NOW,
      });
      assert.equal(mismatchedBackup.mode, 'fallback_excerpts_only');
      assert.equal(mismatchedBackup.reason, 'backup_max_output_tokens_exceeded');
      assert.equal(seenBodies.length, 4, 'primary failed 503 and non-reasoning backup must not be dispatched');

      // 4. Even under premium profile, reserves > 36,000n are still denied before egress
      const overpriced = {
        ...FLAGSHIP_PRIMARY,
        inputNanoUsdPerToken: 15000,
        outputNanoUsdPerToken: 40000,
      };
      const capped = await executeRoutedTutorTurn({
        question: 'Explique la premiere page.',
        route: 'standard',
        routingState: makeRoutingState(makeConfig({ activeProfile: 'premium' }), overpriced),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: makeMemoryLedger(),
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '77777777-7777-4777-8777-777777777777',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:premium-over-cap',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1600,
        now: () => NOW,
      });
      assert.equal(capped.mode, 'fallback_excerpts_only');
      assert.equal(capped.reason, 'route_cost_cap_exceeded');
      assert.equal(seenBodies.length, 4);
    },
  );
});

test('runLiveRoutedTutorForAsk reports active v83Policy profileId in server telemetry', async () => {
  const captured = [];
  const rpcClient = {
    async rpc(fn) {
      if (fn === 'get_active_routing_state') {
        return {
          data: {
            environment: 'local',
            generation: 3,
            activeRevisionId: '33333333-3333-4333-8333-333333333333',
            configSha256: 'c'.repeat(64),
            configJson: makeConfig({ activeProfile: 'premium' }),
            reviewCurrent: true,
            configValid: true,
            releasePosture: 'GO',
            canaryEligible: true,
            emergencyControls: {
              globalAiDisabled: true,
              externalInferenceDisabled: false,
              ingestionDisabled: false,
            },
            primaryEndpoint: FLAGSHIP_PRIMARY,
            backupEndpoint: FLAGSHIP_BACKUP,
            budget: {
              periodKey: PERIOD,
              policyConfigured: true,
              accountPaused: false,
              remainingBudgetMicroUsd: '500000',
            },
          },
          error: null,
        };
      }
      throw new Error(`unexpected rpc: ${fn}`);
    },
  };

  await runLiveRoutedTutorForAsk({
    question: 'What is Big O?',
    userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
    grounding: { kind: 'general_no_evidence' },
    citations: [],
    preferences: {
      language: 'en',
      style: 'step_by_step',
      depth: 'standard',
      courseFirst: true,
    },
    runtimeConfig: {
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'sr-key',
      openRouterApiKey: 'sk-or-test-key',
      openRouterOrigin: 'https://openrouter.ai',
      environment: 'local',
      releasePosture: 'GO',
    },
    serviceRpcClient: rpcClient,
    now: () => NOW,
    onServerTelemetry: (t) => captured.push(t),
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].profileId, 'premium');
});

test('non-backup-eligible primary failure preserves true reason even when backup schema buffer would overflow token budget', async () => {
  const longQuote = `Pointeurs et adresses memoire en langage C. ${'int *p = &x; '.repeat(360)}`;
  const longSpan = {
    id: 'span-ptr-long',
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: '22222222-2222-4222-8222-222222222222',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: [...longQuote].length,
    quote: longQuote,
    quoteSha256: sha(longQuote),
  };
  const reversedConfig = {
    ...makeConfig({ activeProfile: 'premium' }),
    routing: {
      routineTutorEndpointId: FLAGSHIP_BACKUP.endpointId,
      routineTutorBackupEndpointId: FLAGSHIP_PRIMARY.endpointId,
    },
  };

  await withMockOpenRouter(
    (_req, _body, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '15' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    },
    async (origin) => {
      const res = await executeRoutedTutorTurn({
        question: 'Explique ce passage.',
        route: 'standard',
        routingState: makeRoutingState(reversedConfig, FLAGSHIP_BACKUP, FLAGSHIP_PRIMARY),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: makeMemoryLedger(),
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '88888888-8888-4888-8888-888888888888',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:p2-preserve-primary-reason',
        },
        canonicalSpans: [longSpan],
        operationId: 'study.explain',
        maxOutputTokens: 1150,
        now: () => NOW,
      });
      assert.equal(res.mode, 'fallback_excerpts_only');
      assert.equal(res.reason, 'primary_rate_limited');
    },
  );
});

test('runLiveRoutedTutorForAsk enforces 25s/2800t headroom + Fence 2 under premium and keeps 15s/1150t under affordable', async () => {
  const quote = 'Un pointeur est une variable qui stocke une adresse memoire.';
  const citation = {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Chapitre 5 Les pointeurs',
    page: 1,
    passageNumber: 1,
    excerpt: quote,
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    sourceVersion: '22222222-2222-4222-8222-222222222222',
    sourceSha256: 'a'.repeat(64),
  };
  const expectedSpanId = '11111111-1111-4111-8111-111111111111:p1:n1';
  const validDraft = JSON.stringify({
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        text: 'Un pointeur stocke une adresse memoire.',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
        citations: [{ spanId: expectedSpanId, quote }],
      },
    ],
  });

  const seenBodies = [];
  await withMockOpenRouter(
    (_req, body, res) => {
      seenBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-live-${seenBodies.length}`,
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: validDraft } }],
          usage: { prompt_tokens: 450, completion_tokens: 90 },
        }),
      );
    },
    async (origin) => {
      const makeRpc = (configJson, primaryEndpoint, backupEndpoint) => ({
        async rpc(fn) {
          if (fn === 'get_active_routing_state') {
            return {
              data: {
                environment: 'local',
                generation: 3,
                activeRevisionId: '33333333-3333-4333-8333-333333333333',
                configSha256: 'c'.repeat(64),
                configJson,
                reviewCurrent: true,
                configValid: true,
                releasePosture: 'GO',
                canaryEligible: true,
                emergencyControls: {
                  globalAiDisabled: false,
                  externalInferenceDisabled: false,
                  ingestionDisabled: false,
                },
                primaryEndpoint,
                backupEndpoint,
                budget: {
                  periodKey: PERIOD,
                  policyConfigured: true,
                  accountPaused: false,
                  remainingBudgetMicroUsd: '500000',
                },
              },
              error: null,
            };
          }
          if (fn === 'reserve_attempt') {
            return { data: { attemptId: 'att-live-1', reservedMicroUsd: '25000' }, error: null };
          }
          if (fn === 'claim_dispatch') {
            return { data: { attemptId: 'att-live-1', state: 'sending' }, error: null };
          }
          if (fn === 'settle_attempt') {
            return { data: { attemptId: 'att-live-1', state: 'settled', settledMicroUsd: '14000' }, error: null };
          }
          throw new Error(`unexpected rpc: ${fn}`);
        },
      });

      // 1. Premium profile accepts elapsedSecondsBeforeGeneration=16 (inside 25s premium ceiling),
      //    requests max_tokens=2800 + low reasoning, and passes both Fence 1 and Fence 2.
      const phases = [];
      const premiumRes = await runLiveRoutedTutorForAsk({
        question: 'Explique la premiere page.',
        userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
        citations: [citation],
        preferences: { language: 'fr', style: 'step_by_step', depth: 'standard', courseFirst: true },
        elapsedSecondsBeforeGeneration: 16,
        reserveSettlementBudgetMs: 2500,
        authorizeInputManifest: async (phase) => {
          phases.push(phase);
          return { authorized: true };
        },
        runtimeConfig: {
          supabaseUrl: 'https://example.supabase.co',
          serviceRoleKey: 'sr-key',
          openRouterApiKey: 'sk-or-test-key',
          openRouterOrigin: origin,
          allowLoopbackMock: true,
          environment: 'local',
          releasePosture: 'GO',
        },
        serviceRpcClient: makeRpc(makeConfig({ activeProfile: 'premium' }), FLAGSHIP_PRIMARY, FLAGSHIP_BACKUP),
        now: () => NOW,
      });
      assert.equal(premiumRes.mode, 'generated');
      assert.deepEqual(phases, ['pre_disclosure', 'pre_release']);
      assert.equal(seenBodies.length, 1);
      assert.equal(seenBodies[0].max_tokens, 2800);
      assert.deepEqual(seenBodies[0].reasoning, { effort: 'low' });

      // 2. Non-premium profile still rejects elapsedSecondsBeforeGeneration=16 (15s cap) with 0 provider calls
      const affordableConfig = {
        ...makeConfig({ activeProfile: 'affordable' }),
        routing: {
          routineTutorEndpointId: STANDARD_GPT4O_MINI.endpointId,
          routineTutorBackupEndpointId: null,
        },
      };
      const affordableExpired = await runLiveRoutedTutorForAsk({
        question: 'Explique la premiere page.',
        userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
        citations: [citation],
        preferences: { language: 'fr', style: 'step_by_step', depth: 'standard', courseFirst: true },
        elapsedSecondsBeforeGeneration: 16,
        reserveSettlementBudgetMs: 2500,
        runtimeConfig: {
          supabaseUrl: 'https://example.supabase.co',
          serviceRoleKey: 'sr-key',
          openRouterApiKey: 'sk-or-test-key',
          openRouterOrigin: origin,
          allowLoopbackMock: true,
          environment: 'local',
          releasePosture: 'GO',
        },
        serviceRpcClient: makeRpc(affordableConfig, STANDARD_GPT4O_MINI, null),
        now: () => NOW,
      });
      assert.equal(affordableExpired.mode, 'fallback_excerpts_only');
      assert.equal(affordableExpired.reason, 'temporarily_unavailable');
      assert.equal(seenBodies.length, 1);

      // 3. Non-premium profile within 15s stays capped at max_tokens=1150 with no reasoning field
      const affordableOk = await runLiveRoutedTutorForAsk({
        question: 'Explique la premiere page.',
        userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
        citations: [citation],
        preferences: { language: 'fr', style: 'step_by_step', depth: 'standard', courseFirst: true },
        elapsedSecondsBeforeGeneration: 1,
        reserveSettlementBudgetMs: 2500,
        runtimeConfig: {
          supabaseUrl: 'https://example.supabase.co',
          serviceRoleKey: 'sr-key',
          openRouterApiKey: 'sk-or-test-key',
          openRouterOrigin: origin,
          allowLoopbackMock: true,
          environment: 'local',
          releasePosture: 'GO',
        },
        serviceRpcClient: makeRpc(affordableConfig, STANDARD_GPT4O_MINI, null),
        now: () => NOW,
      });
      assert.equal(affordableOk.mode, 'generated');
      assert.equal(seenBodies.length, 2);
      assert.equal(seenBodies[1].max_tokens, 1150);
      assert.equal('reasoning' in seenBodies[1], false);
    },
  );
});
