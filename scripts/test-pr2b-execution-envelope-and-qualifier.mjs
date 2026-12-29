import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  EXECUTION_ENVELOPE_DEFAULTS,
  computeAttemptProviderTimeoutMs,
  createExecutionEnvelope,
  elapsedEnvelopeSeconds,
  remainingEnvelopeRouteMs,
  remainingProviderBudgetMs,
  resolveBoundedOutputTokens,
} from '../src/lib/ai/execution-envelope.ts';
import {
  buildCapabilityProfileFromProbes,
  evaluateBackupResilience,
  isFirstPartyOrHyperscalerSlug,
  isValidExactEndpointSlug,
  parseEndpointCapabilityProfile,
  parseOpenRouterZdrCatalog,
  resolveOpenRouterRoutingSlug,
  usdPerTokenToNanoUsdCeiling,
} from '../src/lib/ai/endpoint-capabilities.ts';
import { buildOpenRouterTutorRequest } from '../src/lib/ai/gateway/protocol.ts';
import {
  defaultRoutineReasoningControl,
  doesEndpointOmitTemperature,
  isStructuredOutputQualified,
} from '../src/lib/ai/gateway/structured-schema.ts';
import { OpenRouterGatewayError } from '../src/lib/ai/gateway/types.ts';
import { evaluateBackupFailoverDecision } from '../src/lib/ai/router/policy.ts';
import { compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';
import { handleAdminStudioApi } from '../src/lib/ai/studio-api.ts';

const NOW = new Date('2026-12-29T12:00:00Z');

test('ExecutionEnvelope uses monotonic performance.now(), reserves settle/Fence-2 window, and never resets clock on backup failover', () => {
  const env = createExecutionEnvelope({
    requestStartedAtMs: 1000,
    hardCeilingMs: 26_000,
    settleAndFence2ReserveMs: 2_500,
    minViableAttemptMs: 2_500,
  });
  assert.equal(env.hardDeadlineAtMs, 27_000);
  assert.equal(remainingEnvelopeRouteMs(env, 4_000), 23_000);
  assert.equal(elapsedEnvelopeSeconds(env, 4_000), 3);
  assert.equal(remainingProviderBudgetMs(env, 4_000), 20_500);
  assert.equal(computeAttemptProviderTimeoutMs(env, 18_000, 4_000), 18_000);

  // After primary consumes 17s (now = 21_000), remaining route = 6_000, provider budget = 3_500 (shared, zero reset)
  assert.equal(computeAttemptProviderTimeoutMs(env, 18_000, 21_000), 3_500);
  // After 22.5s (now = 23_500), provider budget = 1_000 < minViableAttemptMs (2_500) => null (fail closed)
  assert.equal(computeAttemptProviderTimeoutMs(env, 18_000, 23_500), null);
});

test('resolveBoundedOutputTokens is strictly monotonic under tight time and never exceeds endpointMaxOutputTokens', () => {
  // 80 tok/s model with 12_500ms left => 10s usable * 80 * 0.85 = 680 tokens
  const bounded = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 2800,
    endpointMaxOutputTokens: 2400,
    measuredTokensPerSec: 80,
    remainingProviderMs: 12_500,
  });
  assert.equal(bounded, 680);

  // P1 regression: as remaining time drops below floor threshold (50 tok/s, 8600ms -> 259, 8400ms -> 256),
  // cap stays strictly monotonic and NEVER jumps back up to 2000.
  const at8600 = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 2000,
    endpointMaxOutputTokens: 2000,
    measuredTokensPerSec: 50,
    remainingProviderMs: 8_600,
  });
  const at8400 = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 2000,
    endpointMaxOutputTokens: 2000,
    measuredTokensPerSec: 50,
    remainingProviderMs: 8_400,
  });
  assert.equal(at8600, 259);
  assert.equal(at8400, 256);
  assert.ok(at8400 <= at8600, 'tighter remaining time must never increase output token allowance');

  // P1 regression: valid low endpointMaxOutputTokens (128..255) must never be exceeded by minFloor (256)
  const smallEndpoint = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 1000,
    endpointMaxOutputTokens: 180,
    measuredTokensPerSec: 50,
    remainingProviderMs: 5_000,
  });
  assert.equal(smallEndpoint, 180);

  // Fast 200 tok/s model with 20s left => capped cleanly by endpointMaxOutputTokens (1800)
  const fast = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 2800,
    endpointMaxOutputTokens: 1800,
    measuredTokensPerSec: 200,
    remainingProviderMs: 20_000,
  });
  assert.equal(fast, 1800);
});

test('ask/route.ts exports maxDuration = 45 and qualify/route.ts exports maxDuration = 60 with monotonic ExecutionEnvelope', () => {
  const askSrc = readFileSync('src/app/api/assistant/ask/route.ts', 'utf8');
  assert.match(askSrc, /export\s+const\s+maxDuration\s*=\s*45\s*;/);
  assert.match(askSrc, /createExecutionEnvelope\(/);
  assert.doesNotMatch(askSrc, /Date\.now\(\)/);

  const qualifySrc = readFileSync('src/app/api/admin/ai/endpoints/qualify/route.ts', 'utf8');
  assert.match(qualifySrc, /export\s+const\s+maxDuration\s*=\s*60\s*;/);
  assert.equal(EXECUTION_ENVELOPE_DEFAULTS.askRouteMaxDurationSec, 45);
  assert.equal(EXECUTION_ENVELOPE_DEFAULTS.qualifyRouteMaxDurationSec, 60);
});

test('exactEndpointSlug routes separately from provider (A08), capabilityProfile enforces lower maxOutputTokens, and baseline flagship seeds keep temperature omitted', () => {
  const cap = parseEndpointCapabilityProfile({
    schemaVersion: 'endpoint-capability-v1',
    strictJsonSchemaSupported: true,
    temperatureSupported: false,
    reasoningMode: 'optional',
    reasoningEffortSupported: true,
    minReasoningBudgetTokens: 1024,
    maxOutputTokens: 900,
    maxInputContextTokens: 200_000,
    providerTimeoutMs: 20_000,
    measuredTokensPerSec: 110,
  });
  assert.ok(cap);

  const endpoint = {
    endpointId: 'openrouter-gpt-6-luna-azure',
    provider: 'Azure',
    exactEndpointSlug: 'azure/eu-west',
    safetyRetention: false,
    modelRevision: 'openai/gpt-6-luna',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 500,
    maxRpm: 60,
    maxTpm: 100_000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-06-01T00:00:00Z',
    capabilityProfile: cap,
  };

  assert.equal(resolveOpenRouterRoutingSlug(endpoint), 'azure/eu-west');
  assert.equal(isStructuredOutputQualified(endpoint), true);
  assert.equal(doesEndpointOmitTemperature(endpoint), true);
  assert.deepEqual(defaultRoutineReasoningControl(endpoint), { effort: 'low' });

  // P1 regression: PR 2A-seeded flagship endpoints with qualificationReceiptId=null still omit temperature
  // even if baseline metadata had temperatureSupported=true.
  const seededFlagship = {
    ...endpoint,
    provider: 'Google',
    modelRevision: 'anthropic/claude-sonnet-5.6',
    qualificationReceiptId: null,
    capabilityProfile: { ...cap, temperatureSupported: true },
  };
  assert.equal(doesEndpointOmitTemperature(seededFlagship), true);

  const prompt = compileTutorPrompt({
    question: 'Explique la loi d Ohm.',
    skillId: 'general_tutor_v1',
    groundingMode: 'general_no_evidence',
    evidence: [],
    preferences: { language: 'fr', depth: 'standard', courseFirst: false },
    maxTotalChars: 10_000,
  });
  const req = buildOpenRouterTutorRequest({
    endpoint,
    compiledPrompt: prompt,
    maxOutputTokens: 900,
    temperature: 0.1,
    useStrictSchema: true,
    now: NOW,
  });
  assert.deepEqual(req.body.provider.only, ['azure/eu-west']);
  assert.deepEqual(req.body.provider.order, ['azure/eu-west']);
  assert.equal('temperature' in req.body, false);
  assert.deepEqual(req.body.reasoning, { effort: 'low' });
  assert.equal(req.body.response_format.type, 'json_schema');

  // P2 regression: gateway boundary enforces lower capabilityProfile.maxOutputTokens (900) as upper bound
  assert.throws(
    () =>
      buildOpenRouterTutorRequest({
        endpoint,
        compiledPrompt: prompt,
        maxOutputTokens: 1100,
        temperature: 0.1,
        useStrictSchema: true,
        now: NOW,
      }),
    OpenRouterGatewayError,
  );
});

test('parseOpenRouterZdrCatalog filters flex/batch/zero-priced, preserves exact tag & safety_retention, and warns on third-party-only backups (A14)', () => {
  assert.equal(usdPerTokenToNanoUsdCeiling('0.00000015'), 150);
  assert.equal(isValidExactEndpointSlug('google-vertex/global'), true);
  assert.equal(isValidExactEndpointSlug('bad slug'), false);
  assert.equal(isFirstPartyOrHyperscalerSlug('google-vertex/global'), true);
  assert.equal(isFirstPartyOrHyperscalerSlug('deepinfra/fp8'), false);

  const parsed = parseOpenRouterZdrCatalog(
    {
      data: [
        {
          model_id: 'qwen/qwen4-35b-a3b',
          provider_name: 'Prime Intellect',
          tag: 'prime-intellect/flex',
          service_tier: 'flex',
          safety_retention: false,
          pricing: { prompt: '0.00000003', completion: '0.00000018' },
          supported_parameters: ['structured_outputs', 'temperature'],
          context_length: 65536,
        },
        {
          model_id: 'qwen/qwen4-35b-a3b',
          provider_name: 'DeepInfra',
          tag: 'deepinfra/fp8',
          service_tier: 'standard',
          safety_retention: false,
          pricing: { prompt: '0.00000008', completion: '0.00000024' },
          supported_parameters: ['structured_outputs', 'temperature'],
          context_length: 65536,
        },
        {
          model_id: 'qwen/qwen4-35b-a3b',
          provider_name: 'OpenAI',
          tag: 'openai',
          service_tier: 'standard',
          safety_retention: true,
          pricing: { prompt: '0.00000005', completion: '0.00000020' },
          supported_parameters: ['structured_outputs', 'temperature'],
          context_length: 65536,
        },
      ],
    },
    'qwen/qwen4-35b-a3b',
  );
  assert.equal(parsed.length, 2, 'flex tier must be excluded');
  assert.equal(parsed[0].exactEndpointSlug, 'deepinfra/fp8', 'clean ZDR (safetyRetention=false) must sort first');
  assert.equal(parsed[0].inputNanoUsdPerToken, 80);
  assert.equal(parsed[0].outputNanoUsdPerToken, 240);
  assert.equal(parsed[1].safetyRetention, true);

  const warn = evaluateBackupResilience('deepinfra/fp8', 'together/fp8');
  assert.equal(warn.resilient, false);
  assert.match(warn.warning, /first-party or hyperscaler backup/i);

  const ok = evaluateBackupResilience('deepinfra/fp8', 'azure/eu-west');
  assert.equal(ok.resilient, true);
  assert.equal(ok.warning, null);
});

test('evaluateBackupFailoverDecision shares ExecutionEnvelope with zero clock reset on failover', () => {
  const env = createExecutionEnvelope({
    requestStartedAtMs: 1000,
    hardCeilingMs: 15_000,
    settleAndFence2ReserveMs: 2_500,
    minViableAttemptMs: 2_500,
  });
  const primaryEp = {
    endpointId: 'ep-primary',
    provider: 'OpenAI',
    modelRevision: 'openai/gpt-4o-mini-2024-07-18',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 150,
    outputNanoUsdPerToken: 600,
    maxRpm: 60,
    maxTpm: 100_000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-06-01T00:00:00Z',
  };
  const backupEp = { ...primaryEp, endpointId: 'ep-backup', provider: 'DeepInfra' };
  const publishedConfig = {
    schemaVersion: 'ai-studio-config-v1',
    routing: { routineTutorEndpointId: 'ep-primary', routineTutorBackupEndpointId: 'ep-backup' },
    retrieval: { embeddingSpaceId: 'e5-small-v1', denseFallbackEnabled: true, rrfK: 60, maxEvidenceSpans: 6 },
    prompts: { courseExplainerVersion: '1.2.0' },
    skills: { enabledBuiltins: ['course_explainer_v1'] },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
  };
  const routingState = {
    environment: 'local',
    generation: 1,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'c'.repeat(64),
    configJson: publishedConfig,
    reviewCurrent: true,
    configValid: true,
    emergencyControls: { globalAiDisabled: false, externalInferenceDisabled: false, ingestionDisabled: false },
    primaryEndpoint: primaryEp,
    backupEndpoint: backupEp,
    budget: { periodKey: '2026-12', policyConfigured: true, accountPaused: false, remainingBudgetMicroUsd: 500_000n },
  };

  // Primary took 8s (nowMonotonicMs = 9000): remaining route = 7000ms, minus 2500ms settle = 4500ms for backup
  const allowed = evaluateBackupFailoverDecision({
    mvpRoute: 'standard',
    primaryResult: { status: 'provider_failed', httpStatus: 503, backupEligible: true },
    primaryEndpoint: primaryEp,
    publishedConfig,
    routingState,
    estInputTokens: 400,
    maxOutputTokens: 800,
    elapsedBefore: 0,
    plansPerRound: [1],
    newSubquestions: 0,
    startMs: NOW.getTime(),
    nowBackup: NOW,
    executionEnvelope: env,
    nowMonotonicMs: 9_000,
    aborted: false,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.backupTimeoutMs, 4_500);
  assert.equal(allowed.backupElapsedSec, 8);

  // Primary took 11.5s (nowMonotonicMs = 12_500): remaining provider budget = 1000ms < 2500ms => denied
  const denied = evaluateBackupFailoverDecision({
    mvpRoute: 'standard',
    primaryResult: { status: 'provider_failed', httpStatus: 503, backupEligible: true },
    primaryEndpoint: primaryEp,
    publishedConfig,
    routingState,
    estInputTokens: 400,
    maxOutputTokens: 800,
    elapsedBefore: 0,
    plansPerRound: [1],
    newSubquestions: 0,
    startMs: NOW.getTime(),
    nowBackup: NOW,
    executionEnvelope: env,
    nowMonotonicMs: 12_500,
    aborted: false,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'backup_route_deadline_exceeded');
});

function makeStudioClient(actorRole, rpcHandler) {
  return {
    auth: {
      async getUser() {
        return { data: { user: { id: '9c91dc52-067b-4a5f-bc26-bfe6277853ce' } }, error: null };
      },
      async getClaims() {
        return { data: { claims: { sub: '9c91dc52-067b-4a5f-bc26-bfe6277853ce', aal: 'aal2' } }, error: null };
      },
      mfa: {
        async getAuthenticatorAssuranceLevel() {
          return { data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null };
        },
      },
    },
    async rpc(fn, args) {
      if (fn === 'course_ai_admin_actor') {
        return actorRole ? { data: { role: actorRole }, error: null } : { data: null, error: null };
      }
      return rpcHandler(fn, args);
    },
  };
}

const SAMPLE_ZDR_CATALOG = {
  data: [
    {
      model_id: 'openai/gpt-6-luna',
      provider_name: 'Azure',
      tag: 'azure/eu-west',
      service_tier: 'standard',
      safety_retention: false,
      pricing: { prompt: '0.00000010', completion: '0.00000050' },
      supported_parameters: ['structured_outputs', 'temperature'],
      context_length: 128_000,
    },
  ],
};

function makeOwnerOverviewRpc(extraHandler) {
  return async (fn, args) => {
    if (fn === 'course_ai_admin_overview') {
      return {
        data: {
          endpoints: [
            {
              endpointId: 'openrouter-gpt-6-luna-azure',
              provider: 'Azure',
              modelRevision: 'openai/gpt-6-luna',
              approvalStatus: 'draft',
            },
          ],
        },
        error: null,
      };
    }
    if (fn === 'course_ai_admin_authorize_probe_request') {
      return {
        data: {
          ok: true,
          actorUserId: '9c91dc52-067b-4a5f-bc26-bfe6277853ce',
          actorRole: 'owner',
          maxProbeMicroUsd: 30_000,
        },
        error: null,
      };
    }
    if (extraHandler) return extraHandler(fn, args);
    throw new Error(`unexpected auth rpc ${fn}`);
  };
}

test('Admin /api/admin/ai/endpoints/qualify enforces ADM-01 404, CSRF 403, DB-derived model/provider (P0), settlement error halting & uncertain 500/504 quarantine (P1)', async () => {
  const origin = 'https://admin.getstudy.app';
  const makeReq = (body, headers = {}) =>
    new Request(`${origin}/api/admin/ai/endpoints/qualify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        'sec-fetch-site': 'same-origin',
        ...headers,
      },
      body: JSON.stringify(body),
    });

  // 1. Non-admin gets zero-oracle 404
  const nonAdminRes = await handleAdminStudioApi(
    makeReq({ mode: 'inspect', modelRevision: 'openai/gpt-6-luna' }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient(null, async () => ({ data: null, error: null })),
  );
  assert.equal(nonAdminRes.status, 404);

  // 2. Cross-origin CSRF gets 403
  const csrfRes = await handleAdminStudioApi(
    makeReq({ mode: 'inspect', modelRevision: 'openai/gpt-6-luna' }, { origin: 'https://evil.example' }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient('owner', async () => ({ data: null, error: null })),
  );
  assert.equal(csrfRes.status, 403);

  // 3. P0 regression: Mismatched client-supplied modelRevision/provider vs DB endpoint_approvals is rejected 409 with 0 probes
  const mismatchRes = await handleAdminStudioApi(
    makeReq({
      mode: 'run_matrix',
      endpointId: 'openrouter-gpt-6-luna-azure',
      provider: 'Anthropic',
      modelRevision: 'anthropic/claude-opus-99',
      exactEndpointSlug: 'azure/eu-west',
      stepUpConfirmed: true,
      reason: 'Spoof attempt',
    }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient('owner', makeOwnerOverviewRpc()),
    undefined,
    {
      qualifyDeps: {
        openRouterApiKey: 'sk-or-test-key',
        getServiceRpcClient: () => ({ rpc: async () => { throw new Error('must not reserve'); } }),
      },
    },
  );
  assert.equal(mismatchRes.status, 409);

  // 4. P1 regression: Ambiguous HTTP 500 settles as 'uncertain' (NOT failed_unbilled) and halts matrix
  const settle500Calls = [];
  const res500 = await handleAdminStudioApi(
    makeReq({
      mode: 'run_matrix',
      endpointId: 'openrouter-gpt-6-luna-azure',
      exactEndpointSlug: 'azure/eu-west',
      stepUpConfirmed: true,
      reason: 'Test ambiguous 500 quarantine',
    }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient('owner', makeOwnerOverviewRpc()),
    undefined,
    {
      qualifyDeps: {
        openRouterApiKey: 'sk-or-test-key',
        getServiceRpcClient: () => ({
          async rpc(fn, args) {
            if (fn === 'course_ai_service_reserve_admin_probe') {
              return { data: { attemptId: 'att-500', state: 'sending', reservedMicroUsd: 5000 }, error: null };
            }
            if (fn === 'course_ai_service_settle_admin_probe') {
              settle500Calls.push(args);
              return { data: { attemptId: args.p_attempt_id, state: 'uncertain_quarantined' }, error: null };
            }
            if (fn === 'course_ai_service_record_qualification_probe') {
              return { data: { runId: '77777777-7777-4777-8777-777777777771', status: 'failed' }, error: null };
            }
            throw new Error(`unexpected rpc ${fn}`);
          },
        }),
        fetchImpl: async (url) => {
          if (String(url).includes('/endpoints/zdr')) {
            return new Response(JSON.stringify(SAMPLE_ZDR_CATALOG), { status: 200 });
          }
          return new Response('internal error', { status: 500 });
        },
      },
    },
  );
  assert.equal(res500.status, 200);
  const body500 = await res500.json();
  assert.equal(body500.qualified, false);
  assert.equal(settle500Calls.length, 1);
  assert.equal(settle500Calls[0].p_outcome, 'uncertain');

  // 5. P1 regression: Failed settlement RPC returns 503 ledger_settle_failed and NEVER mints a receipt
  let mintedOnSettleFail = false;
  const resSettleFail = await handleAdminStudioApi(
    makeReq({
      mode: 'run_matrix',
      endpointId: 'openrouter-gpt-6-luna-azure',
      exactEndpointSlug: 'azure/eu-west',
      stepUpConfirmed: true,
      reason: 'Test settle failure halt',
    }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient('owner', makeOwnerOverviewRpc()),
    undefined,
    {
      qualifyDeps: {
        openRouterApiKey: 'sk-or-test-key',
        getServiceRpcClient: () => ({
          async rpc(fn) {
            if (fn === 'course_ai_service_reserve_admin_probe') {
              return { data: { attemptId: 'att-fail', state: 'sending', reservedMicroUsd: 5000 }, error: null };
            }
            if (fn === 'course_ai_service_settle_admin_probe') {
              return { data: { error: 'receipt_conflict' }, error: null };
            }
            if (fn === 'course_ai_service_record_qualification_probe') {
              return { data: { runId: '77777777-7777-4777-8777-777777777772', status: 'failed' }, error: null };
            }
            if (fn === 'course_ai_service_mint_qualification_receipt') {
              mintedOnSettleFail = true;
              return { data: { receiptId: 'should-never-mint' }, error: null };
            }
            throw new Error(`unexpected rpc ${fn}`);
          },
        }),
        fetchImpl: async (url) => {
          if (String(url).includes('/endpoints/zdr')) {
            return new Response(JSON.stringify(SAMPLE_ZDR_CATALOG), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: 'gen-settle-fail',
              model: 'openai/gpt-6-luna',
              provider: 'Azure',
              choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
              usage: { prompt_tokens: 200, completion_tokens: 50, cost: 0.0004 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    },
  );
  assert.equal(resSettleFail.status, 503);
  assert.equal(mintedOnSettleFail, false);

  // 6. Full 3-probe happy path derives modelRevision/provider from DB + ZDR catalog and mints receipt
  const serviceCalls = [];
  let attemptSeq = 0;
  const serviceRpc = {
    async rpc(fn, args) {
      serviceCalls.push({ fn, args });
      if (fn === 'course_ai_service_reserve_admin_probe') {
        attemptSeq += 1;
        return { data: { attemptId: `att-${attemptSeq}`, state: 'sending', reservedMicroUsd: 5000 }, error: null };
      }
      if (fn === 'course_ai_service_settle_admin_probe') {
        return { data: { attemptId: args.p_attempt_id, state: 'settled', settledMicroUsd: 1200, providerDrift: false }, error: null };
      }
      if (fn === 'course_ai_service_record_qualification_probe') {
        return { data: { runId: '77777777-7777-4777-8777-777777777777', status: 'in_progress' }, error: null };
      }
      if (fn === 'course_ai_service_mint_qualification_receipt') {
        return {
          data: {
            receiptId: '88888888-8888-4888-8888-888888888888',
            endpointId: 'openrouter-gpt-6-luna-azure',
            exactEndpointSlug: 'azure/eu-west',
            safetyRetention: false,
            digestSha256: 'f'.repeat(64),
            expiresAt: '2027-01-28T12:00:00Z',
          },
          error: null,
        };
      }
      throw new Error(`unexpected service rpc ${fn}`);
    },
  };

  let probeCall = 0;
  const matrixRes = await handleAdminStudioApi(
    makeReq({
      mode: 'run_matrix',
      endpointId: 'openrouter-gpt-6-luna-azure',
      exactEndpointSlug: 'azure/eu-west',
      regionOrTier: 'eu-west',
      stepUpConfirmed: true,
      reason: 'Qualify GPT-6 Luna Azure EU ZDR endpoint',
    }),
    { kind: 'qualify_endpoint' },
    async () => makeStudioClient('owner', makeOwnerOverviewRpc()),
    undefined,
    {
      qualifyDeps: {
        openRouterApiKey: 'sk-or-test-key',
        getServiceRpcClient: () => serviceRpc,
        fetchImpl: async (url, init) => {
          if (String(url).includes('/endpoints/zdr')) {
            return new Response(JSON.stringify(SAMPLE_ZDR_CATALOG), { status: 200 });
          }
          probeCall += 1;
          const sent = JSON.parse(init.body);
          assert.equal(sent.model, 'openai/gpt-6-luna');
          assert.deepEqual(sent.provider.only, ['azure/eu-west']);
          assert.equal(sent.provider.zdr, true);
          assert.equal(sent.provider.data_collection, 'deny');
          assert.equal(sent.provider.allow_fallbacks, false);
          assert.equal(sent.provider.require_parameters, true);

          const isProbe1 = probeCall === 1;
          const content = JSON.stringify({
            outcome: 'answer',
            reason: null,
            blocks: [
              {
                id: null,
                type: 'text_block',
                provenance: isProbe1 ? 'source' : 'general',
                derivedFrom: null,
                text: isProbe1
                  ? 'Le pointeur p contient une adresse et *p accede a la valeur.'
                  : probeCall === 2
                    ? 'La solution est y(x) = 3e^{2x} - 2.'
                    : 'قانون أوم هو U = R * I.',
                latex: null,
                units: null,
                steps: null,
                variant: null,
                title: null,
                caption: null,
                headers: null,
                rows: null,
                citations: isProbe1
                  ? [
                      {
                        spanId: 'qual-p1',
                        quote: "L'opérateur & récupère l'adresse, et *p accède à la valeur pointée (8).",
                      },
                    ]
                  : [],
              },
            ],
          });
          return new Response(
            JSON.stringify({
              id: `gen-qual-${probeCall}`,
              model: 'openai/gpt-6-luna',
              provider: 'Azure',
              choices: [{ finish_reason: 'stop', message: { content } }],
              usage: { prompt_tokens: 350, completion_tokens: 110, cost: 0.0005 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    },
  );
  assert.equal(matrixRes.status, 200);
  const matrixJson = await matrixRes.json();
  assert.equal(matrixJson.qualified, true);
  assert.equal(matrixJson.probes.length, 3);
  assert.equal(matrixJson.receipt.receiptId, '88888888-8888-4888-8888-888888888888');
  assert.equal(matrixJson.capabilityProfile.strictJsonSchemaSupported, true);
  assert.equal(serviceCalls.filter((c) => c.fn === 'course_ai_service_reserve_admin_probe').length, 3);
  assert.equal(serviceCalls.filter((c) => c.fn === 'course_ai_service_settle_admin_probe').length, 3);
  assert.equal(serviceCalls.filter((c) => c.fn === 'course_ai_service_record_qualification_probe').length, 3);
  assert.equal(serviceCalls.filter((c) => c.fn === 'course_ai_service_mint_qualification_receipt').length, 1);

  // 7. P3 regression: sub-1 TPS clamps to >= 1 (never 0) and reasoningTokens > 0 sets mandatory reasoning
  const capFromSlowReasoning = buildCapabilityProfileFromProbes({
    probe1: { ...matrixJson.probes[0], reasoningTokens: 400, tokensPerSec: 0.2 },
    probe2: { ...matrixJson.probes[1], reasoningTokens: 600, tokensPerSec: 0.3 },
    probe3: { ...matrixJson.probes[2], reasoningTokens: 300, tokensPerSec: 0.2 },
    supportsTemperature: false,
    supportsReasoningEffort: true,
    contextLength: 200_000,
  });
  assert.equal(capFromSlowReasoning.reasoningMode, 'mandatory');
  assert.equal(capFromSlowReasoning.temperatureSupported, false);
  assert.equal(capFromSlowReasoning.measuredTokensPerSec, 1);
  assert.ok(parseEndpointCapabilityProfile(capFromSlowReasoning) !== null);
});

test('upsert_endpoint calls v1 by default and additive v2 when exactEndpointSlug or qualificationReceiptId is supplied (F05)', async () => {
  const seenRpcs = [];
  const origin = 'https://admin.getstudy.app';
  const baseBody = {
    endpointId: 'openrouter-gpt-6-luna-azure',
    provider: 'Azure',
    modelRevision: 'openai/gpt-6-luna',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: true,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 500,
    maxRpm: 60,
    maxTpm: 100_000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-06-01T00:00:00Z',
    stepUpConfirmed: true,
    reason: 'Register GPT-6 Luna',
  };

  const callUpsert = (body) =>
    handleAdminStudioApi(
      new Request(`${origin}/api/admin/ai/endpoints`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify(body),
      }),
      { kind: 'upsert_endpoint' },
      async () =>
        makeStudioClient('owner', async (fn, args) => {
          seenRpcs.push({ fn, args });
          return { data: { endpointId: body.endpointId, approvalStatus: 'approved' }, error: null };
        }),
    );

  const r1 = await callUpsert(baseBody);
  assert.equal(r1.status, 200);
  assert.equal(seenRpcs[0].fn, 'course_ai_admin_upsert_endpoint');

  const r2 = await callUpsert({
    ...baseBody,
    exactEndpointSlug: 'azure/eu-west',
    safetyRetention: false,
    qualificationReceiptId: '88888888-8888-4888-8888-888888888888',
  });
  assert.equal(r2.status, 200);
  assert.equal(seenRpcs[1].fn, 'course_ai_admin_upsert_endpoint_v2');
  assert.equal(seenRpcs[1].args.p_exact_endpoint_slug, 'azure/eu-west');
  assert.equal(seenRpcs[1].args.p_qualification_receipt_id, '88888888-8888-4888-8888-888888888888');
});
