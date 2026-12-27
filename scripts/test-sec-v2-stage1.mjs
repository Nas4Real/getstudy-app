import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dispatchTutorViaOpenRouter } from '../src/lib/ai/openrouter-gateway.ts';
import { compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';
import { citationsToCanonicalSpans, runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { evaluateBackupFailoverDecision } from '../src/lib/ai/router/policy.ts';
import { estimateMultilingualPromptTokens, reconcilePromptTokenBudget } from '../src/lib/ai/router/shared.ts';
import { estimateConservativeTextUnits } from '../src/lib/ai/context-budget.ts';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const VALID_SOURCE_VERSION = '33333333-3333-4333-8333-333333333333';
const VALID_SOURCE_SHA256 = 'a'.repeat(64);

function makeSpan() {
  return citationsToCanonicalSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Physique',
      page: 1,
      passageNumber: 1,
      excerpt: 'La loi d Ohm: U = R * I (ch1)',
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
      sourceVersion: VALID_SOURCE_VERSION,
      sourceSha256: VALID_SOURCE_SHA256,
    },
  ])[0];
}

function approvedEndpoint(overrides = {}) {
  return {
    endpointId: 'ep-primary',
    provider: 'openrouter',
    modelRevision: 'openai/gpt-4.1-mini',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 150,
    outputNanoUsdPerToken: 600,
    maxRpm: 60,
    maxTpm: 100_000,
    maxConcurrency: 10,
    approvalStatus: 'approved',
    expiresAt: '2027-06-01T00:00:00.000Z',
    ...overrides,
  };
}

test('Stage 1 (#2): client abort after ledger.claim() MUST NOT abort outbound OpenRouter fetch or settle as uncertain', async () => {
  const span = makeSpan();
  const prompt = compileTutorPrompt({
    question: 'Explique U = R * I',
    skillId: 'course_explainer_v1',
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    evidence: [span],
    maxTotalChars: 24_000,
  });

  const clientAbort = new AbortController();
  let observedTransportSignalAborted = false;
  const settledOutcomes = [];

  const result = await dispatchTutorViaOpenRouter({
    origin: 'https://openrouter.ai',
    apiKey: 'sk-or-test-key',
    endpoint: approvedEndpoint(),
    compiledPrompt: prompt,
    canonicalSpans: [span],
    ledger: {
      async reserve() {
        return { attemptId: 'att-client-disconnect', reservedMicroUsd: 500n };
      },
      async claim() {
        return { attemptId: 'att-client-disconnect', state: 'sending' };
      },
      async settle(args) {
        settledOutcomes.push(args.outcome);
        return { attemptId: args.attemptId, state: args.outcome, settledMicroUsd: 250n };
      },
    },
    transport: {
      async sendChatCompletion(req) {
        // Simulate client disconnecting right after outbound request starts
        clientAbort.abort();
        observedTransportSignalAborted = req.signal.aborted;
        if (req.signal.aborted) {
          return { kind: 'transport_error' };
        }
        return {
          kind: 'http_200',
          retryAfterSec: null,
          bodyText: JSON.stringify({
            id: 'gen-completed-after-client-abort',
            model: 'openai/gpt-4.1-mini',
            usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.00025 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    answer_summary: 'U = R * I.',
                    callout_blocks: [
                      {
                        kind: 'definition',
                        title: 'Loi d Ohm',
                        text: 'La loi d Ohm: U = R * I (ch1)',
                        provenance: 'source',
                        citations: [span.id],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        };
      },
    },
    actor: { userId: 'u-1', runId: 'r-1', periodKey: '2026-12', idempotencyKey: 'sec-v2-abort-decouple' },
    route: 'standard',
    maxOutputTokens: 600,
    estInputTokens: 200,
    timeoutMs: 8000,
    signal: clientAbort.signal,
    now: NOW,
  });

  assert.equal(observedTransportSignalAborted, false, 'outbound fetch signal must be decoupled from client disconnect');
  assert.deepEqual(settledOutcomes, ['settled']);
  assert.notEqual(result.status, 'uncertain_quarantined');
});

test('Stage 1 (#1): runLiveRoutedTutorForAsk refuses dispatch before claim when providerBudgetMs < 4000ms', async () => {
  let reserveCalls = 0;
  const res = await runLiveRoutedTutorForAsk({
    question: 'Explique la loi d Ohm',
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [
      {
        documentId: '11111111-1111-4111-8111-111111111111',
        title: 'Physique',
        page: 1,
        passageNumber: 1,
        excerpt: 'La loi d Ohm: U = R * I (ch1)',
        mimeType: 'application/pdf',
        extractionMethod: 'embedded_text',
        sourceVersion: VALID_SOURCE_VERSION,
        sourceSha256: VALID_SOURCE_SHA256,
      },
    ],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    elapsedSecondsBeforeGeneration: 9.0,
    reserveSettlementBudgetMs: 2500, // 15000 - 9000 - 2500 = 3500ms < 4000ms floor
    runtimeConfig: {
      environment: 'local',
      openRouterApiKey: 'sk-or-test-key',
      openRouterOrigin: 'https://openrouter.ai',
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'test-key',
    },
    serviceRpcClient: {
      async rpc(fn) {
        if (fn === 'get_active_routing_state') {
          return {
            data: {
              environment: 'local',
              generation: 1,
              activeRevisionId: 'rev-1',
              configSha256: 'a'.repeat(64),
              reviewCurrent: true,
              configValid: true,
              configJson: {
                schemaVersion: 'ai-studio-config-v1',
                routing: { routineTutorEndpointId: 'ep-primary', routineTutorBackupEndpointId: null },
                retrieval: { embeddingSpaceId: 'e5-small-v1', denseFallbackEnabled: false, rrfK: 60, maxEvidenceSpans: 6 },
                prompts: { courseExplainerVersion: '1.0.0' },
                skills: { enabledBuiltins: ['course_explainer_v1'] },
                cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
                deferredCapabilities: { accountWritesEnabled: false, deepRouteEnabled: false, visualRouteEnabled: false, voiceEnabled: false, memoryEnabled: false },
              },
              primaryEndpoint: approvedEndpoint(),
              backupEndpoint: null,
              emergencyControls: {
                globalAiDisabled: false,
                externalInferenceDisabled: false,
                ingestionDisabled: false,
              },
              budget: {
                periodKey: '2026-12',
                remainingBudgetMicroUsd: 500_000,
                accountAiPaused: false,
              },
            },
            error: null,
          };
        }
        if (fn === 'reserve_attempt') {
          reserveCalls += 1;
          return { data: { error: 'should_not_have_reserved' }, error: null };
        }
        return { data: null, error: { message: `unexpected rpc: ${fn}` } };
      },
    },
    now: () => NOW,
  });

  assert.equal(res.mode, 'fallback_excerpts_only');
  assert.equal(res.reason, 'temporarily_unavailable');
  assert.equal(reserveCalls, 0, 'must degrade before reserving/claiming a doomed <4s attempt');
});

test('Stage 1 (#1): ask/route.ts caps readBody at <= 2500ms and starts generation clock after readBody', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/app/api/assistant/ask/route.ts'), 'utf8');
  assert.ok(
    src.includes('AbortSignal.timeout(2500)'),
    'readBody timeout must be tightened to 2500ms',
  );
  assert.ok(
    src.includes('routeStartMs'),
    'route budget clock must start after readBody completes',
  );
});

test('Stage 1 (#28): evaluateBackupFailoverDecision deducts primaryElapsedMs from caller timeoutMs', () => {
  const primaryEp = approvedEndpoint({ endpointId: 'ep-primary' });
  const backupEp = approvedEndpoint({ endpointId: 'ep-backup', provider: 'anthropic', modelRevision: 'anthropic/claude-3.5-haiku' });
  const baseInput = {
    mvpRoute: 'standard',
    primaryResult: { status: 'provider_failed', httpStatus: 503, backupEligible: true },
    primaryEndpoint: primaryEp,
    publishedConfig: {
      routing: { routineTutorEndpointId: 'ep-primary', routineTutorBackupEndpointId: 'ep-backup' },
      featureFlags: { externalInferenceEnabled: true },
    },
    routingState: {
      environment: 'local',
      backupEndpoint: backupEp,
      budget: { periodKey: '2026-12', remainingBudgetMicroUsd: 500_000n, accountAiPaused: false },
    },
    estInputTokens: 300,
    maxOutputTokens: 600,
    elapsedBefore: 1,
    plansPerRound: [1],
    newSubquestions: 0,
    startMs: 1_000_000,
    timeoutMs: 5_000,
    aborted: false,
  };

  // Primary took 4000ms out of caller's 5000ms timeoutMs -> only 1000ms left (< 1500ms minimum) -> MUST DENY!
  const denied = evaluateBackupFailoverDecision({
    ...baseInput,
    nowBackup: new Date(1_004_000),
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'backup_route_deadline_exceeded');

  // Primary took 2000ms out of caller's 5000ms timeoutMs -> 3000ms left -> backupTimeoutMs <= 3000ms
  const allowed = evaluateBackupFailoverDecision({
    ...baseInput,
    nowBackup: new Date(1_002_000),
  });
  assert.equal(allowed.allowed, true);
  if (allowed.allowed) {
    assert.ok(allowed.backupTimeoutMs <= 3_000, `expected backupTimeoutMs <= 3000, got ${allowed.backupTimeoutMs}`);
  }
});

test('Stage 1 (#29 & #23): conservative token estimators never severely underestimate CJK, emoji, Cyrillic, Greek, or dense LaTeX/JSON', () => {
  const cjk = '微积分基本定理表明微分与积分互为逆运算。'.repeat(200);
  const emoji = '🚀🔥🧠📐∑∫'.repeat(400);
  const cyrillic = 'Дифференциальное уравнение второго порядка. '.repeat(200);
  const greekMath = '∀ε>0 ∃δ>0: |x-x₀|<δ ⇒ |f(x)-L|<ε. '.repeat(200);

  for (const [label, sample] of [
    ['cjk', cjk],
    ['emoji', emoji],
    ['cyrillic', cyrillic],
    ['greekMath', greekMath],
  ]) {
    const utf8Bytes = Buffer.byteLength(sample, 'utf8');
    const est = estimateMultilingualPromptTokens(sample);
    assert.ok(
      est.tokens >= Math.ceil(utf8Bytes / 2),
      `${label}: expected tokens (${est.tokens}) >= ceil(utf8Bytes/2) (${Math.ceil(utf8Bytes / 2)})`,
    );
  }

  // Dense CJK/emoji 12,000-char prompt must trip 8000-token opMaxInput budget
  const budgetRes = reconcilePromptTokenBudget({
    promptText: '微积分公式'.repeat(2400), // 12,000 chars = 36,000 UTF-8 bytes -> >= 18,000 tokens
    maxOutputTokens: 800,
  });
  assert.equal(budgetRes.allowed, false);
  assert.equal(budgetRes.reason, 'operation_input_token_budget_exceeded');

  // Critic fallback estimator uses <= 1.5 bytes/token worst-case bound for dense LaTeX/JSON (#23)
  const denseLatex = '\\frac{\\partial^2 u}{\\partial t^2} = c^2 \\nabla^2 u'.repeat(50);
  const latexBytes = Buffer.byteLength(denseLatex, 'utf8');
  assert.ok(
    estimateConservativeTextUnits(denseLatex) >= Math.ceil(latexBytes / 1.5),
    'critic fallback estimator must bound dense LaTeX at <= 1.5 bytes/token',
  );
});

import {
  getSupabaseServerCookieOptions,
  hasVerifiedMfaFactor,
  isSafePostAuthNextPath,
  requireVerifiedSession,
} from '../src/lib/auth/session-assurance.ts';

test('Stage 1 (#35): getSupabaseServerCookieOptions sets Secure in production and false otherwise', () => {
  assert.deepEqual(getSupabaseServerCookieOptions('production'), { secure: true });
  assert.deepEqual(getSupabaseServerCookieOptions('development'), { secure: false });
  assert.deepEqual(getSupabaseServerCookieOptions('test'), { secure: false });
});

test('Stage 1 (#3): isSafePostAuthNextPath blocks open redirects and allows internal workspace/admin routes', () => {
  assert.equal(isSafePostAuthNextPath('/dashboard'), '/dashboard');
  assert.equal(isSafePostAuthNextPath('/admin/safety?tab=logs'), '/admin/safety?tab=logs');
  assert.equal(isSafePostAuthNextPath('https://evil.example/phish'), '/dashboard');
  assert.equal(isSafePostAuthNextPath('//evil.example/phish'), '/dashboard');
  assert.equal(isSafePostAuthNextPath('/dashboard\\evil'), '/dashboard');
  assert.equal(isSafePostAuthNextPath('/unlisted-route'), '/dashboard');
});

test('Stage 1 (#3, #21, #36): requireVerifiedSession rejects anonymous, aal1-with-MFA, mismatched claims, and allows aal2', async () => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const sid = '22222222-2222-4222-8222-222222222222';

  // Anonymous rejected
  const anonRes = await requireVerifiedSession({
    auth: {
      getUser: async () => ({ data: { user: { id: uid, is_anonymous: true, factors: [] } }, error: null }),
      getClaims: async () => ({ data: { claims: { sub: uid, is_anonymous: true, aal: 'aal1', session_id: sid } }, error: null }),
    },
  });
  assert.equal(anonRes.ok, false);
  if (!anonRes.ok) assert.equal(anonRes.reason, 'anonymous');

  // Verified MFA factor with aal1 MUST FAIL CLOSED (403 mfa_aal2_required)
  const mfaBypassRes = await requireVerifiedSession({
    auth: {
      getUser: async () => ({
        data: { user: { id: uid, is_anonymous: false, factors: [{ status: 'verified', factor_type: 'totp' }] } },
        error: null,
      }),
      getClaims: async () => ({
        data: { claims: { sub: uid, is_anonymous: false, aal: 'aal1', session_id: sid } },
        error: null,
      }),
    },
  });
  assert.equal(mfaBypassRes.ok, false);
  if (!mfaBypassRes.ok) {
    assert.equal(mfaBypassRes.reason, 'mfa_aal2_required');
    assert.equal(mfaBypassRes.status, 403);
  }

  // Verified MFA factor with claims error fails closed
  const mfaClaimsErr = await requireVerifiedSession({
    auth: {
      getUser: async () => ({
        data: { user: { id: uid, is_anonymous: false, factors: [{ status: 'verified', factor_type: 'totp' }] } },
        error: null,
      }),
      getClaims: async () => ({ data: null, error: { message: 'jwks_unavailable' } }),
    },
  });
  assert.equal(mfaClaimsErr.ok, false);
  if (!mfaClaimsErr.ok) assert.equal(mfaClaimsErr.reason, 'mfa_aal2_required');

  // Mismatched sub between getUser and getClaims rejected
  const mismatch = await requireVerifiedSession({
    auth: {
      getUser: async () => ({ data: { user: { id: uid, is_anonymous: false, factors: [] } }, error: null }),
      getClaims: async () => ({
        data: { claims: { sub: '99999999-9999-4999-8999-999999999999', is_anonymous: false, aal: 'aal1', session_id: sid } },
        error: null,
      }),
    },
  });
  assert.equal(mismatch.ok, false);

  // Verified MFA factor WITH aal2 passes and returns bound sessionId
  const mfaOk = await requireVerifiedSession({
    auth: {
      getUser: async () => ({
        data: { user: { id: uid, is_anonymous: false, factors: [{ status: 'verified', factor_type: 'totp' }] } },
        error: null,
      }),
      getClaims: async () => ({
        data: { claims: { sub: uid, is_anonymous: false, aal: 'aal2', session_id: sid } },
        error: null,
      }),
    },
  });
  assert.equal(mfaOk.ok, true);
  if (mfaOk.ok) {
    assert.equal(mfaOk.aal, 'aal2');
    assert.equal(mfaOk.sessionId, sid);
  }

  assert.equal(hasVerifiedMfaFactor({ factors: [{ status: 'unverified' }] }), false);
  assert.equal(hasVerifiedMfaFactor({ factors: [{ status: 'verified' }] }), true);
});
