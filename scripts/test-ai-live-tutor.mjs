import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  buildCanonicalEvidenceSpans,
  citationsToCanonicalSpans,
  classifyClosedFailureCode,
  createPublicServiceRoleRpcAdapter,
  formatConversationalGreeting,
  matchConversationalGreeting,
  resolveLiveTutorRuntimeConfig,
  runLiveRoutedTutorForAsk,
  sanitizePublicFallbackReason,
} from '../src/lib/ai/live-tutor.ts';
import {
  detectPromptLanguage,
  routeStudentChatIntent,
} from '../src/lib/ai/chat-intent-router.ts';
import { loadWorkspaceReadSnapshot } from '../src/lib/ai/workspace-context.ts';
import { parseAskInput } from '../src/lib/workspace/assistant.ts';

const VALID_SOURCE_VERSION = '33333333-3333-4333-8333-333333333333';
const VALID_SOURCE_SHA256 = 'a'.repeat(64);

function startMockOpenRouter(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('matchConversationalGreeting replies cleanly in fr/en/ar and ignores course questions', () => {
  assert.match(matchConversationalGreeting('hello', 'en') ?? '', /GetStudy AI/i);
  assert.match(matchConversationalGreeting('Bonjour !', 'fr') ?? '', /Bonjour/);
  assert.match(matchConversationalGreeting('salam', 'ar') ?? '', /مرحباً/);
  assert.equal(matchConversationalGreeting("Explique-moi la loi d'Ohm", 'fr'), null);
  assert.equal(matchConversationalGreeting('porte ET', 'fr'), null);
});

test('citationsToCanonicalSpans deduplicates spans, computes immutable representation identity, preserves real offsets, and fails closed on missing provenance (BUG-02, BUG-09)', () => {
  // Missing or synthetic provenance fails closed (never fabricates workspace-current or sha256(id:title))
  const missingProv = buildCanonicalEvidenceSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Circuits Logiques',
      page: 2,
      passageNumber: 1,
      excerpt: 'La sortie vaut 1 uniquement si les deux entrées valent 1.',
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
    },
  ]);
  assert.equal(missingProv.spans.length, 0);
  assert.equal(missingProv.incompleteReason, 'missing_canonical_provenance');

  const syntheticProv = buildCanonicalEvidenceSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Circuits Logiques',
      page: 2,
      passageNumber: 1,
      excerpt: 'La sortie vaut 1.',
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
      sourceVersion: 'workspace-current',
      sourceSha256: VALID_SOURCE_SHA256,
    },
  ]);
  assert.equal(syntheticProv.spans.length, 0);
  assert.equal(syntheticProv.incompleteReason, 'missing_canonical_provenance');

  const spans = citationsToCanonicalSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Circuits Logiques',
      page: 2,
      passageNumber: 1,
      excerpt: 'La sortie vaut 1 uniquement si les deux entrées valent 1.',
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
      sourceVersion: VALID_SOURCE_VERSION,
      sourceSha256: VALID_SOURCE_SHA256,
      continuations: [
        { position: 'before', page: 2, passageNumber: 0, excerpt: 'La porte ET :' },
      ],
    },
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Circuits Logiques',
      page: 2,
      passageNumber: 1,
      excerpt: 'Duplicate ignored',
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
      sourceVersion: VALID_SOURCE_VERSION,
      sourceSha256: VALID_SOURCE_SHA256,
    },
  ]);

  assert.equal(spans.length, 1);
  assert.equal(spans[0].id, '11111111-1111-4111-8111-111111111111:p2:n1');
  assert.equal(spans[0].sourceVersion, VALID_SOURCE_VERSION);
  assert.equal(spans[0].sourceSha256, VALID_SOURCE_SHA256);
  assert.ok(spans[0].representationId && spans[0].representationId.includes('embedded_text'));
  assert.match(spans[0].representationDigest ?? '', /^[0-9a-f]{64}$/);
  assert.match(spans[0].quote, /La porte ET :[\s\S]+La sortie vaut 1/);
  assert.equal(spans[0].end, [...spans[0].quote].length);
  assert.match(spans[0].quoteSha256, /^[0-9a-f]{64}$/);

  // Same PDF hash under two different extraction representations yields distinct representationId & representationDigest
  const quoteText = 'U = R * I';
  const repA = buildCanonicalEvidenceSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Physique',
      page: 1,
      passageNumber: 1,
      excerpt: quoteText,
      mimeType: 'application/pdf',
      extractionMethod: 'embedded_text',
      sourceVersion: VALID_SOURCE_VERSION,
      sourceSha256: VALID_SOURCE_SHA256,
      charStart: 40,
      charEnd: 40 + [...quoteText].length,
    },
  ]).spans[0];
  const repB = buildCanonicalEvidenceSpans([
    {
      documentId: '11111111-1111-4111-8111-111111111111',
      title: 'Physique',
      page: 1,
      passageNumber: 1,
      excerpt: quoteText,
      mimeType: 'application/pdf',
      extractionMethod: 'ocr',
      sourceVersion: VALID_SOURCE_VERSION,
      sourceSha256: VALID_SOURCE_SHA256,
      charStart: 40,
      charEnd: 40 + [...quoteText].length,
    },
  ]).spans[0];
  assert.equal(repA.start, 40);
  assert.equal(repA.end, 40 + [...quoteText].length);
  assert.notEqual(repA.representationId, repB.representationId);
  assert.notEqual(repA.representationDigest, repB.representationDigest);

  // Oversized expanded citations stay bounded under maxTotalChars AND explicitly flag truncation instead of silent drop (BUG-09)
  const huge = Array.from({ length: 6 }, (_, i) => ({
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Big Course',
    page: i + 1,
    passageNumber: 1,
    excerpt: 'E'.repeat(1200),
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    sourceVersion: VALID_SOURCE_VERSION,
    sourceSha256: VALID_SOURCE_SHA256,
    continuations: [
      { position: 'before', page: i + 1, passageNumber: 0, excerpt: 'B'.repeat(1200) },
      { position: 'after', page: i + 1, passageNumber: 2, excerpt: 'A'.repeat(1200) },
    ],
  }));
  const boundedRes = buildCanonicalEvidenceSpans(huge, 5000);
  const totalLen = boundedRes.spans.reduce((acc, s) => acc + s.quote.length, 0);
  assert.ok(boundedRes.spans.length >= 2);
  assert.ok(totalLen <= 5000, `expected <= 5000 chars, got ${totalLen}`);
  assert.equal(boundedRes.truncated, true);
  assert.ok(boundedRes.droppedCount > 0);
});

test('sanitizePublicFallbackReason maps internal failure codes to safe student-facing categories', () => {
  assert.equal(sanitizePublicFallbackReason('missing_openrouter_api_key'), 'ai_disabled');
  assert.equal(sanitizePublicFallbackReason('missing_service_role_key'), 'ai_disabled');
  assert.equal(sanitizePublicFallbackReason('external_inference_disabled'), 'ai_disabled');
  assert.equal(sanitizePublicFallbackReason('account_ai_paused'), 'budget_limit');
  assert.equal(sanitizePublicFallbackReason('ledger_reserve_denied:cap_exceeded'), 'budget_limit');
  assert.equal(sanitizePublicFallbackReason('academic_verification_failed:formula_contradiction'), 'verification_fallback');
  assert.equal(sanitizePublicFallbackReason('no_evidence'), 'no_evidence');
  assert.equal(sanitizePublicFallbackReason('ledger_settle_failed:rpc_timeout'), 'temporarily_unavailable');
});

test('createPublicServiceRoleRpcAdapter maps runtime ledger RPCs to public.course_ai_* wrappers', async () => {
  const seen = [];
  const adapter = createPublicServiceRoleRpcAdapter(async (fn, args) => {
    seen.push({ fn, args });
    return { data: { ok: true }, error: null };
  });

  await adapter.rpc('get_active_routing_state', { p_environment: 'local' });
  await adapter.rpc('reserve_attempt', { p_endpoint_id: 'ep-1' });
  await adapter.rpc('claim_dispatch', { p_attempt_id: 'att-1' });
  await adapter.rpc('settle_attempt', { p_attempt_id: 'att-1' });

  assert.deepEqual(
    seen.map((s) => s.fn),
    [
      'course_ai_get_active_routing_state',
      'course_ai_reserve_attempt',
      'course_ai_claim_dispatch',
      'course_ai_settle_attempt',
    ],
  );
});

test('runLiveRoutedTutorForAsk fails closed without key and returns verified generated blocks on loopback mock', async (t) => {
  const citation = {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Physique',
    page: 3,
    passageNumber: 1,
    excerpt: "La loi d'Ohm relie tension, résistance et courant : U = R * I. Si R = 5 et I = 2 alors U = 10 V.",
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    sourceVersion: VALID_SOURCE_VERSION,
    sourceSha256: VALID_SOURCE_SHA256,
  };

  // 1. Missing API key fails closed without external network call
  const missingKey = await runLiveRoutedTutorForAsk({
    question: "Explique la loi d'Ohm",
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [citation],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    runtimeConfig: {
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'dummy-key',
      openRouterApiKey: null,
      openRouterOrigin: 'https://openrouter.ai',
      environment: 'local',
    },
  });
  assert.deepEqual(missingKey, {
    mode: 'fallback_excerpts_only',
    reason: 'ai_disabled',
  });

  // 2. Full loopback mock OpenRouter generation + academic verification
  const spanId = '11111111-1111-4111-8111-111111111111:p3:n1';
  const mock = await startMockOpenRouter((req, res) => {
    if (req.url === '/api/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-live-tutor-1',
          usage: { prompt_tokens: 400, completion_tokens: 120 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  outcome: 'answer',
                  blocks: [
                    {
                      type: 'text_block',
                      provenance: 'source',
                      text: "D'après le cours, la loi d'Ohm relie la tension U, la résistance R et le courant I.",
                      citations: [{ spanId, quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I." }],
                    },
                    {
                      type: 'formula_block',
                      provenance: 'source',
                      latex: 'U = R \\cdot I',
                      units: 'V = \\Omega \\cdot A',
                      citations: [{ spanId, quote: 'U = R * I.' }],
                    },
                    {
                      type: 'steps_block',
                      provenance: 'derived',
                      steps: ['On applique $5 \\cdot 2 = 10$ V.'],
                      citations: [{ spanId, quote: 'Si R = 5 et I = 2 alors U = 10 V.' }],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.startsWith('/api/v1/generation')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            id: 'gen-live-tutor-1',
            tokens_prompt: 400,
            tokens_completion: 120,
            total_cost: 0.00042,
            cancelled: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => mock.close());

  const fakeRpcClient = {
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
              routing: {
                routineTutorEndpointId: 'openrouter-gemini-2-5-flash',
                routineTutorBackupEndpointId: null,
              },
              retrieval: {
                embeddingSpaceId: 'e5-small-v1',
                denseFallbackEnabled: false,
                rrfK: 60,
                maxEvidenceSpans: 6,
              },
              prompts: { courseExplainerVersion: '1.0.0' },
              skills: { enabledBuiltins: ['course_explainer_v1'] },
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
            emergencyControls: {
              globalAiDisabled: false,
              externalInferenceDisabled: false,
              ingestionDisabled: false,
            },
            primaryEndpoint: {
              endpointId: 'openrouter-gemini-2-5-flash',
              provider: 'Google',
              modelRevision: 'google/gemini-2.5-flash',
              modality: 'text',
              capabilityClass: 'routine_tutor',
              region: 'eu',
              retentionPolicy: 'zero_data_retention',
              zdrEnforced: true,
              allowDataCollection: false,
              privateDataApproved: true,
              inputNanoUsdPerToken: 150,
              outputNanoUsdPerToken: 600,
              maxRpm: 60,
              maxTpm: 120000,
              maxConcurrency: 5,
              approvalStatus: 'approved',
              expiresAt: '2027-06-01T00:00:00Z',
            },
            backupEndpoint: null,
            budget: {
              periodKey: '2026-12',
              policyConfigured: true,
              accountPaused: false,
              remainingBudgetMicroUsd: '500000',
            },
          },
          error: null,
        };
      }
      if (fn === 'reserve_attempt') return { data: { attemptId: 'att-1', reservedMicroUsd: '540' }, error: null };
      if (fn === 'claim_dispatch') return { data: { attemptId: 'att-1', state: 'sending' }, error: null };
      if (fn === 'settle_attempt') return { data: { attemptId: 'att-1', state: 'settled', settledMicroUsd: '420' }, error: null };
      return { data: null, error: { message: 'unexpected rpc ' + fn } };
    },
  };

  const result = await runLiveRoutedTutorForAsk({
    question: "Explique la loi d'Ohm",
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [citation],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    runtimeConfig: {
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'dummy-key',
      openRouterApiKey: 'sk-or-test-loopback-key',
      openRouterOrigin: mock.origin,
      allowLoopbackMock: true,
      environment: 'local',
    },
    serviceRpcClient: fakeRpcClient,
    now: () => new Date('2026-12-15T12:00:00Z'),
  });

  assert.equal(result.mode, 'generated', JSON.stringify(result));
  assert.equal(result.modelRevision, 'google/gemini-2.5-flash');
  assert.equal(result.usedBackup, false);
  assert.equal(result.blocks.length, 3);
  assert.equal(result.verification.passed, true);
  assert.equal(result.verification.verifiedStepCount, 1);

  // 3. Honest abstention preserves abstentionReason without claiming verified formulas/steps
  const abstainMock = await startMockOpenRouter((req, res) => {
    if (req.url === '/api/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-abstain-1',
          usage: { prompt_tokens: 300, completion_tokens: 40 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  outcome: 'insufficient_evidence',
                  reason: 'Le passage ne mentionne pas la puissance dissipée.',
                  blocks: [],
                }),
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.startsWith('/api/v1/generation')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'gen-abstain-1', tokens_prompt: 300, tokens_completion: 40, total_cost: 0.0001, cancelled: false } }));
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => abstainMock.close());

  const abstained = await runLiveRoutedTutorForAsk({
    question: 'Quelle est la puissance dissipée ?',
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [citation],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    runtimeConfig: {
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'dummy-key',
      openRouterApiKey: 'sk-or-test-loopback-key',
      openRouterOrigin: abstainMock.origin,
      allowLoopbackMock: true,
      environment: 'local',
    },
    serviceRpcClient: fakeRpcClient,
    now: () => new Date('2026-12-15T12:00:00Z'),
  });
  assert.equal(abstained.mode, 'generated', JSON.stringify(abstained));
  assert.equal(abstained.status, 'insufficient_evidence');
  assert.equal(abstained.blocks.length, 0);
  assert.equal(abstained.abstentionReason, 'Le passage ne mentionne pas la puissance dissipée.');
});

test('resolveLiveTutorRuntimeConfig never promotes Vercel Preview to production (BUG-08)', () => {
  const previewCfg = resolveLiveTutorRuntimeConfig({
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    VERCEL: '1',
    VERCEL_ENV: 'preview',
  });
  assert.equal(previewCfg.environment, 'staging');

  const prodCfg = resolveLiveTutorRuntimeConfig({
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    VERCEL: '1',
    VERCEL_ENV: 'production',
  });
  assert.equal(prodCfg.environment, 'production');

  const ambiguousVercel = resolveLiveTutorRuntimeConfig({
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    VERCEL: '1',
  });
  assert.equal(ambiguousVercel.environment, null);
});

test('runLiveRoutedTutorForAsk binds deterministic client idempotency key with separate payload hash and honors 15s route deadline (BUG-05)', async (t) => {
  const citation = {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Physique',
    page: 3,
    passageNumber: 1,
    excerpt: "La loi d'Ohm relie tension, résistance et courant : U = R * I.",
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    sourceVersion: VALID_SOURCE_VERSION,
    sourceSha256: VALID_SOURCE_SHA256,
  };

  const reserveCalls = [];
  const mock = await startMockOpenRouter((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'gen-idem-1',
        model: 'google/gemini-2.5-flash',
        usage: { prompt_tokens: 100, completion_tokens: 40 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                outcome: 'answer',
                blocks: [
                  {
                    type: 'text_block',
                    provenance: 'source',
                    text: "La loi d'Ohm relie U, R et I.",
                    citations: [{ spanId: '11111111-1111-4111-8111-111111111111:p3:n1', quote: 'U = R * I.' }],
                  },
                ],
              }),
            },
          },
        ],
      }),
    );
  });
  t.after(() => mock.close());

  const rpcClient = {
    async rpc(fn, args) {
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
              routing: { routineTutorEndpointId: 'ep-1', routineTutorBackupEndpointId: null },
              retrieval: { embeddingSpaceId: 'e5-small-v1', denseFallbackEnabled: false, rrfK: 60, maxEvidenceSpans: 6 },
              prompts: { courseExplainerVersion: '1.0.0' },
              skills: { enabledBuiltins: ['course_explainer_v1'] },
              cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
              deferredCapabilities: { accountWritesEnabled: false, deepRouteEnabled: false, visualRouteEnabled: false, voiceEnabled: false, memoryEnabled: false },
            },
            emergencyControls: { globalAiDisabled: false, externalInferenceDisabled: false, ingestionDisabled: false },
            primaryEndpoint: {
              endpointId: 'ep-1',
              provider: 'Google',
              modelRevision: 'google/gemini-2.5-flash',
              modality: 'text',
              capabilityClass: 'routine_tutor',
              region: 'eu',
              retentionPolicy: 'zero_data_retention',
              zdrEnforced: true,
              allowDataCollection: false,
              privateDataApproved: true,
              inputNanoUsdPerToken: 150,
              outputNanoUsdPerToken: 600,
              maxRpm: 60,
              maxTpm: 120000,
              maxConcurrency: 5,
              approvalStatus: 'approved',
              expiresAt: '2027-06-01T00:00:00Z',
            },
            backupEndpoint: null,
            budget: { periodKey: '2026-12', policyConfigured: true, accountPaused: false, remainingBudgetMicroUsd: '500000' },
          },
          error: null,
        };
      }
      if (fn === 'reserve_attempt') {
        reserveCalls.push(args);
        // Simulate real Postgres course_ai.reserve_attempt semantics:
        // identical (idempotency_key, run_id, payload_sha256) reuses idempotently;
        // mismatched payload_sha256 or run_id returns 'idempotency_conflict'.
        const prev = reserveCalls.slice(0, -1).find((c) => c.p_idempotency_key === args.p_idempotency_key);
        if (prev) {
          if (prev.p_payload_sha256 !== args.p_payload_sha256 || prev.p_run_id !== args.p_run_id) {
            return { data: { error: 'idempotency_conflict' }, error: null };
          }
          return { data: { attemptId: 'att-1', reservedMicroUsd: '500', idempotent: true }, error: null };
        }
        return { data: { attemptId: 'att-1', reservedMicroUsd: '500' }, error: null };
      }
      if (fn === 'claim_dispatch') return { data: { attemptId: 'att-1', state: 'sending' }, error: null };
      if (fn === 'settle_attempt') return { data: { attemptId: 'att-1', state: 'settled', settledMicroUsd: '100' }, error: null };
      return { data: null, error: { message: 'unexpected rpc ' + fn } };
    },
  };

  const baseArgs = {
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [citation],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    idempotencyKey: 'client-retry-key-001',
    runtimeConfig: {
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'dummy-key',
      openRouterApiKey: 'sk-or-test-loopback-key',
      openRouterOrigin: mock.origin,
      allowLoopbackMock: true,
      environment: 'local',
    },
    serviceRpcClient: rpcClient,
    now: () => new Date('2026-12-15T12:00:00Z'),
  };

  await runLiveRoutedTutorForAsk({ ...baseArgs, question: "Explique la loi d'Ohm" });
  const identicalRetry = await runLiveRoutedTutorForAsk({ ...baseArgs, question: "Explique la loi d'Ohm" });
  const mutated = await runLiveRoutedTutorForAsk({ ...baseArgs, question: 'Question différente avec la même clé' });

  assert.equal(reserveCalls.length, 3);
  // Same client Idempotency-Key MUST map to identical DB p_idempotency_key AND identical deterministic p_run_id
  assert.equal(reserveCalls[0].p_idempotency_key, 'ask:client-retry-key-001:primary');
  assert.equal(reserveCalls[1].p_idempotency_key, 'ask:client-retry-key-001:primary');
  assert.equal(reserveCalls[2].p_idempotency_key, 'ask:client-retry-key-001:primary');
  assert.equal(reserveCalls[0].p_run_id, reserveCalls[1].p_run_id);
  assert.equal(reserveCalls[0].p_run_id, reserveCalls[2].p_run_id);
  assert.equal(reserveCalls[0].p_payload_sha256, reserveCalls[1].p_payload_sha256);
  assert.notEqual(reserveCalls[0].p_payload_sha256, reserveCalls[2].p_payload_sha256);
  assert.equal(identicalRetry.mode, 'generated');
  assert.equal(mutated.mode, 'fallback_excerpts_only');
  assert.equal(mutated.idempotencyConflict, true);

  // Elapsed time exceeding legacy 15s standard hard cap fails closed BEFORE reserve_attempt
  const beforeCount = reserveCalls.length;
  const expired = await runLiveRoutedTutorForAsk({
    ...baseArgs,
    idempotencyKey: 'client-timeout-key-002',
    question: "Explique la loi d'Ohm",
    elapsedSecondsBeforeGeneration: 16,
  });
  assert.equal(expired.mode, 'fallback_excerpts_only');
  assert.equal(reserveCalls.length, beforeCount);

  // BUG-09 / F4: oversized citations that truncate mandatory evidence MUST fail closed with zero LLM dispatch
  const oversizedCitations = Array.from({ length: 6 }, (_, i) => ({
    ...citation,
    passageNumber: i + 1,
    excerpt: 'Loi Ohm U = R * I. '.repeat(140),
  }));
  const truncRes = await runLiveRoutedTutorForAsk({
    ...baseArgs,
    idempotencyKey: 'client-trunc-key-003',
    citations: oversizedCitations,
    question: "Explique la loi d'Ohm",
  });
  assert.equal(truncRes.mode, 'fallback_excerpts_only');
  assert.equal(truncRes.reason, 'no_evidence');
  assert.equal(truncRes.evidenceTruncated, true);
  assert.ok((truncRes.droppedCitationCount ?? 0) > 0);
  assert.equal(reserveCalls.length, beforeCount);
});

test('Phase 1 Seam 1 & 4: zero-mode intent router, language detection, 1500-char ask input + bounded history, and 10-citation slice', () => {
  // Language detection across FR / EN / AR / Darija
  assert.equal(detectPromptLanguage('Explique-moi le théorème de Gauss'), 'fr');
  assert.equal(detectPromptLanguage('Explain eigenvalues and eigenvectors step by step'), 'en');
  assert.equal(detectPromptLanguage('اشرح لي قانون أوم بالتفصيل'), 'ar');
  assert.equal(detectPromptLanguage('fasserli chnowa el intégrale impropre'), 'ar');

  // Auto-routing across all 5 intents with pedagogical false-action guards
  assert.equal(routeStudentChatIntent('Bonjour !').intent, 'greeting');
  assert.equal(routeStudentChatIntent('What exams do I have this week?').intent, 'workspace_read');
  assert.equal(routeStudentChatIntent('Quelles sont mes tâches à faire demain ?').intent, 'workspace_read');
  // Live personal schedule/next-class queries route to workspace_read even with an attached PDF chip
  const nextClassFr = routeStudentChatIntent('quand ma seance suivante en classe ?', { hasExplicitScope: true });
  assert.equal(nextClassFr.intent, 'workspace_read');
  assert.equal(nextClassFr.workspaceReadKind, 'schedule');
  const nextClassEn = routeStudentChatIntent('When is my next class?', { hasExplicitScope: true });
  assert.equal(nextClassEn.intent, 'workspace_read');
  assert.equal(nextClassEn.workspaceReadKind, 'schedule');
  const nextClassAr = routeStudentChatIntent('متى الحصة القادمة؟', { hasExplicitScope: true });
  assert.equal(nextClassAr.intent, 'workspace_read');
  assert.equal(nextClassAr.workspaceReadKind, 'schedule');
  // Document-referential and pedagogical prompts stay course_tutor even when mentioning exam/class/homework
  for (const prompt of [
    'Explain my next class PDF',
    'Explain Gauss theorem for my next exam',
    'Help me solve my homework problem',
    'Explique les pointeurs pour mon prochain cours',
    'Aide-moi sur mon prochain TD',
    'What are my tasks in this PDF?',
    'Quels sont mes examens dans ce PDF ?',
  ]) {
    assert.equal(
      routeStudentChatIntent(prompt, { hasExplicitScope: true }).intent,
      'course_tutor',
      `scoped prompt must stay course_tutor: "${prompt}"`,
    );
    assert.equal(
      routeStudentChatIntent(prompt, { hasExplicitScope: false }).intent,
      'course_tutor',
      `unscoped prompt must stay course_tutor: "${prompt}"`,
    );
  }
  // v2 abstention/blocks validation codes map to closed telemetry codes & output_format_fallback (never opaque other_fallback)
  assert.equal(classifyClosedFailureCode('primary_fallback:invalid_abstain_reason'), 'invalid_abstain_reason');
  assert.equal(classifyClosedFailureCode('abstain_must_not_emit_blocks'), 'abstain_must_not_emit_blocks');
  assert.equal(classifyClosedFailureCode('invalid_blocks_array'), 'invalid_blocks_array');
  assert.equal(sanitizePublicFallbackReason('abstain_must_not_emit_blocks'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('invalid_abstain_reason'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('invalid_blocks_array'), 'output_format_fallback');
  assert.equal(routeStudentChatIntent('Ajoute une tâche : finir TD3 Algèbre pour demain').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Create a flashcard for Gauss theorem').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Explique comment résoudre l’exercice 3 sur les matrices').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Explain how to schedule a task in operating systems').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Trouve le passage exact sur la page 4').intent, 'passage_lookup');
  assert.equal(routeStudentChatIntent('Find the exact quote about Maxwell equations').intent, 'passage_lookup');

  // Suggested STEM skills
  assert.equal(routeStudentChatIntent('Check my work: x^2 + 2x = 0 => x = 2').suggestedSkill, 'check_work_v1');
  assert.equal(routeStudentChatIntent("Donne-moi un indice sans la réponse").suggestedSkill, 'guided_hints_v1');
  assert.equal(routeStudentChatIntent('Just give me the formula for integration by parts').suggestedSkill, 'direct_v1');
  assert.equal(routeStudentChatIntent('Montre la démonstration complète rigoureuse').suggestedSkill, 'exam_rigor_v1');

  // parseAskInput supports 1,500 chars + bounded 4-turn history + auto mode
  const longMath = 'Soit f(x) = x^2 + 1. '.repeat(55); // ~1,155 chars
  const parsed = parseAskInput({
    question: longMath,
    mode: 'auto',
    skillOverride: 'exam_rigor_v1',
    history: [
      { role: 'user', content: 'Explique la dérivée' },
      { role: 'assistant', content: 'La dérivée mesure le taux de variation.' },
    ],
  });
  assert.ok(parsed && parsed.mode === 'auto' && parsed.skillOverride === 'exam_rigor_v1');
  assert.equal(parsed.history?.length, 2);

  // Rejects > 1500 chars, > 4 history turns, > 1600 history chars, and invalid mode
  assert.equal(parseAskInput({ question: 'a'.repeat(1501) }), null);
  assert.equal(parseAskInput({ question: 'ok', mode: 'manual' }), null);
  assert.equal(
    parseAskInput({
      question: 'ok',
      history: Array.from({ length: 5 }, () => ({ role: 'user', content: 'hi' })),
    }),
    null,
  );
  assert.equal(
    parseAskInput({
      question: 'ok',
      history: [{ role: 'user', content: 'x'.repeat(1601) }],
    }),
    null,
  );

  // Greeting with language='auto' resolves cleanly to prompt language, including Arabic & Darija
  assert.match(matchConversationalGreeting('hello', 'auto') ?? '', /GetStudy AI/i);
  assert.match(matchConversationalGreeting('Bonjour', 'auto') ?? '', /Bonjour/);
  assert.match(matchConversationalGreeting('مرحبا', 'auto') ?? '', /مرحباً/);
  assert.match(matchConversationalGreeting('aslema', 'auto') ?? '', /مرحباً/);
  assert.match(matchConversationalGreeting('que peux-tu faire ?', 'auto') ?? '', /Bonjour/);
  assert.match(formatConversationalGreeting('ar'), /مرحباً/);
});

test('Autonomous workflows, curriculum actions, and adversarial pedagogical guards never collide', () => {
  // Workflows (FR / EN / AR)
  const revPlanFr = routeStudentChatIntent("Fais-moi un planning de révision pour l'examen d'algèbre");
  assert.equal(revPlanFr.intent, 'workspace_workflow');
  assert.equal(revPlanFr.workflowKind, 'exam_revision_plan');

  const decompFr = routeStudentChatIntent('Découpe ma tâche de physique');
  assert.equal(decompFr.intent, 'workspace_workflow');
  assert.equal(decompFr.workflowKind, 'decompose_task');

  const fcBatchFr = routeStudentChatIntent('Crée 3 flashcards sur les séries de Fourier');
  assert.equal(fcBatchFr.intent, 'workspace_workflow');
  assert.equal(fcBatchFr.workflowKind, 'chapter_flashcards');

  const quizEn = routeStudentChatIntent('Quiz me on my weak spots');
  assert.equal(quizEn.intent, 'workspace_workflow');
  assert.equal(quizEn.workflowKind, 'weak_chapter_quiz');

  const ttImport = routeStudentChatIntent('Import subjects from my timetable');
  assert.equal(ttImport.intent, 'workspace_workflow');
  assert.equal(ttImport.workflowKind, 'import_timetable_subjects');

  // Curriculum actions (subject & chapter)
  assert.equal(routeStudentChatIntent('Add subject Quantum Mechanics coeff 4').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Ajoute le chapitre 3 Séries dans Analyse').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('أضف مادة التحليل الرياضي').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('أضف فصل الحلقات').intent, 'workspace_action');

  // Non-collision & pedagogical false-action guards
  assert.equal(routeStudentChatIntent('Should I use flashcards for physics?').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Review my flashcards on Algebra').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Explain how a revision plan works').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Make x the subject of y = 2x + 3').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent("Create a flashcard: Ohm's law | U = RI").intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Schedule a revision session for Math at 15:00').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Add a task: write a summary of chapter 2').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('Quiz on chapter 3', { hasExplicitScope: true }).intent, 'course_tutor');

  // Natural declarative scheduling statements (EN / FR / AR) route to workspace_action without breaking read queries
  assert.equal(
    routeStudentChatIntent('i have an exam tomorrow at 8am of maths subject about "Fourrier", duration 2h').intent,
    'workspace_action',
  );
  assert.equal(
    routeStudentChatIntent("J'ai un examen de physique demain à 9h pendant 2h").intent,
    'workspace_action',
  );
  assert.equal(
    routeStudentChatIntent('عندي امتحان رياضيات غداً الساعة 8').intent,
    'workspace_action',
  );
  // Questions & non-dated mentions still stay workspace_read or course_tutor
  assert.equal(routeStudentChatIntent('What exams do I have tomorrow?').intent, 'workspace_read');
  assert.equal(routeStudentChatIntent('I have an exam question about Fourier series').intent, 'course_tutor');
});

test('Stage 2 (C10, C07, C44): reserveSettlementBudgetMs refuses tight deadlines and Fence 1/2 enforce input-manifest authorization', async (t) => {
  const citation = {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Physique',
    page: 3,
    passageNumber: 1,
    excerpt: "La loi d'Ohm relie tension, résistance et courant : U = R * I. Si R = 5 et I = 2 alors U = 10 V.",
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    sourceVersion: VALID_SOURCE_VERSION,
    sourceSha256: VALID_SOURCE_SHA256,
  };
  const spanId = '11111111-1111-4111-8111-111111111111:p3:n1';

  let openRouterCalls = 0;
  let settledCount = 0;
  const mock = await startMockOpenRouter((req, res) => {
    if (req.url === '/api/v1/chat/completions') {
      openRouterCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-fence-${openRouterCalls}`,
          usage: { prompt_tokens: 300, completion_tokens: 80 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  outcome: 'answer',
                  blocks: [
                    {
                      type: 'text_block',
                      provenance: 'source',
                      text: "D'après le cours, la loi d'Ohm relie tension, résistance et courant.",
                      citations: [{ spanId, quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I." }],
                    },
                    {
                      type: 'formula_block',
                      provenance: 'source',
                      latex: 'U = R \\cdot I',
                      units: 'V = \\Omega \\cdot A',
                      citations: [{ spanId, quote: 'U = R * I.' }],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.startsWith('/api/v1/generation')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            id: `gen-fence-${openRouterCalls}`,
            tokens_prompt: 300,
            tokens_completion: 80,
            total_cost: 0.00038,
            cancelled: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => mock.close());

  const makeServiceRpcClient = () => ({
    async rpc(fn) {
      if (fn === 'get_active_routing_state') {
        return {
          data: {
            environment: 'local',
            generation: 1,
            activeRevisionId: 'rev-fence-1',
            configSha256: 'a'.repeat(64),
            reviewCurrent: true,
            configValid: true,
            configJson: {
              schemaVersion: 'ai-studio-config-v1',
              routing: {
                routineTutorEndpointId: 'ep-fence',
                routineTutorBackupEndpointId: null,
              },
              retrieval: {
                embeddingSpaceId: 'e5-small-v1',
                denseFallbackEnabled: false,
                rrfK: 60,
                maxEvidenceSpans: 6,
              },
              prompts: { courseExplainerVersion: '1.0.0' },
              skills: { enabledBuiltins: ['course_explainer_v1'] },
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
            emergencyControls: {
              globalAiDisabled: false,
              externalInferenceDisabled: false,
              ingestionDisabled: false,
            },
            primaryEndpoint: {
              endpointId: 'ep-fence',
              provider: 'Google',
              modelRevision: 'google/gemini-2.5-flash',
              modality: 'text',
              capabilityClass: 'routine_tutor',
              region: 'eu',
              retentionPolicy: 'zero_data_retention',
              zdrEnforced: true,
              allowDataCollection: false,
              privateDataApproved: true,
              inputNanoUsdPerToken: 150,
              outputNanoUsdPerToken: 600,
              maxRpm: 60,
              maxTpm: 120000,
              maxConcurrency: 5,
              approvalStatus: 'approved',
              expiresAt: '2027-06-01T00:00:00Z',
            },
            backupEndpoint: null,
            budget: {
              periodKey: '2026-12',
              policyConfigured: true,
              accountPaused: false,
              remainingBudgetMicroUsd: '500000',
            },
          },
          error: null,
        };
      }
      if (fn === 'reserve_attempt') {
        return { data: { attemptId: `att-${openRouterCalls + 1}`, reservedMicroUsd: '540' }, error: null };
      }
      if (fn === 'claim_dispatch') {
        return { data: { attemptId: `att-${openRouterCalls + 1}`, state: 'sending' }, error: null };
      }
      if (fn === 'settle_attempt') {
        settledCount += 1;
        return { data: { attemptId: `att-${openRouterCalls}`, state: 'settled', settledMicroUsd: '380' }, error: null };
      }
      return { data: null, error: { message: 'unexpected rpc ' + fn } };
    },
  });

  const baseArgs = {
    question: "Explique la loi d'Ohm",
    userId: '22222222-2222-4222-8222-222222222222',
    citations: [citation],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    runtimeConfig: {
      supabaseUrl: 'http://127.0.0.1:55421',
      serviceRoleKey: 'dummy-key',
      openRouterApiKey: 'sk-or-test-fence',
      openRouterOrigin: mock.origin,
      allowLoopbackMock: true,
      environment: 'local',
    },
    serviceRpcClient: makeServiceRpcClient(),
    now: () => new Date('2026-12-15T12:00:00Z'),
  };

  // 1. Tight remaining budget (< settleReserve + 1000ms) refuses dispatch before OpenRouter call
  const tightRes = await runLiveRoutedTutorForAsk({
    ...baseArgs,
    elapsedSecondsBeforeGeneration: 12.2,
    reserveSettlementBudgetMs: 2500,
  });
  assert.equal(tightRes.mode, 'fallback_excerpts_only');
  assert.equal(tightRes.reason, 'temporarily_unavailable');
  assert.equal(openRouterCalls, 0);

  // 2. Fence 1 (pre_disclosure) denies before provider call -> 0 OpenRouter calls, authorizationRevoked=true
  const fence1Phases = [];
  const fence1Res = await runLiveRoutedTutorForAsk({
    ...baseArgs,
    elapsedSecondsBeforeGeneration: 1,
    reserveSettlementBudgetMs: 2500,
    authorizeInputManifest: async (phase) => {
      fence1Phases.push(phase);
      return { authorized: false, reason: 'evidence_revoked' };
    },
  });
  assert.deepEqual(fence1Phases, ['pre_disclosure']);
  assert.equal(fence1Res.mode, 'fallback_excerpts_only');
  assert.equal(fence1Res.authorizationRevoked, true);
  assert.equal(fence1Res.authorizationRevokedReason, 'evidence_revoked');
  assert.equal(openRouterCalls, 0);

  // 3. Fence 2 (pre_release) denies after provider completes -> provider attempt STILL settles, answer withheld!
  const fence2Phases = [];
  const fence2Res = await runLiveRoutedTutorForAsk({
    ...baseArgs,
    elapsedSecondsBeforeGeneration: 1,
    reserveSettlementBudgetMs: 2500,
    authorizeInputManifest: async (phase) => {
      fence2Phases.push(phase);
      return phase === 'pre_disclosure'
        ? { authorized: true }
        : { authorized: false, reason: 'privacy_epoch_changed' };
    },
  });
  assert.deepEqual(fence2Phases, ['pre_disclosure', 'pre_release']);
  assert.equal(openRouterCalls, 1, 'provider call ran after Fence 1 passed');
  assert.equal(settledCount, 1, 'incurred provider spend MUST still settle before Fence 2 withholds answer');
  assert.equal(fence2Res.mode, 'fallback_excerpts_only');
  assert.equal(fence2Res.authorizationRevoked, true);
  assert.equal(fence2Res.authorizationRevokedReason, 'privacy_epoch_changed');
});

test('loadWorkspaceReadSnapshot filters from now on next/upcoming/prochains queries and from midnight on full-day schedule', async () => {
  const captureStartGte = async (question, readKind = 'schedule') => {
    let gteValue = null;
    const mockClient = {
      from(table) {
        if (table === 'subjects') {
          return { select: () => Promise.resolve({ data: [] }) };
        }
        const chain = {
          select: () => chain,
          gte: (_col, val) => {
            gteValue = val;
            return chain;
          },
          lte: () => chain,
          order: () => chain,
          limit: () => chain,
          eq: () => chain,
          then: (resolve) => resolve({ data: [] }),
        };
        return chain;
      },
    };
    const beforeMs = Date.now();
    await loadWorkspaceReadSnapshot(mockClient, question, 'fr', { readKind, timeZone: 'UTC' });
    const afterMs = Date.now();
    return { gteValue, beforeMs, afterMs };
  };

  for (const q of [
    'quand ma seance suivante en classe ?',
    "Quelle est ma prochaine séance aujourd'hui ?",
    'mes prochains examens',
  ]) {
    const { gteValue, beforeMs, afterMs } = await captureStartGte(q);
    assert.ok(typeof gteValue === 'string', `expected gte ISO for "${q}"`);
    const gteMs = Date.parse(gteValue);
    assert.ok(
      gteMs >= beforeMs - 1000 && gteMs <= afterMs + 1000,
      `expected now-anchored start for "${q}", got ${gteValue}`,
    );
  }

  const fullDay = await captureStartGte("mon emploi du temps aujourd'hui");
  assert.match(fullDay.gteValue ?? '', /T00:00:00(?:\.000)?Z$/, 'full-day schedule starts at local midnight');
});
