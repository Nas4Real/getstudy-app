import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateEndpointApproval } from '../src/lib/ai/gateway-policy.ts';
import {
  buildOpenRouterTutorRequest,
  dispatchTutorViaOpenRouter,
  interpretOpenRouterTransportOutcome,
} from '../src/lib/ai/openrouter-gateway.ts';
import {
  evaluatePrimaryRouteEligibility,
  executeCheckedWorkflow,
  executeRoutedTutorTurn,
} from '../src/lib/ai/model-router.ts';
import {
  intersectReleasePosture,
  parseActiveRoutingState,
  resolveDeploymentReleasePosture,
} from '../src/lib/ai/runtime-ledger.ts';
import { resolveLiveTutorRuntimeConfig, runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';
import { evaluateStagingIsolation } from './check-staging-isolation.mjs';

const NOW = new Date('2026-12-28T12:00:00Z');
const EXPIRES = '2027-01-15T00:00:00Z';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSpan() {
  const quote = 'Soit (u_n) une suite croissante et majorée; alors (u_n) converge.';
  return {
    id: 'doc1:p1:n1',
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: 'v1',
    sourceSha256: sha256('pdf-bytes'),
    parser: 'embedded_text',
    representationId: 'doc1:v1:p1:embedded_text',
    representationDigest: sha256('rep-1'),
    page: 1,
    start: 0,
    end: quote.length,
    quote,
    quoteSha256: sha256(quote),
  };
}

function makeEndpoint(overrides = {}) {
  return {
    endpointId: 'ep-primary',
    provider: 'DeepInfra',
    modelRevision: 'qwen/qwen-2.5-72b-instruct',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 200,
    outputNanoUsdPerToken: 600,
    maxRpm: 60,
    maxTpm: 100_000,
    maxConcurrency: 5,
    approvalStatus: 'approved',
    expiresAt: EXPIRES,
    ...overrides,
  };
}

function makeRoutingState(overrides = {}) {
  const primary = makeEndpoint();
  const backup = makeEndpoint({
    endpointId: 'ep-backup',
    provider: 'Fireworks',
    modelRevision: 'qwen/qwen-2.5-72b-instruct',
  });
  return {
    environment: 'production',
    generation: 1,
    activeRevisionId: 'rev-1',
    configSha256: sha256('cfg'),
    configJson: {
      schemaVersion: 'ai-studio-config-v1',
      routing: {
        routineTutorEndpointId: primary.endpointId,
        routineTutorBackupEndpointId: backup.endpointId,
      },
      retrieval: {
        embeddingSpaceId: 'e5-small-v1',
        denseFallbackEnabled: true,
        rrfK: 60,
        maxEvidenceSpans: 6,
      },
      prompts: {
        courseExplainerVersion: '1.0.0',
      },
      skills: {
        enabledBuiltins: ['course_explainer_v1'],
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
    },
    reviewCurrent: true,
    configValid: true,
    releasePosture: 'GO',
    canaryEligible: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint: primary,
    backupEndpoint: backup,
    budget: {
      periodKey: '2026-12',
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 500_000n,
    },
    ...overrides,
  };
}

test('PR A3 Fence 1: ask/route.ts SSE path has no pre_disclosure shortcut', () => {
  const src = readFileSync('src/app/api/assistant/ask/route.ts', 'utf8');
  assert.doesNotMatch(
    src,
    /if\s*\(\s*phase\s*===\s*['"]pre_disclosure['"]\s*\)\s*return\s*\{\s*authorized:\s*true\s*\}/,
    'SSE authorizeInputManifest must never bypass live Fence 1 on pre_disclosure',
  );
});

test('PR A3 Fence 1: executeRoutedTutorTurn refreshes live Fence 1 before primary AND before backup failover', async () => {
  const span = makeSpan();
  const state = makeRoutingState();
  const fenceCalls = [];
  const reservedKeys = [];

  // Mock fetch to return 503 on primary so failover policy attempts backup
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('upstream unavailable', { status: 503 });
  try {
    const ledger = {
      async reserve(input) {
        reservedKeys.push(input.idempotencyKey);
        return { attemptId: `att-${reservedKeys.length}`, reservedMicroUsd: 100n };
      },
      async claim(attemptId) {
        return { attemptId, state: 'sending' };
      },
      async settle(input) {
        return { attemptId: input.attemptId, state: input.outcome, settledMicroUsd: 0n, backupAuthorized: true };
      },
    };

    const result = await executeRoutedTutorTurn({
      question: 'Explique la convergence de (u_n).',
      route: 'standard',
      routingState: state,
      openRouterOrigin: 'https://openrouter.ai',
      openRouterApiKey: 'sk-or-test-key-1234567890',
      ledger,
      actor: {
        userId: 'user-1',
        runId: 'run-1',
        periodKey: '2026-12',
        baseIdempotencyKey: 'ask:idem-backup-fence',
      },
      canonicalSpans: [span],
      authorizePreDisclosure: async (role) => {
        fenceCalls.push(role);
        // Primary authorized; document/session revoked right before backup dispatch!
        if (role === 'backup') {
          return { authorized: false, reason: 'evidence_revoked' };
        }
        return { authorized: true };
      },
      now: () => NOW,
    });

    assert.deepEqual(fenceCalls, ['primary', 'backup']);
    assert.deepEqual(reservedKeys, ['ask:idem-backup-fence:primary'], 'revoked backup MUST NOT reserve or dispatch');
    assert.equal(result.mode, 'fallback_excerpts_only');
    assert.equal(result.authorizationRevoked, true);
    assert.equal(result.fallbackSpans.length, 0, 'revoked response must leak zero fallback spans');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PR A3 Fence 1: executeCheckedWorkflow fails closed in production if evaluateDeliveryFence is omitted', async () => {
  const prevVercelEnv = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = 'production';
  try {
    const res = await executeCheckedWorkflow({
      actor: { userId: 'u1', runId: 'r1', periodKey: '2026-12', idempotencyKey: 'idem-1' },
      question: 'Solve x^2 = 4',
      authorizedEvidenceTexts: ['x^2 = 4 => x = +-2'],
      criticSystemInstructions: 'Verify',
      snapshot: {
        snapshotId: 'snap-1',
        ownerId: 'u1',
        privacyEpoch: 1,
        authorizedDocumentIds: [],
        authorizedSourceDigests: [],
        authorizedOriginalCropDigests: [],
        canonicalProblemText: 'Solve x^2 = 4',
        problemDigest: sha256('Solve x^2 = 4'),
      },
      deliveryFence: {
        ownerId: 'u1',
        sessionLive: true,
        privacyEpoch: 1,
        authorizedDocumentIds: [],
        authorizedSourceDigests: [],
      },
      solverProfile: { endpointId: 's', provider: 'DeepInfra', modelFamily: 'qwen', modelRevision: 'qwen/a', region: 'eu', zdrEnforced: true, retentionPolicy: 'zero_retention' },
      criticProfile: { endpointId: 'c', provider: 'Fireworks', modelFamily: 'llama', modelRevision: 'meta/b', region: 'eu', zdrEnforced: true, retentionPolicy: 'zero_retention' },
      estSolverInputTokens: 100,
      estSolverOutputTokens: 100,
      estCriticInputTokens: 100,
      estCriticOutputTokens: 100,
      jointContextPreflight: {
        modelContextWindowTokens: 32_000,
        solverInputTokens: 100,
        solverMaxOutputTokens: 100,
        criticSystemAndEvidenceTokens: 100,
        criticMaxOutputTokens: 100,
      },
      envelopePort: {
        async reserveEnvelope() { throw new Error('must not reserve'); },
        async convertLeaf() { throw new Error('must not convert'); },
        async claimLeaf() { throw new Error('must not claim'); },
        async settleLeaf() { throw new Error('must not settle'); },
        async releaseEnvelope() { throw new Error('must not release'); },
      },
      solverAdapter: { async solve() { throw new Error('must not solve'); } },
      criticAdapter: { async verify() { throw new Error('must not verify'); } },
    });
    assert.equal(res.status, 'degraded_unverified');
    assert.equal(res.reason, 'live_delivery_fence_required_in_production');
    assert.equal(res.solverDispatched, false);
  } finally {
    if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevVercelEnv;
  }
});

test('PR A3 Strict ZDR: rejects safety_retention endpoints, sends provider.only, and blocks drifted provider prose after exact settlement', async () => {
  // 1. Reject Safety Retention & standard retention policies
  assert.equal(
    validateEndpointApproval(makeEndpoint({ retentionPolicy: 'safety_retention' }), NOW).ok,
    false,
  );
  assert.equal(
    validateEndpointApproval(makeEndpoint({ retentionPolicy: 'standard' }), NOW).ok,
    false,
  );

  // 2. Request payload enforces provider.only + provider.order + zdr:true + data_collection:'deny' + allow_fallbacks:false
  const span = makeSpan();
  const compiled = compileTutorPrompt({
    question: 'Explique la convergence.',
    skillId: 'course_explainer_v1',
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    evidence: [span],
    maxTotalChars: 8000,
  });
  const built = buildOpenRouterTutorRequest({
    endpoint: makeEndpoint({ provider: 'DeepInfra' }),
    compiledPrompt: compiled,
    maxOutputTokens: 400,
    now: NOW,
  });
  assert.deepEqual(built.body.provider, {
    order: ['DeepInfra'],
    only: ['DeepInfra'],
    allow_fallbacks: false,
    data_collection: 'deny',
    zdr: true,
    require_parameters: true,
  });

  // 3. Returned provider mismatch settles exact billed tokens AND blocks drifted provider prose
  const settledPayloads = [];
  const ledger = {
    async reserve() { return { attemptId: 'att-zdr-1', reservedMicroUsd: 200n }; },
    async claim(id) { return { attemptId: id, state: 'sending' }; },
    async settle(payload) {
      settledPayloads.push(payload);
      return { attemptId: payload.attemptId, state: 'settled', settledMicroUsd: 120n, backupAuthorized: false };
    },
  };
  const driftedTransport = {
    async sendChatCompletion() {
      return {
        kind: 'http_200',
        retryAfterSec: null,
        bodyText: JSON.stringify({
          id: 'gen-drift-1',
          model: 'qwen/qwen-2.5-72b-instruct',
          provider: 'UnapprovedRetentionHost',
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: '0.00012' },
          choices: [{ finish_reason: 'stop', message: { content: '{"status":"completed","blocks":[]}' } }],
        }),
      };
    },
  };

  const out = await dispatchTutorViaOpenRouter({
    origin: 'https://openrouter.ai',
    apiKey: 'sk-or-test-key-1234567890',
    endpoint: makeEndpoint({ provider: 'DeepInfra' }),
    compiledPrompt: compiled,
    canonicalSpans: [span],
    ledger,
    actor: { userId: 'u1', runId: 'r1', jobId: null, periodKey: '2026-12', idempotencyKey: 'idem-zdr-1' },
    route: 'standard',
    maxOutputTokens: 400,
    estInputTokens: 120,
    transport: driftedTransport,
    signal: new AbortController().signal,
    now: NOW,
  });

  assert.equal(settledPayloads.length, 1);
  assert.equal(settledPayloads[0].outcome, 'settled');
  assert.equal(settledPayloads[0].servedProvider, 'UnapprovedRetentionHost');
  assert.equal(settledPayloads[0].providerDrift, true);
  assert.equal(out.status, 'fallback_excerpts_only');
  assert.equal(out.reason, 'provider_drift_blocked');

  // Matching provider sets providerDrift = false
  const matchingInterp = interpretOpenRouterTransportOutcome(
    {
      kind: 'http_200',
      retryAfterSec: null,
      bodyText: JSON.stringify({
        id: 'gen-ok-1',
        model: 'qwen/qwen-2.5-72b-instruct',
        provider: 'deepinfra',
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: '0.00001' },
      }),
    },
    'qwen/qwen-2.5-72b-instruct',
    'DeepInfra',
  );
  assert.equal(matchingInterp.kind, 'billed');
  assert.equal(matchingInterp.receipt.servedProvider, 'deepinfra');
  assert.equal(matchingInterp.receipt.providerDrift, false);

  // Oversized (>120 chars) mismatched provider must STILL flag providerDrift=true (never bypass drift check!)
  const oversizedProvider = 'UnapprovedRetentionHost-' + 'X'.repeat(140);
  const oversizedInterp = interpretOpenRouterTransportOutcome(
    {
      kind: 'http_200',
      retryAfterSec: null,
      bodyText: JSON.stringify({
        id: 'gen-oversized-1',
        model: 'qwen/qwen-2.5-72b-instruct',
        provider: oversizedProvider,
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: '0.00001' },
      }),
    },
    'qwen/qwen-2.5-72b-instruct',
    'DeepInfra',
  );
  assert.equal(oversizedInterp.kind, 'billed');
  assert.equal(oversizedInterp.receipt.providerDrift, true);
  assert.equal(oversizedInterp.receipt.servedProvider.length, 120);
});

test('PR A3 3-state release posture (NO_GO | CANARY | GO) enforced in router eligibility and staging guard', () => {
  const baseEval = {
    route: 'standard',
    requiredEvidenceComplete: true,
    publishedConfig: makeRoutingState().configJson,
    actorPeriodKey: '2026-12',
    baseIdempotencyKey: 'ask:idem-posture',
    openRouterOrigin: 'https://openrouter.ai',
    openRouterApiKey: 'sk-or-test-key-1234567890',
    maxOutputTokens: 400,
    aborted: false,
    now: NOW,
  };

  const noGo = evaluatePrimaryRouteEligibility({
    ...baseEval,
    routingState: makeRoutingState({ releasePosture: 'NO_GO', canaryEligible: false }),
  });
  assert.equal(noGo.allowed, false);
  assert.equal(noGo.reason, 'release_posture_no_go');

  const canaryBlocked = evaluatePrimaryRouteEligibility({
    ...baseEval,
    routingState: makeRoutingState({ releasePosture: 'CANARY', canaryEligible: false }),
  });
  assert.equal(canaryBlocked.allowed, false);
  assert.equal(canaryBlocked.reason, 'canary_account_not_eligible');

  const canaryAllowed = evaluatePrimaryRouteEligibility({
    ...baseEval,
    routingState: makeRoutingState({ releasePosture: 'CANARY', canaryEligible: true }),
  });
  assert.equal(canaryAllowed.allowed, true);

  // Staging isolation guard 3-state posture rules
  const prodNoGoWithKey = evaluateStagingIsolation(
    { VERCEL_ENV: 'production', OPENROUTER_API_KEY: 'sk-or-x', GETSTUDY_AI_RELEASE_POSTURE: 'NO_GO' },
    { mode: 'vercel-build' },
  );
  assert.equal(prodNoGoWithKey.ok, false);

  const prodCanaryWithKey = evaluateStagingIsolation(
    { VERCEL_ENV: 'production', OPENROUTER_API_KEY: 'sk-or-x', GETSTUDY_AI_RELEASE_POSTURE: 'CANARY' },
    { mode: 'vercel-build' },
  );
  assert.equal(prodCanaryWithKey.ok, true);

  const stagingGoBlocked = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: 'https://stagingref0000000001.supabase.co',
      GETSTUDY_AI_RELEASE_POSTURE: 'GO',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(stagingGoBlocked.ok, false);

  const invalidPosture = evaluateStagingIsolation(
    { VERCEL_ENV: 'production', GETSTUDY_AI_RELEASE_POSTURE: 'YOLO' },
    { mode: 'vercel-build' },
  );
  assert.equal(invalidPosture.ok, false);

  // Fail-closed on missing or malformed DB releasePosture in production/staging
  const missingInProd = evaluatePrimaryRouteEligibility({
    ...baseEval,
    routingState: makeRoutingState({ environment: 'production', releasePosture: undefined, canaryEligible: true }),
  });
  assert.equal(missingInProd.allowed, false);
  assert.equal(missingInProd.reason, 'release_posture_no_go');

  const malformedParsed = parseActiveRoutingState({
    ...makeRoutingState({ environment: 'production' }),
    releasePosture: 'BROKEN',
  });
  assert.equal(malformedParsed, null, 'malformed releasePosture must fail closed to null');

  // Runtime deployment posture ∩ DB posture intersection (NO_GO < CANARY < GO)
  assert.equal(resolveDeploymentReleasePosture({ VERCEL: '1', VERCEL_ENV: 'production' }, 'production'), 'NO_GO');
  assert.equal(resolveDeploymentReleasePosture({ GETSTUDY_AI_RELEASE_POSTURE: 'INVALID' }, 'local'), 'NO_GO');
  assert.equal(intersectReleasePosture('NO_GO', 'GO'), 'NO_GO');
  assert.equal(intersectReleasePosture('CANARY', 'GO'), 'CANARY');
  assert.equal(intersectReleasePosture('GO', 'CANARY'), 'CANARY');

  const prodRuntimeCfg = resolveLiveTutorRuntimeConfig({
    VERCEL: '1',
    VERCEL_ENV: 'production',
    OPENROUTER_API_KEY: 'sk-or-test-key-1234567890',
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
    // GETSTUDY_AI_RELEASE_POSTURE omitted -> defaults to NO_GO even if DB reports GO
  });
  assert.equal(prodRuntimeCfg.releasePosture, 'NO_GO');
});

test('PR A3 Runtime posture intersection: runLiveRoutedTutorForAsk blocks production NO_GO deployment even if DB reports GO', async () => {
  const span = makeSpan();
  const state = makeRoutingState({ environment: 'production', releasePosture: 'GO', canaryEligible: true });
  let reserved = false;
  const mockRpc = {
    async rpc(fn) {
      if (fn === 'get_active_routing_state') {
        return { data: { ...state, budget: { ...state.budget, remainingBudgetMicroUsd: '500000' } }, error: null };
      }
      if (fn === 'reserve_attempt') {
        reserved = true;
      }
      return { data: null, error: null };
    },
  };
  const out = await runLiveRoutedTutorForAsk({
    question: 'Explique la convergence.',
    userId: '11111111-1111-4111-8111-111111111111',
    citations: [
      {
        documentId: span.documentId,
        title: 'Cours Maths.pdf',
        page: 1,
        passageNumber: 1,
        excerpt: span.quote,
        sourceVersion: span.sourceVersion,
        sourceSha256: span.sourceSha256,
        parser: span.parser,
        representationId: span.representationId,
        representationDigest: span.representationDigest,
        charStart: span.start,
        charEnd: span.end,
        quoteSha256: span.quoteSha256,
      },
    ],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    runtimeConfig: {
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'svc-key',
      openRouterApiKey: 'sk-or-test-key-1234567890',
      openRouterOrigin: 'https://openrouter.ai',
      allowLoopbackMock: false,
      environment: 'production',
      releasePosture: 'NO_GO',
    },
    serviceRpcClient: mockRpc,
    now: () => NOW,
  });
  assert.equal(out.mode, 'fallback_excerpts_only');
  assert.equal(out.reason, 'ai_disabled');
  assert.equal(reserved, false, 'deployment NO_GO must block before any ledger reservation');
});
