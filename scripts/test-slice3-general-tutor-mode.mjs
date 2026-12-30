import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  filterTrustedProviderHistory,
  formatLocalProfileSelfReply,
  isDocumentReferentialWithoutScope,
  isWorkspaceContextRelevantQuestion,
  routeStudentChatIntent,
} from '../src/lib/ai/chat-intent-router.ts';
import { buildCompactWorkspaceContextJson } from '../src/lib/ai/workspace-context.ts';
import { validateStudioConfig } from '../src/lib/ai/studio.ts';
import { normalizeStudioConfig } from '../src/components/admin/aiStudioTypes.ts';
import { validateTutorDraft, TutorOutputError } from '../src/lib/ai/tutor-output.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import { compileTutorPrompt, TutorContextError } from '../src/lib/ai/tutor-context.ts';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
import { runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { createImmutableRetryPayload } from '../src/lib/ai/ask-client-contract.ts';
import { parseAskInput } from '../src/lib/workspace/assistant.ts';

function makeEndpoint(overrides = {}) {
  return {
    endpointId: 'openrouter-gpt-4o-mini-2024-07-18-openai',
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
    maxTpm: 80000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-06-01T00:00:00Z',
    ...overrides,
  };
}

function makePublishedConfig(primaryId, enabledBuiltins = ['course_explainer_v1', 'general_tutor_v1']) {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: { routineTutorEndpointId: primaryId, routineTutorBackupEndpointId: null },
    retrieval: { embeddingSpaceId: 'e5-small-v1', denseFallbackEnabled: true, rrfK: 60, maxEvidenceSpans: 6 },
    prompts: { courseExplainerVersion: '1.2.0' },
    skills: { enabledBuiltins },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
  };
}

function makeRoutingState(primary, enabledBuiltins = ['course_explainer_v1', 'general_tutor_v1'], overrides = {}) {
  return {
    environment: 'local',
    releasePosture: 'GO',
    generation: 3,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'b'.repeat(64),
    configJson: makePublishedConfig(primary.endpointId, enabledBuiltins),
    reviewCurrent: true,
    configValid: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint: primary,
    backupEndpoint: null,
    budget: {
      periodKey: '2026-12',
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 50_000n,
    },
    ...overrides,
  };
}

function makeLedger() {
  let seq = 0;
  return {
    async reserve() {
      seq += 1;
      return { attemptId: `att-s3-${seq}`, reservedMicroUsd: 400n };
    },
    async claim(attemptId) {
      return { attemptId, state: 'sending' };
    },
    async settle(params) {
      return {
        attemptId: params.attemptId,
        state: params.outcome === 'settled' ? 'settled' : params.outcome,
        settledMicroUsd: params.outcome === 'settled' ? 200n : 0n,
        backupAuthorized: false,
      };
    },
  };
}

test('Slice 3: profile_self_query routes locally (0 LLM) with Guardrail G5 accurate memory wording', () => {
  for (const prompt of [
    'do you know me ?',
    'Who am I?',
    'tu me connais ?',
    'qui suis-je ?',
    'تعرفني؟',
    'شكون أنا؟',
    'ta3rafni?',
  ]) {
    const decision = routeStudentChatIntent(prompt, { hasExplicitScope: false });
    assert.equal(decision.intent, 'profile_self_query', `expected profile_self_query for "${prompt}", got ${decision.intent}`);
  }

  // GetStudy v6 PR 1: Pure profile self-queries route locally even when a sticky PDF chip sits
  // in the composer, while document-referential questions stay strictly course_tutor!
  assert.equal(
    routeStudentChatIntent('do you know me?', { hasExplicitScope: true }).intent,
    'profile_self_query',
  );
  assert.equal(
    routeStudentChatIntent('What does this PDF say about me?', { hasExplicitScope: true }).intent,
    'course_tutor',
  );

  // Guardrail G5: distinguish memoryEnabled true, false, and undefined honestly
  const onReply = formatLocalProfileSelfReply(
    { memoryEnabled: true, academicLevel: 'ingenieur', detectedTrack: 'Télécom', teachingMode: 'concept_first' },
    'fr',
  );
  assert.match(onReply, /Cycle Ingénieur/);
  assert.match(onReply, /Télécom/);

  const offReply = formatLocalProfileSelfReply({ memoryEnabled: false }, 'en');
  assert.match(offReply, /paused/i);
  assert.doesNotMatch(offReply, /no personal preferences are stored/i);

  const unknownReply = formatLocalProfileSelfReply({ memoryEnabled: undefined }, 'en');
  assert.match(unknownReply, /couldn’t verify/i);
  assert.doesNotMatch(unknownReply, /paused/i);
});

test('Slice 3: document-referential routing guard and workspace-context relevance gating', () => {
  assert.equal(isDocumentReferentialWithoutScope("j'ai pas compris la 1ere page"), true);
  assert.equal(isDocumentReferentialWithoutScope('Explain page 3'), true);
  assert.equal(isDocumentReferentialWithoutScope('Fais exercice 4'), true);
  assert.equal(isDocumentReferentialWithoutScope('What does this PDF say?'), true);
  assert.equal(isDocumentReferentialWithoutScope('Explique le chapitre 5'), true);

  assert.equal(isDocumentReferentialWithoutScope('What is Big O notation?'), false);
  assert.equal(isDocumentReferentialWithoutScope('Explain recursion with a simple example'), false);
  assert.equal(isDocumentReferentialWithoutScope('Explique les pointeurs en C'), false);

  // Workspace context reads stay OFF for conceptual questions, ON for schedule/exam questions
  assert.equal(isWorkspaceContextRelevantQuestion('What is Big O notation?'), false);
  assert.equal(isWorkspaceContextRelevantQuestion('Explique les pointeurs en C'), false);
  assert.equal(isWorkspaceContextRelevantQuestion('Comment réviser pour mon examen demain ?'), true);
  assert.equal(isWorkspaceContextRelevantQuestion('Help me plan my revision before next week midterm'), true);
});

test('Slice 3: Guardrail G1 fail-closed history filter excludes unverified assistant turns and empties General Mode history', () => {
  const sampleHistory = [
    { role: 'user', content: 'Explique la page 1' },
    { role: 'assistant', content: 'Extrait confidentiel du PDF supprimé : int *p...' },
    { role: 'user', content: 'Et un exemple ?' },
  ];

  // General Mode Option A: fail-closed -> empty array (never replay under empty document manifest)
  assert.deepEqual(filterTrustedProviderHistory(sampleHistory, 'general_no_evidence'), []);

  // Course Mode: strips unverified client-supplied assistant turns
  const courseFiltered = filterTrustedProviderHistory(sampleHistory, 'course_grounded');
  assert.equal(courseFiltered.length, 2);
  assert.equal(courseFiltered.every((t) => t.role === 'user'), true);
});

test('Slice 3: buildCompactWorkspaceContextJson drops items cleanly without mid-string JSON truncation', async () => {
  const longExams = Array.from({ length: 3 }, (_, i) => ({
    title: `Examen très long numéro ${i + 1} `.repeat(3),
    starts_at: '2026-12-30T09:00:00Z',
  }));
  const longTasks = Array.from({ length: 3 }, (_, i) => ({
    title: `Devoir de programmation avancée ${i + 1} `.repeat(3),
    due_date: '2026-12-31',
    priority: 'high',
  }));
  const fakeClient = {
    from(table) {
      const data = table === 'calendar_events' ? longExams : longTasks;
      const chain = {
        select() { return chain; },
        eq() { return chain; },
        gte() { return chain; },
        lte() { return chain; },
        order() { return chain; },
        limit() { return Promise.resolve({ data, error: null }); },
      };
      return chain;
    },
  };
  const json = await buildCompactWorkspaceContextJson(fakeClient);
  assert.ok(typeof json === 'string' && json.length <= 550);
  // MUST parse cleanly as valid JSON (never sliced mid-string!)
  const parsed = JSON.parse(json);
  assert.ok(Array.isArray(parsed.upcomingExams));
  assert.ok(Array.isArray(parsed.pendingTasks));
});

test('Slice 3: general_no_evidence forbids source/derived/account_receipt blocks and non-empty canonicalSpans', () => {
  // Studio config approves general_tutor_v1 alongside course_explainer_v1, rejects general_tutor_v1 alone or unknown skills
  assert.equal(validateStudioConfig(makePublishedConfig(null, ['course_explainer_v1', 'general_tutor_v1'])).valid, true);
  assert.equal(validateStudioConfig(makePublishedConfig(null, ['general_tutor_v1'])).valid, false);
  assert.equal(validateStudioConfig(makePublishedConfig(null, ['course_explainer_v1', 'unapproved_skill'])).valid, false);
  // Admin normalizeStudioConfig preserves general_tutor_v1 when present
  const normWithGeneral = normalizeStudioConfig(makePublishedConfig(null, ['course_explainer_v1', 'general_tutor_v1']));
  assert.deepEqual(normWithGeneral.skills.enabledBuiltins, ['course_explainer_v1', 'general_tutor_v1']);
  const normBase = normalizeStudioConfig(makePublishedConfig(null, ['course_explainer_v1']));
  assert.deepEqual(normBase.skills.enabledBuiltins, ['course_explainer_v1']);

  // compileTutorPrompt enforces strict (groundingMode, skillId) parity
  assert.throws(
    () =>
      compileTutorPrompt({
        question: 'What is Big O?',
        skillId: 'general_tutor_v1',
        groundingMode: 'course_grounded',
        preferences: { language: 'en', depth: 'auto', courseFirst: true },
        evidence: [],
        maxTotalChars: 24_000,
      }),
    TutorContextError,
  );
  assert.throws(
    () =>
      compileTutorPrompt({
        question: 'What is Big O?',
        skillId: 'course_explainer_v1',
        groundingMode: 'general_no_evidence',
        preferences: { language: 'en', depth: 'auto', courseFirst: false },
        evidence: [],
        maxTotalChars: 24_000,
      }),
    TutorContextError,
  );

  // validateTutorDraft throws TutorOutputError if canonicalSpans non-empty in general_no_evidence EVEN for no_evidence outcome
  const dummySpan = {
    id: 's1',
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: 'v1',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: 5,
    quote: 'hello',
    quoteSha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  };
  assert.throws(
    () =>
      validateTutorDraft(
        { outcome: 'no_evidence', reason: 'none', blocks: [] },
        { canonicalSpans: [dummySpan], groundingMode: 'general_no_evidence' },
      ),
    TutorOutputError,
  );
  assert.throws(
    () =>
      verifyAcademicAnswer(
        { status: 'completed', rejectedBlockCount: 0, blocks: [{ type: 'text_block', provenance: 'general', text: 'hi', citations: [] }] },
        [dummySpan],
        { courseFirst: false, groundingMode: 'general_no_evidence' },
      ),
    /general_no_evidence/,
  );

  // verifyAcademicAnswer also blocks derivedFrom on general blocks in general_no_evidence
  const derivedFromReject = verifyAcademicAnswer(
    {
      status: 'completed',
      rejectedBlockCount: 0,
      blocks: [{ type: 'text_block', provenance: 'general', derivedFrom: ['b1'], text: 'Forged link', citations: [] }],
    },
    [],
    { courseFirst: false, groundingMode: 'general_no_evidence' },
  );
  assert.equal(derivedFromReject.passed, false);
  assert.equal(derivedFromReject.failureCode, 'general_mode_source_block_forbidden');

  // compileTutorPrompt refuses evidence spans in general_no_evidence mode
  assert.throws(
    () =>
      compileTutorPrompt({
        question: 'What is Big O?',
        skillId: 'general_tutor_v1',
        groundingMode: 'general_no_evidence',
        preferences: { language: 'en', depth: 'auto', courseFirst: false },
        evidence: [
          {
            id: 's1',
            documentId: '11111111-1111-4111-8111-111111111111',
            sourceVersion: 'v1',
            sourceSha256: 'a'.repeat(64),
            parser: 'pdfium',
            page: 1,
            start: 0,
            end: 5,
            quote: 'hello',
            quoteSha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
          },
        ],
        maxTotalChars: 24_000,
      }),
    TutorContextError,
  );

  // validateTutorDraft rejects forged source/derived/account_receipt blocks in general_no_evidence
  for (const badProv of ['source', 'derived', 'account_receipt']) {
    const res = validateTutorDraft(
      {
        outcome: 'answer',
        blocks: [{ type: 'text_block', provenance: badProv, text: 'Forged claim', citations: [] }],
      },
      { canonicalSpans: [], groundingMode: 'general_no_evidence' },
    );
    assert.equal(res.status, 'validation_failed', `provenance=${badProv} must be rejected in general_no_evidence`);
  }

  // Valid general block passes both validateTutorDraft AND verifyAcademicAnswer
  const goodDraft = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        { type: 'text_block', provenance: 'general', text: 'Big O describes the upper bound on runtime growth as input size n grows.', citations: [] },
        { type: 'formula_block', provenance: 'general', latex: '2 + 3 = 5', citations: [] },
      ],
    },
    { canonicalSpans: [], groundingMode: 'general_no_evidence' },
  );
  assert.equal(goodDraft.status, 'completed');
  const verified = verifyAcademicAnswer(goodDraft, [], {
    courseFirst: false,
    question: 'What is Big O?',
    groundingMode: 'general_no_evidence',
  });
  assert.equal(verified.passed, true);
  assert.equal(verified.verifiedFormulaCount, 1);

  // verifyAcademicAnswer also blocks any manually crafted source block under general_no_evidence
  const tamperedVerify = verifyAcademicAnswer(
    {
      status: 'completed',
      rejectedBlockCount: 0,
      blocks: [{ type: 'text_block', provenance: 'source', text: 'Forged', citations: [] }],
    },
    [],
    { courseFirst: false, groundingMode: 'general_no_evidence' },
  );
  assert.equal(tamperedVerify.passed, false);
  assert.equal(tamperedVerify.failureCode, 'general_mode_source_block_forbidden');
});

test('Slice 3: executeRoutedTutorTurn & runLiveRoutedTutorForAsk enforce Studio approval, Fence 1/2, and strict ZDR in general_no_evidence', async () => {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const parsed = JSON.parse(raw);
      seenRequests.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-s3-${seenRequests.length}`,
          model: parsed.model,
          provider: 'OpenAI',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  outcome: 'answer',
                  reason: null,
                  blocks: [
                    {
                      id: null,
                      type: 'text_block',
                      provenance: 'general',
                      derivedFrom: null,
                      citations: [],
                      text: 'Big O notation bounds how an algorithm scales as input size grows.',
                      latex: null,
                      units: null,
                      steps: null,
                      variant: null,
                      title: null,
                      caption: null,
                      headers: null,
                      rows: null,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 45, cost: 0.0001 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const ep = makeEndpoint();

  try {
    // 1. Fail closed when general_tutor_v1 is NOT in enabledBuiltins (0 remote calls!)
    const unapproved = await executeRoutedTutorTurn({
      route: 'standard',
      groundingMode: 'general_no_evidence',
      question: 'What is Big O notation?',
      canonicalSpans: [],
      openRouterOrigin: origin,
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-test-key',
      routingState: makeRoutingState(ep, ['course_explainer_v1']),
      ledger: makeLedger(),
      actor: { userId: '11111111-1111-4111-8111-111111111111', runId: '44444444-4444-4444-8444-444444444411', periodKey: '2026-12', baseIdempotencyKey: 'idem-s3-unapproved-01' },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(unapproved.mode, 'fallback_excerpts_only');
    assert.equal(unapproved.reason, 'general_skill_not_approved');
    assert.equal(seenRequests.length, 0);

    // 2. Fail closed when external_inference_disabled is active (0 remote calls!)
    const extDisabled = await executeRoutedTutorTurn({
      route: 'standard',
      groundingMode: 'general_no_evidence',
      question: 'What is Big O notation?',
      canonicalSpans: [],
      openRouterOrigin: origin,
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-test-key',
      routingState: makeRoutingState(ep, ['course_explainer_v1', 'general_tutor_v1'], {
        emergencyControls: { globalAiDisabled: false, externalInferenceDisabled: true, ingestionDisabled: false },
      }),
      ledger: makeLedger(),
      actor: { userId: '11111111-1111-4111-8111-111111111111', runId: '44444444-4444-4444-8444-444444444412', periodKey: '2026-12', baseIdempotencyKey: 'idem-s3-extdis-02' },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(extDisabled.mode, 'fallback_excerpts_only');
    assert.equal(extDisabled.reason, 'external_inference_disabled');
    assert.equal(seenRequests.length, 0);

    const makeMockServiceRpc = (attemptId) => ({
      async rpc(fn) {
        if (fn === 'get_active_routing_state') {
          const st = makeRoutingState(ep, ['course_explainer_v1', 'general_tutor_v1']);
          return {
            data: {
              ...st,
              canaryEligible: true,
              budget: {
                periodKey: '2026-12',
                policyConfigured: true,
                accountPaused: false,
                remainingBudgetMicroUsd: '50000',
              },
            },
            error: null,
          };
        }
        if (fn === 'reserve_attempt') return { data: { attemptId, reservedMicroUsd: '400' }, error: null };
        if (fn === 'claim_dispatch') return { data: { attemptId, state: 'sending' }, error: null };
        if (fn === 'settle_attempt' || fn === 'settle_attempt_v2') return { data: { attemptId, state: 'settled', settledMicroUsd: '100', backupAuthorized: false }, error: null };
        return { data: null, error: { message: `unexpected rpc ${fn}` } };
      },
    });

    // 3. Succeeds end-to-end when approved, with Fence 1 & Fence 2 invoked and strict ZDR json_schema
    const phases = [];
    const okGen = await runLiveRoutedTutorForAsk({
      question: 'What is Big O notation?',
      userId: '11111111-1111-4111-8111-111111111111',
      grounding: { kind: 'general_no_evidence' },
      citations: [],
      preferences: { language: 'en', depth: 'auto', courseFirst: false },
      idempotencyKey: 'idem-s3-ok-general-0001',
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
      serviceRpcClient: makeMockServiceRpc('att-live-1'),
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(okGen.mode, 'generated', `expected generated, got ${okGen.mode}:${okGen.reason ?? ''}`);
    assert.equal(okGen.groundingMode, 'general_no_evidence');
    assert.equal(okGen.blocks.length, 1);
    assert.equal(okGen.blocks[0].provenance, 'general');
    assert.deepEqual(phases, ['pre_disclosure', 'pre_release']);
    assert.equal(seenRequests[0].response_format.type, 'json_schema');
    assert.equal(seenRequests[0].provider.zdr, true);

    // 4. Fence 2 revocation after settlement blocks answer release
    const revokedGen = await runLiveRoutedTutorForAsk({
      question: 'What is Big O notation?',
      userId: '11111111-1111-4111-8111-111111111111',
      grounding: { kind: 'general_no_evidence' },
      citations: [],
      preferences: { language: 'en', depth: 'auto', courseFirst: false },
      idempotencyKey: 'idem-s3-revoked-0002',
      authorizeInputManifest: async (phase) =>
        phase === 'pre_disclosure' ? { authorized: true } : { authorized: false, reason: 'privacy_epoch_changed' },
      runtimeConfig: {
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sr-key',
        openRouterApiKey: 'sk-or-test-key',
        openRouterOrigin: origin,
        allowLoopbackMock: true,
        environment: 'local',
        releasePosture: 'GO',
      },
      serviceRpcClient: makeMockServiceRpc('att-live-2'),
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(revokedGen.mode, 'fallback_excerpts_only');
    assert.equal(revokedGen.authorizationRevoked, true);
    // 5. Early-exit !routingState in general_no_evidence preserves groundingMode and records studentOutcome='error'
    let earlyTelemetry = null;
    const earlyFail = await runLiveRoutedTutorForAsk({
      question: 'What is Big O notation?',
      userId: '11111111-1111-4111-8111-111111111111',
      grounding: { kind: 'general_no_evidence' },
      citations: [],
      preferences: { language: 'en', depth: 'auto', courseFirst: false },
      idempotencyKey: 'idem-s3-early-0003',
      runtimeConfig: {
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sr-key',
        openRouterApiKey: 'sk-or-test-key',
        openRouterOrigin: origin,
        allowLoopbackMock: true,
        environment: 'local',
        releasePosture: 'GO',
      },
      serviceRpcClient: { async rpc() { return { data: null, error: { message: 'db down' } }; } },
      onServerTelemetry: (t) => { earlyTelemetry = t; },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(earlyFail.mode, 'fallback_excerpts_only');
    assert.equal(earlyFail.groundingMode, 'general_no_evidence');
    assert.equal(earlyTelemetry?.studentOutcome, 'error');

    // 6. Course-grounded turn NEVER selects general_tutor_v1 even if enabledBuiltins lists it first or caller passes skillId='general_tutor_v1'
    const courseSpan = {
      id: 'c1:p1:n1',
      documentId: '11111111-1111-4111-8111-111111111111',
      sourceVersion: 'v1',
      sourceSha256: 'a'.repeat(64),
      parser: 'pdfium',
      page: 1,
      start: 0,
      end: 21,
      quote: 'Big O bounds scaling.',
      quoteSha256: createHash('sha256').update('Big O bounds scaling.', 'utf8').digest('hex'),
    };
    const courseReqCountBefore = seenRequests.length;
    await executeRoutedTutorTurn({
      route: 'standard',
      groundingMode: 'course_grounded',
      skillId: 'general_tutor_v1',
      question: 'Explain Big O from my course.',
      canonicalSpans: [courseSpan],
      openRouterOrigin: origin,
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-test-key',
      routingState: makeRoutingState(ep, ['general_tutor_v1', 'course_explainer_v1']),
      ledger: makeLedger(),
      actor: { userId: '11111111-1111-4111-8111-111111111111', runId: '44444444-4444-4444-8444-444444444413', periodKey: '2026-12', baseIdempotencyKey: 'idem-s3-parity-03' },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.ok(seenRequests.length > courseReqCountBefore);
    const sentMsgs = JSON.stringify(seenRequests[seenRequests.length - 1].messages);
    assert.match(sentMsgs, /SKILL\[course_explainer_v1@/);
    assert.doesNotMatch(sentMsgs, /SKILL\[general_tutor_v1@/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Slice 3: Guardrail G6 explicit "Answer without a PDF" mints fresh clientRequestId with cleared scope', () => {
  const scopedSnap = createImmutableRetryPayload({
    question: 'What is Big O?',
    mode: 'auto',
    source: { id: '25f89188-e111-4b67-ad91-033ef5ebea97', name: 'Chapitre 5', kind: 'document' },
    idempotencyKey: 'req-scoped-00000001',
  });
  const generalSnap = createImmutableRetryPayload({
    question: 'What is Big O?',
    mode: 'auto',
    source: undefined,
    allowGeneralFallback: true,
    history: [],
    idempotencyKey: 'req-general-00000002',
  });
  assert.notEqual(scopedSnap.idempotencyKey, generalSnap.idempotencyKey);
  const parsedGeneral = parseAskInput(JSON.parse(generalSnap.serializedBody));
  assert.ok(parsedGeneral);
  assert.equal(parsedGeneral.documentId, undefined);
  assert.equal(parsedGeneral.chapterId, undefined);
  assert.equal(parsedGeneral.allowGeneralFallback, true);
  assert.equal(parsedGeneral.clientRequestId, 'req-general-00000002');
});
