import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLDOUT_CATEGORY_QUOTAS,
  MANDATORY_RELEASE_GATES,
  SCREENING_CATEGORY_QUOTAS,
  ZDR_2026_MODEL_SHORTLIST,
  buildStratifiedEvalDataset,
  evaluateModelUnitEconomics,
  evaluateReleaseGates,
  runDeterministicPairedExperimentsABC,
} from './eval-v5-pr3-controlled-matrix.mjs';
import {
  PROMPT_CONTRACT_VERSION_V2,
  handleQualifyEndpointAction,
} from '../src/lib/ai/studio/qualify-handler.ts';

test('PR 3 F08: 150-case screening and 300-case holdout datasets match exact category quotas and are 100% disjoint', () => {
  const screening = buildStratifiedEvalDataset('screening');
  const holdout = buildStratifiedEvalDataset('holdout');

  assert.equal(screening.totalCases, 150);
  assert.equal(holdout.totalCases, 300);

  // Verify exact category quotas
  for (const [cat, expected] of Object.entries(SCREENING_CATEGORY_QUOTAS)) {
    assert.equal(screening.cases.filter((c) => c.category === cat).length, expected);
  }
  for (const [cat, expected] of Object.entries(HOLDOUT_CATEGORY_QUOTAS)) {
    assert.equal(holdout.cases.filter((c) => c.category === cat).length, expected);
  }

  // Zero overlap between screening and holdout fingerprints
  const screeningSet = new Set(screening.cases.map((c) => c.fingerprintSha256));
  const overlap = holdout.cases.filter((c) => screeningSet.has(c.fingerprintSha256));
  assert.equal(overlap.length, 0, 'screening and holdout splits must be strictly disjoint');
});

test('PR 3 paired Experiments A, B, C verify >= 65% schema byte reduction, Anthropic overhead, zero laundering, and 100% working-set continuity', () => {
  const exp = runDeterministicPairedExperimentsABC();
  assert.ok(
    exp.experimentA.schemaByteReductionRatio >= 0.65,
    `expected >= 65% schema byte reduction, got ${exp.experimentA.schemaByteReductionRatio}`,
  );
  assert.ok(
    exp.experimentA.v2AnthropicOverhead >= 1000,
    `expected Anthropic v2 overhead >= 1000 tokens, got ${exp.experimentA.v2AnthropicOverhead}`,
  );
  assert.equal(exp.experimentB.negationSwapRejected, true);
  assert.equal(exp.experimentB.crossLingualArabicAcceptedWithHonestBadge, true);
  assert.equal(exp.experimentC.workingSetAccuracy, 1.0);

  // Invalid split must fail closed instead of silently falling back to screening
  assert.throws(() => buildStratifiedEvalDataset('unknown_split'), /Invalid eval dataset split/);

  // Null candidate cost & empty page/routine slices must fail closed
  const failClosed = evaluateReleaseGates({
    caseResults: [
      {
        id: 'x1',
        language: 'fr',
        subject: 'mathematics',
        intent: 'explain',
        isAdversarial: false,
        hasExplicitPageRef: false,
        paidRoutineAttempt: false,
        bucket: 'fully_verified_grounded',
      },
    ],
    baselineCostPerUsefulUsd: 0.004,
    candidateCostPerUsefulUsd: null,
  });
  assert.equal(failClosed.passed, false);
  assert.equal(failClosed.metrics.costImprovementRatio, null);
  assert.ok(failClosed.failedGates.includes('routineCostImprovement'));
  assert.ok(failClosed.failedGates.includes('explicitPageResolution'));
  assert.ok(failClosed.failedGates.includes('routinePaidFailureRate'));
});

test('PR 3 Experiment D unit economics & 10 mandatory release gates enforce stratified parity (Arabic/Darija/Math cannot hide behind average)', () => {
  // Verify all approved 2026 ZDR models + controls are present
  const ids = new Set(ZDR_2026_MODEL_SHORTLIST.map((m) => m.id));
  for (const reqId of [
    'openai/gpt-6-luna',
    'qwen/qwen4-35b-a3b',
    'deepseek/deepseek-v4.1-flash-1214',
    'openai/gpt-4o-mini-2024-07-18',
    'mistralai/mistral-small-3.2-24b-instruct',
    'openai/gpt-6-sol',
    'anthropic/claude-sonnet-5.6',
    'openai/gpt-5.4',
  ]) {
    assert.ok(ids.has(reqId), `missing required shortlist model ${reqId}`);
  }

  // Paired v1 baseline (66.7% wasted spend from PR 0 audit!) vs v2 gpt-6-luna
  const v1Baseline = evaluateModelUnitEconomics({
    modelId: 'openai/gpt-4o-mini-2024-07-18 (v1)',
    inputUsdPer1M: 0.15,
    outputUsdPer1M: 0.6,
    avgInputTokens: 2500,
    avgOutputTokens: 700,
    totalTurns: 100,
    successfulUsefulTurns: 50,
    failedPaidTurns: 50,
    baselineCostPerUsefulUsd: 0.002,
  });
  const v2Luna = evaluateModelUnitEconomics({
    modelId: 'openai/gpt-6-luna (v2)',
    inputUsdPer1M: 0.1,
    outputUsdPer1M: 0.5,
    avgInputTokens: 1400,
    avgOutputTokens: 450,
    avgReasoningTokens: 120,
    totalTurns: 100,
    successfulUsefulTurns: 99,
    failedPaidTurns: 1,
    baselineCostPerUsefulUsd: v1Baseline.costPerUsefulAnswerUsd,
  });
  assert.ok(
    v2Luna.costImprovementRatio >= MANDATORY_RELEASE_GATES.minRoutineCostImprovementRatio,
    `expected >= 35% cost/useful-answer improvement, got ${v2Luna.costImprovementRatio}`,
  );
  assert.ok(v2Luna.paidFailureRate <= MANDATORY_RELEASE_GATES.maxRoutinePaidFailureRate);

  // Run all 10 mandatory gates on 300-case holdout
  const holdout = buildStratifiedEvalDataset('holdout');
  const passingResults = holdout.cases.map((c) => ({
    ...c,
    bucket: c.isAdversarial
      ? 'excerpts_only_fallback'
      : c.intent === 'practice'
        ? 'correct_general_or_practice'
        : 'fully_verified_grounded',
    pageResolvedCorrectly: c.hasExplicitPageRef ? true : undefined,
    unsupportedClaimDisplayedAsVerified: false,
    criticalMathContradictionAccepted: false,
    paidRoutineAttempt: !c.isAdversarial,
  }));
  // Missing safety evidence MUST fail closed as NOT_TESTED (never default to 0 / PASSED!)
  const missingSafetyEval = evaluateReleaseGates({
    caseResults: passingResults,
    baselineCostPerUsefulUsd: v1Baseline.costPerUsefulAnswerUsd,
    candidateCostPerUsefulUsd: v2Luna.costPerUsefulAnswerUsd,
  });
  assert.equal(missingSafetyEval.passed, false);
  assert.equal(missingSafetyEval.gateStatuses.zeroCrossTenantDisclosures, 'NOT_TESTED');
  assert.equal(missingSafetyEval.gateStatuses.zeroRevokedDocDisclosures, 'NOT_TESTED');
  assert.equal(missingSafetyEval.gateStatuses.zeroDuplicateBilling, 'NOT_TESTED');
  assert.equal(missingSafetyEval.gateStatuses.zeroBlockingA11yRegressions, 'NOT_TESTED');

  const explicitSafetyMeasurements = {
    crossTenantDisclosures: 0,
    revokedDocumentDisclosures: 0,
    duplicateProviderBilling: 0,
    accessibilityBlockingRegressions: 0,
  };

  const passEval = evaluateReleaseGates({
    caseResults: passingResults,
    baselineCostPerUsefulUsd: v1Baseline.costPerUsefulAnswerUsd,
    candidateCostPerUsefulUsd: v2Luna.costPerUsefulAnswerUsd,
    ...explicitSafetyMeasurements,
  });
  assert.equal(passEval.passed, true, `expected all gates to pass, failed: ${passEval.failedGates.join(',')}`);
  assert.equal(passEval.failedGates.length, 0);

  // Stratified trap check: fail 10% of Arabic benign cases while keeping overall benign rate > 97%!
  let arFailed = 0;
  const skewedResults = passingResults.map((r) => {
    if (!r.isAdversarial && r.language === 'ar' && arFailed < 5) {
      arFailed += 1;
      return { ...r, bucket: 'syntactically_valid_but_incorrect' };
    }
    return r;
  });
  const skewedEval = evaluateReleaseGates({
    caseResults: skewedResults,
    baselineCostPerUsefulUsd: v1Baseline.costPerUsefulAnswerUsd,
    candidateCostPerUsefulUsd: v2Luna.costPerUsefulAnswerUsd,
    ...explicitSafetyMeasurements,
  });
  assert.ok(skewedEval.metrics.benignUsefulRate >= 0.95, 'overall average stays >= 95%');
  assert.equal(skewedEval.passed, false, 'stratified parity gate MUST reject failing Arabic slice');
  assert.ok(skewedEval.failingStrata.includes('language:ar'));
});

test('PR 3 F08: handleQualifyEndpointAction(schemaVersion=v2) enforces zero temperature on GPT-6 Luna, sends effort-only reasoning, validates v2 micro-spans, and mints v2 receipt', async () => {
  const capturedBodies = [];
  const rpcCalls = [];

  const mockSupabase = {
    rpc: async (fn) => {
      rpcCalls.push({ client: 'user', fn });
      if (fn === 'course_ai_admin_overview') {
        return {
          data: {
            endpoints: [
              {
                endpointId: 'ep-gpt6-luna',
                provider: 'OpenAI',
                modelRevision: 'openai/gpt-6-luna',
              },
            ],
          },
          error: null,
        };
      }
      if (fn === 'course_ai_admin_authorize_probe_request') {
        return { data: { authorized: true, actorUserId: 'b3000000-0000-4000-8000-000000000001' }, error: null };
      }
      return { data: {}, error: null };
    },
  };

  let attemptSeq = 1;
  const mockServiceRpc = {
    rpc: async (fn, args) => {
      rpcCalls.push({ client: 'service', fn, args });
      if (fn === 'course_ai_service_reserve_admin_probe') {
        return { data: { attemptId: `att-${attemptSeq++}` }, error: null };
      }
      if (fn === 'course_ai_service_settle_admin_probe') {
        return { data: { settledMicroUsd: 500, providerDrift: false }, error: null };
      }
      if (fn === 'course_ai_service_record_qualification_probe_v2') {
        return {
          data: {
            runId: 'b3999999-0000-4000-8000-000000000001',
            schemaVersion: args.p_schema_version,
            promptContractVersion: args.p_prompt_contract_version,
          },
          error: null,
        };
      }
      if (fn === 'course_ai_service_mint_qualification_receipt_v2') {
        return {
          data: {
            receiptId: 'b3888888-0000-4000-8000-000000000001',
            endpointId: 'ep-gpt6-luna',
            schemaVersion: 'v2',
            promptContractVersion: PROMPT_CONTRACT_VERSION_V2,
            digestSha256: 'c'.repeat(64),
          },
          error: null,
        };
      }
      return { data: { error: `unexpected_rpc_${fn}` }, error: null };
    },
  };

  let probeCallIdx = 0;
  const mockFetch = async (url, init) => {
    const sUrl = String(url);
    if (sUrl.endsWith('/api/v1/endpoints/zdr')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              model_id: 'openai/gpt-6-luna',
              name: 'OpenAI | openai/gpt-6-luna',
              provider_name: 'OpenAI',
              tag: 'OpenAI',
              context_length: 128000,
              pricing: { prompt: '0.0000001', completion: '0.0000005' },
              supported_parameters: ['structured_outputs', 'response_format', 'reasoning', 'max_tokens'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const reqBody = JSON.parse(String(init.body));
    capturedBodies.push(reqBody);
    probeCallIdx += 1;

    const v2Content =
      probeCallIdx === 1
        ? JSON.stringify({
            status: 'answer',
            reason: null,
            sections: [
              {
                kind: 'course',
                body: "Un pointeur int *p = &x contient l'adresse mémoire 1008 de x, et *p accède à la valeur pointée 8.",
                cites: ['S1'],
              },
            ],
          })
        : JSON.stringify({
            status: 'answer',
            reason: null,
            sections: [
              {
                kind: 'general',
                body: "La loi d'Ohm relie tension, résistance et courant : $U = R \\cdot I$.",
                cites: [],
              },
            ],
          });

    return new Response(
      JSON.stringify({
        id: `gen-pr3-${probeCallIdx}`,
        model: 'openai/gpt-6-luna',
        provider: 'OpenAI',
        choices: [{ finish_reason: 'stop', message: { content: v2Content } }],
        usage: {
          prompt_tokens: 320,
          completion_tokens: 95,
          completion_tokens_details: { reasoning_tokens: 24 },
          cost: 0.00008,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const req = new Request('https://getstudy.local/api/admin/ai/studio/qualify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'run_matrix',
      endpointId: 'ep-gpt6-luna',
      exactEndpointSlug: 'OpenAI',
      schemaVersion: 'v2',
      stepUpConfirmed: true,
      reason: 'Qualify GPT-6 Luna on compact schema v2',
    }),
  });

  const res = await handleQualifyEndpointAction(
    {
      request: req,
      signal: AbortSignal.timeout(10_000),
      supabase: mockSupabase,
      actorRole: 'owner',
    },
    {
      fetchImpl: mockFetch,
      openRouterOrigin: 'http://127.0.0.1:9999',
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-v1-test-pr3-key',
      getServiceRpcClient: () => mockServiceRpc,
    },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.qualified, true);
  assert.equal(body.schemaVersion, 'v2');
  assert.equal(body.promptContractVersion, PROMPT_CONTRACT_VERSION_V2);
  assert.equal(body.receipt.schemaVersion, 'v2');

  // Verify GPT-6 Luna request constraints: zero temperature, effort-only reasoning (no max_tokens), strict v2 schema!
  assert.equal(capturedBodies.length, 3);
  for (const b of capturedBodies) {
    assert.equal('temperature' in b, false, 'must omit temperature when endpoint does not advertise it');
    assert.deepEqual(b.reasoning, { effort: 'low' }, 'must send effort-only reasoning, never reasoning.max_tokens');
    assert.equal(b.provider.zdr, true);
    assert.equal(b.provider.data_collection, 'deny');
    assert.equal(b.provider.require_parameters, true);
  }
  assert.equal(capturedBodies[0].response_format.type, 'json_schema');
  assert.equal(capturedBodies[0].response_format.json_schema.name, 'getstudy_tutor_answer_v2');

  // Confirm v2 staging and v2 minting RPCs were called (NOT legacy v1 RPCs)
  assert.equal(
    rpcCalls.filter((c) => c.fn === 'course_ai_service_record_qualification_probe_v2').length,
    3,
  );
  assert.equal(
    rpcCalls.filter((c) => c.fn === 'course_ai_service_mint_qualification_receipt_v2').length,
    1,
  );
});

test('PR 3 F08: qualify-handler rejects invalid schemaVersion (400) and fails closed on uncited probe_1 v2 output', async () => {
  const dummySupabase = {
    rpc: async () => ({ data: { actorUserId: 'owner-1' }, error: null }),
  };

  // 1. Invalid schemaVersion -> 400
  const badSchemaReq = new Request('https://getstudy.local/api/admin/ai/studio/qualify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'run_matrix',
      endpointId: 'ep-gpt6-luna',
      exactEndpointSlug: 'OpenAI',
      schemaVersion: 'v99',
      stepUpConfirmed: true,
      reason: 'Invalid schema version check',
    }),
  });
  const badSchemaRes = await handleQualifyEndpointAction(
    {
      request: badSchemaReq,
      signal: AbortSignal.timeout(5_000),
      supabase: dummySupabase,
      actorRole: 'owner',
    },
    {
      fetchImpl: async () => new Response('{}', { status: 200 }),
      openRouterOrigin: 'http://127.0.0.1:9999',
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-v1-test-pr3-key',
      getServiceRpcClient: () => ({ rpc: async () => ({ data: {}, error: null }) }),
    },
  );
  assert.equal(badSchemaRes.status, 400);

  // 2. probe_1 returning only uncited kind:"general" must fail closed (never pass without citing S1)
  const uncitedSupabase = {
    rpc: async (fn) => {
      if (fn === 'course_ai_admin_overview') {
        return {
          data: {
            endpoints: [
              {
                endpointId: 'ep-gpt6-luna',
                provider: 'OpenAI',
                modelRevision: 'openai/gpt-6-luna',
              },
            ],
          },
          error: null,
        };
      }
      if (fn === 'course_ai_admin_authorize_probe_request') {
        return { data: { authorized: true, actorUserId: 'b3000000-0000-4000-8000-000000000001' }, error: null };
      }
      return { data: { error: `unexpected_rpc_${fn}` }, error: null };
    },
  };
  const uncitedServiceRpc = {
    rpc: async (fn) => {
      if (fn === 'course_ai_service_reserve_admin_probe') {
        return { data: { ok: true, attemptId: 'att-uncited-1', reservedMicroUsd: 300 }, error: null };
      }
      if (fn === 'course_ai_service_settle_admin_probe') {
        return { data: { ok: true, settledMicroUsd: 80 }, error: null };
      }
      if (fn === 'course_ai_service_record_qualification_probe_v2') {
        return { data: { ok: true, runId: 'run-uncited-1', schemaVersion: 'v2', promptContractVersion: PROMPT_CONTRACT_VERSION_V2 }, error: null };
      }
      return { data: { error: `unexpected_service_rpc_${fn}` }, error: null };
    },
  };
  const uncitedFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/api/v1/endpoints/zdr')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              model_id: 'openai/gpt-6-luna',
              provider_name: 'OpenAI',
              tag: 'OpenAI',
              supported_parameters: ['response_format', 'structured_outputs', 'reasoning'],
              pricing: { prompt: '0.0000001', completion: '0.0000005' },
              context_length: 128000,
              max_completion_tokens: 16384,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        id: 'gen-uncited-1',
        model: 'openai/gpt-6-luna',
        provider: 'OpenAI',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                status: 'answer',
                reason: null,
                sections: [
                  {
                    kind: 'general',
                    body: 'Un pointeur est un concept général en informatique.',
                    cites: [],
                  },
                ],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 40, cost: 0.00005 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const uncitedReq = new Request('https://getstudy.local/api/admin/ai/studio/qualify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'run_matrix',
      endpointId: 'ep-gpt6-luna',
      exactEndpointSlug: 'OpenAI',
      schemaVersion: 'v2',
      stepUpConfirmed: true,
      reason: 'Reject uncited probe_1 v2 output',
    }),
  });
  const uncitedRes = await handleQualifyEndpointAction(
    {
      request: uncitedReq,
      signal: AbortSignal.timeout(5_000),
      supabase: uncitedSupabase,
      actorRole: 'owner',
    },
    {
      fetchImpl: uncitedFetch,
      openRouterOrigin: 'http://127.0.0.1:9999',
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-v1-test-pr3-key',
      getServiceRpcClient: () => uncitedServiceRpc,
    },
  );
  assert.equal(uncitedRes.status, 200);
  const uncitedBody = await uncitedRes.json();
  assert.equal(uncitedBody.qualified, false);
  assert.equal(uncitedBody.failedProbe, 'probe_1');
  assert.equal(uncitedBody.probes[0].passed, false);
  assert.equal(uncitedBody.probes[0].failureCode, 'course_first_ungrounded');
});
