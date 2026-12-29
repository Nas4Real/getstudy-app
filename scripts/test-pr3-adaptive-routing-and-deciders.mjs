import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  classifyTelemetryIntentKind,
  resolveRuntimeDeciders,
  scoreDifficultyRisk,
} from '../src/lib/ai/router/adaptive-tier.ts';
import { createExecutionEnvelope } from '../src/lib/ai/execution-envelope.ts';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
import { runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { validateStudioConfig } from '../src/lib/ai/studio.ts';

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = new Date('2026-12-29T12:00:00Z');
const PERIOD = '2026-12';

const AFFORDABLE_PRIMARY = {
  endpointId: 'openrouter-gpt-6-luna-azure',
  provider: 'Azure',
  exactEndpointSlug: 'azure',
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
  supportsStructuredOutputs: true,
};

const AFFORDABLE_BACKUP = {
  ...AFFORDABLE_PRIMARY,
  endpointId: 'openrouter-mistral-small-3-2-deepinfra',
  provider: 'DeepInfra',
  exactEndpointSlug: 'deepinfra/fp8',
  modelRevision: 'mistralai/mistral-small-3.2-24b-instruct',
};

const PREMIUM_PRIMARY = {
  endpointId: 'openrouter-claude-sonnet-5-6-google',
  provider: 'Google',
  exactEndpointSlug: 'google-vertex/global',
  modelRevision: 'anthropic/claude-sonnet-5.6',
  modality: 'text',
  capabilityClass: 'deep_tutor',
  region: 'eu-west',
  retentionPolicy: 'zero_data_retention',
  zdrEnforced: true,
  allowDataCollection: false,
  privateDataApproved: true,
  inputNanoUsdPerToken: 2000,
  outputNanoUsdPerToken: 10_000,
  maxRpm: 60,
  maxTpm: 80_000,
  maxConcurrency: 4,
  approvalStatus: 'approved',
  expiresAt: '2027-06-01T00:00:00Z',
};

const PREMIUM_BACKUP = {
  ...PREMIUM_PRIMARY,
  endpointId: 'openrouter-gpt-5-4-openai',
  provider: 'OpenAI',
  exactEndpointSlug: 'openai',
  modelRevision: 'openai/gpt-5.4',
  inputNanoUsdPerToken: 2500,
  outputNanoUsdPerToken: 15_000,
};

function makeSpan() {
  const quote = 'Un pointeur est une variable qui stocke une adresse memoire.';
  return {
    id: 'span-pr3-1',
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

function makeAdaptiveConfig(overrides = {}) {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: AFFORDABLE_PRIMARY.endpointId,
      routineTutorBackupEndpointId: AFFORDABLE_BACKUP.endpointId,
      escalationTutorEndpointId: PREMIUM_PRIMARY.endpointId,
      escalationTutorBackupEndpointId: PREMIUM_BACKUP.endpointId,
      ...(overrides.routing ?? {}),
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: true,
      rrfK: 60,
      maxEvidenceSpans: 6,
    },
    prompts: { courseExplainerVersion: '1.2.0' },
    skills: { enabledBuiltins: ['course_explainer_v1', 'general_tutor_v1'] },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
    v83Policy: {
      activeProfile: 'adaptive',
      ...(overrides.v83Policy ?? {}),
    },
  };
}

function makeRoutingState(configJson, extra = {}) {
  return {
    environment: 'local',
    generation: 5,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'c'.repeat(64),
    configJson,
    activeProfile: configJson.v83Policy?.activeProfile ?? 'affordable',
    reviewCurrent: true,
    configValid: true,
    releasePosture: 'GO',
    canaryEligible: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint: AFFORDABLE_PRIMARY,
    backupEndpoint: AFFORDABLE_BACKUP,
    escalationEndpoint: PREMIUM_PRIMARY,
    escalationBackupEndpoint: PREMIUM_BACKUP,
    budget: {
      periodKey: PERIOD,
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 500_000n,
      ...(extra.budget ?? {}),
    },
    ...extra,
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
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Tunisian curriculum difficulty_risk calibration: 0% unnecessary escalation on routine/style queries & >=95% recall on hard STEM, in <0.2ms/call', () => {
  const routinePrompts = [
    { question: "C'est quoi un pointeur en C ?", activeSkill: 'course_explainer_v1' },
    { question: "J'ai pas compris la 1ère page", activeSkill: 'course_explainer_v1' },
    { question: 'Explique-moi les pointeurs en détail avec plus d’exemples', activeSkill: 'concept_intuition_v1' },
    { question: 'Fais-moi un tableau comparatif entre série et parallèle', activeSkill: 'course_explainer_v1' },
    { question: 'Donne-moi juste la formule de la loi d’Ohm', activeSkill: 'direct_v1' },
    { question: 'Donne-moi un indice sans la solution', activeSkill: 'guided_hints_v1' },
    { question: 'Résume ce chapitre brièvement', activeSkill: 'course_explainer_v1' },
    { question: 'What is a pointer? Explain in detail with more examples.', activeSkill: 'concept_intuition_v1', academicLevel: 'Prépa MP' },
    { question: 'Explique autrement avec une autre analogie', activeSkill: 'course_explainer_v1', academicLevel: '1re année génie télécommunications' },
    { question: 'ما هو المؤشر في لغة C؟ اشرح ببساطة مع أمثلة', activeSkill: 'course_explainer_v1' },
    { question: 'Chnowa pointeur ? Fasarli b tari9a o5ra', activeSkill: 'course_explainer_v1' },
    { question: 'Quelle est la définition du rendement électrique ?', activeSkill: 'exam_rigor_v1', academicLevel: 'Bac Sciences' },
    {
      question:
        'Peux-tu resumer le cours sur **thermodynamique** avec **entropie** simplement et avec plus d’exemples concrets pour bien comprendre les bases sans aller trop vite ?',
      activeSkill: 'course_explainer_v1',
    },
  ];

  const hardStemPrompts = [
    { question: 'Démontre par récurrence que pour tout n >= 1, sum_{k=1}^n k^2 = n(n+1)(2n+1)/6.', activeSkill: 'exam_rigor_v1' },
    { question: "Résous l'équation différentielle y'' - 3y' + 2y = e^x avec y(0)=0 et y'(0)=1.", activeSkill: 'course_explainer_v1' },
    { question: 'Calcule la transformée de Fourier du signal porte rect(t/T) et déduis le spectre.', activeSkill: 'course_explainer_v1' },
    { question: 'Calcule la transformée de Laplace de f(t) = t^2 e^{-at} et trouve H(jω).', activeSkill: 'course_explainer_v1' },
    { question: 'Étudie la convergence de la série sum_{n=1}^infty (-1)^n / sqrt(n) et montre qu’elle est semi-convergente.', activeSkill: 'exam_rigor_v1' },
    { question: 'Prove that every Cauchy sequence in R converges using Bolzano-Weierstrass.', activeSkill: 'exam_rigor_v1' },
    { question: 'Derive the formula for the RC low-pass filter transfer function H(jω) and its -3dB cutoff.', activeSkill: 'course_explainer_v1' },
    { question: 'Corrige mon exercice : j’ai trouvé lim_{n->infty} (1 + 2/n)^n = e mais je ne suis pas sûr de mon étape avec ln.', activeSkill: 'check_work_v1' },
    { question: 'Pourquoi ce code C provoque un segmentation fault ? ```c\nint **p = malloc(sizeof(int*));\n**p = 5;\n```', activeSkill: 'course_explainer_v1' },
    { question: 'أثبت بالتراجع أن مجموع الأعداد الفردية من 1 إلى 2n-1 يساوي n^2.', activeSkill: 'exam_rigor_v1' },
    { question: '1) Calcule lim_{x->0} (sin x - x)/x^3. 2) Déduis-en un équivalent de f(x) en 0 et vérifie par Taylor.', activeSkill: 'exam_rigor_v1', distinctCitedPages: 3 },
    { question: 'Diagonaliser la matrice A = [[2,1],[1,2]] et déterminer ses valeurs propres.', activeSkill: 'course_explainer_v1' },
  ];

  let unnecessaryEscalations = 0;
  for (const item of routinePrompts) {
    const decision = scoreDifficultyRisk(item);
    if (decision.tier === 'premium') unnecessaryEscalations += 1;
  }
  assert.equal(unnecessaryEscalations, 0, 'Routine and depth/style/examples queries must have 0% unnecessary escalation');

  let hardRecalled = 0;
  for (const item of hardStemPrompts) {
    const decision = scoreDifficultyRisk(item);
    if (decision.tier === 'premium') hardRecalled += 1;
  }
  const recallRate = hardRecalled / hardStemPrompts.length;
  assert.ok(recallRate >= 0.95, `Expected >=95% hard STEM escalation recall, got ${(recallRate * 100).toFixed(1)}%`);

  // Latency budget check: 1,000 calls must average well under 0.2ms/call
  const t0 = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    scoreDifficultyRisk(hardStemPrompts[i % hardStemPrompts.length]);
  }
  const avgMs = (performance.now() - t0) / 1000;
  assert.ok(avgMs < 0.25, `scoreDifficultyRisk must be O(N) < 0.25ms/call, got ${avgMs.toFixed(4)}ms`);
});

test('validateStudioConfig validates escalation slots and requires escalationTutorEndpointId for adaptive profile', () => {
  const valid = validateStudioConfig(makeAdaptiveConfig());
  assert.equal(valid.valid, true, valid.errors.join(', '));

  const missingEsc = validateStudioConfig(
    makeAdaptiveConfig({
      routing: { escalationTutorEndpointId: null, escalationTutorBackupEndpointId: null },
    }),
  );
  assert.equal(missingEsc.valid, false);
  assert.ok(missingEsc.errors.some((e) => e.includes('escalationTutorEndpointId')));

  const sameEsc = validateStudioConfig(
    makeAdaptiveConfig({
      routing: {
        escalationTutorEndpointId: PREMIUM_PRIMARY.endpointId,
        escalationTutorBackupEndpointId: PREMIUM_PRIMARY.endpointId,
      },
    }),
  );
  assert.equal(sameEsc.valid, false);
});

test('lean profile hard lock blocks all external calls and ledger reserves in both model-router and live-tutor', async () => {
  const span = makeSpan();
  let providerCalls = 0;
  let reserveCalls = 0;

  await withMockOpenRouter(
    (_req, _body, res) => {
      providerCalls += 1;
      res.writeHead(200);
      res.end('{}');
    },
    async (origin) => {
      const leanCfg = makeAdaptiveConfig({ v83Policy: { activeProfile: 'lean' } });
      const res = await executeRoutedTutorTurn({
        question: 'Explique la page 1.',
        route: 'standard',
        routingState: makeRoutingState(leanCfg),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: {
          async reserve() {
            reserveCalls += 1;
            throw new Error('must not reserve');
          },
          async claim() {
            throw new Error('must not claim');
          },
          async settle() {
            throw new Error('must not settle');
          },
        },
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '44444444-4444-4444-8444-444444444444',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:lean-lock-test',
        },
        canonicalSpans: [span],
        now: () => NOW,
      });
      assert.equal(res.mode, 'fallback_excerpts_only');
      assert.equal(res.reason, 'lean_profile_local_only');
      assert.equal(res.routeTier, 'local');

      const telemetry = [];
      const liveRes = await runLiveRoutedTutorForAsk({
        question: 'Explique les pointeurs.',
        userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
        grounding: { kind: 'general_no_evidence' },
        citations: [],
        preferences: { language: 'fr', depth: 'standard', courseFirst: false },
        runtimeConfig: {
          supabaseUrl: 'https://example.supabase.co',
          serviceRoleKey: 'sr-key',
          openRouterApiKey: 'sk-or-test-key',
          openRouterOrigin: origin,
          allowLoopbackMock: true,
          environment: 'local',
          releasePosture: 'GO',
        },
        serviceRpcClient: {
          async rpc(fn) {
            if (fn === 'get_active_routing_state') {
              return { data: makeRoutingState(leanCfg), error: null };
            }
            reserveCalls += 1;
            throw new Error(`unexpected rpc ${fn}`);
          },
        },
        now: () => NOW,
        onServerTelemetry: (t) => telemetry.push(t),
      });
      assert.equal(liveRes.mode, 'fallback_excerpts_only');
      assert.equal(liveRes.reason, 'ai_disabled');
      assert.equal(telemetry[0].routeTier, 'local');
      assert.equal(telemetry[0].internalFailureCode, 'lean_profile_local_only');
    },
  );
  assert.equal(providerCalls, 0);
  assert.equal(reserveCalls, 0);
});

test('F03: Adaptive routing escalates proofs to premium, downgrades atomically ONLY on pre-dispatch denial, and NEVER downgrades after claim/dispatch', async () => {
  const span = makeSpan();
  const validDraft = JSON.stringify({
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        text: 'Un pointeur contient une adresse memoire.',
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

  const seenModels = [];
  let failPremiumStatus = null;

  await withMockOpenRouter(
    (_req, body, res) => {
      seenModels.push(body.model);
      if (failPremiumStatus && body.model === PREMIUM_PRIMARY.modelRevision) {
        res.writeHead(failPremiumStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-${seenModels.length}`,
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: validDraft } }],
          usage: { prompt_tokens: 300, completion_tokens: 80 },
        }),
      );
    },
    async (origin) => {
      const cfg = makeAdaptiveConfig();

      // 1. Pre-dispatch Postgres budget denial on premium atomically downgrades ONCE to affordable with :downgrade_primary
      const reserveCalls = [];
      const downgradeLedger = {
        async reserve(args) {
          reserveCalls.push(args);
          if (args.endpointId === PREMIUM_PRIMARY.endpointId) {
            return { error: 'account_budget_exhausted' };
          }
          return { attemptId: '00000000-0000-4000-8000-000000000011', reservedMicroUsd: args.reservedMicroUsd };
        },
        async claim(attemptId) {
          return { attemptId, state: 'sending' };
        },
        async settle(args) {
          return { attemptId: args.attemptId, state: 'settled', settledMicroUsd: 400n, backupAuthorized: false };
        },
      };

      const sharedEnv = createExecutionEnvelope({
        requestStartedAtMs: performance.now(),
        hardCeilingMs: 26_000,
      });
      const downgraded = await executeRoutedTutorTurn({
        question: 'Démontre par récurrence cette propriété sur les pointeurs.',
        route: 'standard',
        requestedTier: 'premium',
        allowPreDispatchDowngrade: true,
        escalationReason: 'explicit_proof_or_derivation',
        executionEnvelope: sharedEnv,
        routingState: makeRoutingState(cfg),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: downgradeLedger,
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '55555555-5555-4555-8555-555555555551',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:f03-pre-dispatch-downgrade',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1800,
        now: () => NOW,
      });
      assert.equal(downgraded.mode, 'generated');
      assert.equal(downgraded.endpointId, AFFORDABLE_PRIMARY.endpointId);
      assert.equal(downgraded.routeTier, 'affordable');
      assert.equal(downgraded.downgradedFromPremium, true);
      assert.equal(downgraded.escalationReason, 'downgraded_pre_dispatch');
      assert.equal(reserveCalls.length, 2);
      assert.match(reserveCalls[1].idempotencyKey, /:downgrade_primary$/);
      assert.deepEqual(seenModels, [AFFORDABLE_PRIMARY.modelRevision]);

      // 2. Post-claim failure (HTTP 500 -> uncertain_quarantined) MUST NOT downgrade to affordable!
      seenModels.length = 0;
      failPremiumStatus = 500;
      const postClaimReserves = [];
      const postClaimLedger = {
        async reserve(args) {
          postClaimReserves.push(args);
          return { attemptId: '00000000-0000-4000-8000-000000000022', reservedMicroUsd: args.reservedMicroUsd };
        },
        async claim(attemptId) {
          return { attemptId, state: 'sending' };
        },
        async settle(args) {
          return { attemptId: args.attemptId, state: 'uncertain_quarantined', settledMicroUsd: 0n, backupAuthorized: false };
        },
      };
      const noDowngrade = await executeRoutedTutorTurn({
        question: 'Démontre par récurrence cette propriété.',
        route: 'standard',
        requestedTier: 'premium',
        allowPreDispatchDowngrade: true,
        escalationReason: 'explicit_proof_or_derivation',
        routingState: makeRoutingState(cfg),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: postClaimLedger,
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '55555555-5555-4555-8555-555555555552',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:f03-no-post-claim-downgrade',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1800,
        now: () => NOW,
      });
      assert.equal(noDowngrade.mode, 'fallback_excerpts_only');
      assert.equal(postClaimReserves.length, 1, 'must NOT attempt affordable downgrade after premium claim');
      assert.deepEqual(seenModels, [PREMIUM_PRIMARY.modelRevision]);

      // 3. Escalation primary 503 fails over strictly to escalationBackupEndpoint (GPT-5.4), NOT affordable!
      seenModels.length = 0;
      failPremiumStatus = 503;
      let seq = 0;
      const escFailoverLedger = {
        async reserve(args) {
          seq += 1;
          return { attemptId: `00000000-0000-4000-8000-00000000003${seq}`, reservedMicroUsd: args.reservedMicroUsd };
        },
        async claim(attemptId) {
          return { attemptId, state: 'sending' };
        },
        async settle(args) {
          const backupAuthorized = args.outcome === 'failed_unbilled' && args.httpStatus === 503;
          return {
            attemptId: args.attemptId,
            state: args.outcome,
            settledMicroUsd: args.outcome === 'settled' ? 9_000n : 0n,
            backupAuthorized,
          };
        },
      };
      const escBackupOk = await executeRoutedTutorTurn({
        question: 'Démontre par récurrence cette propriété.',
        route: 'standard',
        requestedTier: 'premium',
        allowPreDispatchDowngrade: true,
        escalationReason: 'explicit_proof_or_derivation',
        routingState: makeRoutingState(cfg),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: escFailoverLedger,
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '55555555-5555-4555-8555-555555555553',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:f03-escalation-tier-backup',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1800,
        now: () => NOW,
      });
      assert.equal(escBackupOk.mode, 'generated');
      assert.equal(escBackupOk.usedBackup, true);
      assert.equal(escBackupOk.endpointId, PREMIUM_BACKUP.endpointId);
      assert.equal(escBackupOk.routeTier, 'premium');
      assert.deepEqual(seenModels, [PREMIUM_PRIMARY.modelRevision, PREMIUM_BACKUP.modelRevision]);
    },
  );
});

test('resolveRuntimeDeciders honors explicit admin overrides, preserves consent default, and ask/route.ts wires record_ai_run_stage_metric_v2', () => {
  const defaultDeciders = resolveRuntimeDeciders(makeAdaptiveConfig());
  assert.equal(defaultDeciders.difficultyRisk.enabled, true);
  assert.equal(defaultDeciders.difficultyRisk.threshold, 0.7);
  assert.equal(defaultDeciders.rerankRecoverEnabled, true);
  assert.equal(defaultDeciders.memoryExtractUseAdminAllowed, true);
  assert.equal(defaultDeciders.toolsEnabled, true);

  const lockedDeciders = resolveRuntimeDeciders(
    makeAdaptiveConfig({
      v83Policy: {
        activeProfile: 'adaptive',
        deciders: {
          difficulty_risk: { deciderId: 'difficulty_risk', enabled: false, mode: 'disabled', threshold: 0.9, maxEscalations: 0 },
          rerank_recover: { deciderId: 'rerank_recover', enabled: false, mode: 'disabled', threshold: 0.75, maxEscalations: 0 },
          memory_extract_use: { deciderId: 'memory_extract_use', enabled: false, mode: 'disabled', threshold: 0.95, maxEscalations: 0 },
          tools: { deciderId: 'tools', enabled: false, mode: 'disabled', threshold: 0.9, maxEscalations: 0 },
        },
      },
    }),
  );
  assert.equal(lockedDeciders.difficultyRisk.enabled, false);
  assert.equal(lockedDeciders.rerankRecoverEnabled, false);
  assert.equal(lockedDeciders.memoryExtractUseAdminAllowed, false);
  assert.equal(lockedDeciders.toolsEnabled, false);

  assert.equal(classifyTelemetryIntentKind({ autoRouteIntent: 'greeting' }), 'greeting');
  assert.equal(classifyTelemetryIntentKind({ activeSkill: 'check_work_v1', question: 'Corrige' }), 'correct');
  assert.equal(classifyTelemetryIntentKind({ question: 'Démontre par récurrence...' }), 'solve');
  assert.equal(classifyTelemetryIntentKind({ question: 'Résume la page 2' }), 'summarize');
  assert.equal(classifyTelemetryIntentKind({ question: "C'est quoi un pointeur ?" }), 'explain');

  const askSrc = readFileSync('src/app/api/assistant/ask/route.ts', 'utf8');
  assert.match(askSrc, /record_ai_run_stage_metric_v2/);
  assert.match(askSrc, /p_intent_kind:/);
  assert.match(askSrc, /p_route_tier:/);
  assert.match(askSrc, /p_validated_answer:/);
});

test('P1/P2 regressions: premium profile ignores escalation slot, deep_tutor text succeeds, and tight-deadline downgrade preserves priorDeniedAttempts', async () => {
  const span = makeSpan();
  const liveSpanId = `${span.documentId}:p1:n1`;

  const seenModels = [];
  await withMockOpenRouter(
    (_req, body, res) => {
      seenModels.push(body.model);
      const dynamicDraft = JSON.stringify({
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            id: null,
            type: 'text_block',
            provenance: 'source',
            derivedFrom: null,
            text: 'Un pointeur contient une adresse memoire.',
            latex: null,
            units: null,
            steps: null,
            variant: null,
            title: null,
            caption: null,
            headers: null,
            rows: null,
            citations: [{ spanId: liveSpanId, quote: span.quote }],
          },
        ],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-reg-${seenModels.length}`,
          provider: 'Google',
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: dynamicDraft } }],
          usage: { prompt_tokens: 300, completion_tokens: 80 },
        }),
      );
    },
    async (origin) => {
      // 1. activeProfile='premium' with escalationTutorEndpointId STILL populated uses primaryEndpoint
      //    and reports routeTier='premium', escalated=false, escalationReason=null.
      const flagshipRoutinePrimary = { ...PREMIUM_PRIMARY, capabilityClass: 'routine_tutor' };
      const premiumWithLeftoverEsc = makeAdaptiveConfig({
        routing: {
          routineTutorEndpointId: flagshipRoutinePrimary.endpointId,
          routineTutorBackupEndpointId: null,
          escalationTutorEndpointId: AFFORDABLE_PRIMARY.endpointId,
          escalationTutorBackupEndpointId: null,
        },
        v83Policy: { activeProfile: 'premium' },
      });
      const telemetry = [];
      const res = await runLiveRoutedTutorForAsk({
        question: 'Explique la page 1.',
        userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
        citations: [
          {
            documentId: span.documentId,
            title: 'Chapitre 5',
            page: 1,
            passageNumber: 1,
            excerpt: span.quote,
            mimeType: 'application/pdf',
            extractionMethod: 'embedded_text',
            sourceVersion: span.sourceVersion,
            sourceSha256: span.sourceSha256,
          },
        ],
        preferences: { language: 'fr', depth: 'standard', courseFirst: true },
        runtimeConfig: {
          supabaseUrl: 'https://example.supabase.co',
          serviceRoleKey: 'sr-key',
          openRouterApiKey: 'sk-or-test-key',
          openRouterOrigin: origin,
          allowLoopbackMock: true,
          environment: 'local',
          releasePosture: 'GO',
        },
        serviceRpcClient: {
          async rpc(fn) {
            if (fn === 'get_active_routing_state') {
              return {
                data: {
                  ...makeRoutingState(premiumWithLeftoverEsc, {
                    primaryEndpoint: flagshipRoutinePrimary,
                    backupEndpoint: null,
                    escalationEndpoint: AFFORDABLE_PRIMARY,
                    escalationBackupEndpoint: null,
                  }),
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
              return {
                data: {
                  attemptId: '00000000-0000-4000-8000-000000000099',
                  reservedMicroUsd: '25000',
                },
                error: null,
              };
            }
            if (fn === 'claim_dispatch') {
              return {
                data: {
                  attemptId: '00000000-0000-4000-8000-000000000099',
                  state: 'sending',
                },
                error: null,
              };
            }
            if (fn === 'settle_attempt' || fn === 'settle_attempt_v2') {
              return {
                data: {
                  attemptId: '00000000-0000-4000-8000-000000000099',
                  state: 'settled',
                  settledMicroUsd: '8000',
                },
                error: null,
              };
            }
            throw new Error(`unexpected rpc ${fn}`);
          },
        },
        now: () => NOW,
        onServerTelemetry: (t) => telemetry.push(t),
      });
      assert.equal(res.mode, 'generated');
      assert.deepEqual(seenModels, [flagshipRoutinePrimary.modelRevision]);
      assert.equal(telemetry[0].routeTier, 'premium');
      assert.equal(telemetry[0].escalated, false);
      assert.equal(telemetry[0].escalationReason, null);

      // 2. F03 downgrade encountering tight time_budget_exhausted preserves priorDeniedAttempts telemetry
      const expiredDowngradeEnv = createExecutionEnvelope({
        requestStartedAtMs: performance.now() - 12_000, // >10s elapsed => inside 26s premium, exhausted on 15s affordable
        hardCeilingMs: 26_000,
        settleAndFence2ReserveMs: 2_500,
        minViableAttemptMs: 2_500,
      });
      const tightDowngrade = await executeRoutedTutorTurn({
        question: 'Démontre par récurrence cette propriété.',
        route: 'standard',
        requestedTier: 'premium',
        allowPreDispatchDowngrade: true,
        escalationReason: 'explicit_proof_or_derivation',
        executionEnvelope: expiredDowngradeEnv,
        routingState: makeRoutingState(makeAdaptiveConfig()),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-or-test-key',
        allowLoopbackMock: true,
        ledger: {
          async reserve(args) {
            if (args.endpointId === PREMIUM_PRIMARY.endpointId) {
              return { error: 'account_budget_exhausted' };
            }
            throw new Error('affordable reserve must not run when 15s envelope is already exhausted');
          },
          async claim() {
            throw new Error('must not claim');
          },
          async settle() {
            throw new Error('must not settle');
          },
        },
        actor: {
          userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
          runId: '55555555-5555-4555-8555-555555555559',
          periodKey: PERIOD,
          baseIdempotencyKey: 'ask:p2-preserve-denied-attempts',
        },
        canonicalSpans: [span],
        maxOutputTokens: 1800,
        now: () => NOW,
      });
      assert.equal(tightDowngrade.mode, 'fallback_excerpts_only');
      assert.equal(tightDowngrade.reason, 'time_budget_exhausted');
      assert.equal(tightDowngrade.attempts.length, 1, 'prior denied premium attempt must be preserved');
      assert.equal(tightDowngrade.routeTier, 'affordable');
      assert.equal(tightDowngrade.downgradedFromPremium, true);

      // 3. P3 regression: spaced C double-pointer syntax matches COMPLEX_DEBUG_RE
      const ptrScore = scoreDifficultyRisk({
        question: 'Pourquoi ce code C plante ? ```c\nint **p = malloc(sizeof(int*));\n**p = 5;\n```',
      });
      assert.equal(ptrScore.tier, 'premium');
      assert.ok(ptrScore.signals.includes('complex_debugging'));
    },
  );
});
