import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  TUTOR_ANSWER_STRICT_JSON_SCHEMA,
  TUTOR_ANSWER_STRICT_SCHEMA_NAME,
  TUTOR_ANSWER_STRICT_SCHEMA_TOKENS,
  adaptStrictProviderTutorDraft,
  isStructuredOutputQualified,
} from '../src/lib/ai/gateway/structured-schema.ts';
import { buildOpenRouterTutorRequest } from '../src/lib/ai/gateway/protocol.ts';
import { validateBilledTutorChoice } from '../src/lib/ai/gateway/transport.ts';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
import { validateTutorDraft } from '../src/lib/ai/tutor-output.ts';
import { compileTutorPrompt, isGraphIntentQuestion } from '../src/lib/ai/tutor-context.ts';
import {
  DEFAULT_RIGOR_HABITS,
  DEFAULT_STUDENT_TUTOR_MEMORY,
  buildPreferenceInspectorSummary,
  normalizeStudentMemoryRow,
} from '../src/lib/ai/personalization.ts';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSpan(id, quote) {
  return {
    id,
    documentId: '25f89188-e111-4b67-ad91-033ef5ebea97',
    sourceVersion: 'v1',
    sourceSha256: 'a'.repeat(64),
    parser: 'embedded_text',
    page: 1,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha256(quote),
  };
}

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

test('strict JSON schema is OpenAI-compatible and capability-gated per endpoint without relaxing ZDR', () => {
  assert.equal(TUTOR_ANSWER_STRICT_JSON_SCHEMA.type, 'object');
  assert.equal(TUTOR_ANSWER_STRICT_JSON_SCHEMA.additionalProperties, false);
  assert.ok(TUTOR_ANSWER_STRICT_SCHEMA_TOKENS > 100);
  // OpenAI / vLLM strict-mode requires `anyOf` for nullable arrays/enums rather than `type: ['array', 'null']` + `items`/`enum`.
  const blockProps = TUTOR_ANSWER_STRICT_JSON_SCHEMA.properties.blocks.items.properties;
  for (const field of ['derivedFrom', 'steps', 'headers', 'rows', 'variant', 'id', 'text']) {
    assert.ok(Array.isArray(blockProps[field].anyOf), `block.${field} must use strict anyOf`);
    assert.equal('type' in blockProps[field], false, `block.${field} must not mix multi-type arrays with items/enum`);
  }

  const openaiEp = makeEndpoint();
  const deepInfraEp = makeEndpoint({
    endpointId: 'openrouter-mistral-small-3-2-24b-deepinfra',
    provider: 'DeepInfra',
    modelRevision: 'mistralai/mistral-small-3.2-24b-instruct',
  });
  const unqualifiedEp = makeEndpoint({
    endpointId: 'other-ep',
    provider: 'UnknownProvider',
    modelRevision: 'vendor/model-v1',
  });
  assert.equal(isStructuredOutputQualified(openaiEp), true);
  assert.equal(isStructuredOutputQualified(deepInfraEp), true);
  assert.equal(isStructuredOutputQualified(unqualifiedEp), false);
  assert.equal(isStructuredOutputQualified(makeEndpoint({ supportsStructuredOutputs: false })), false);

  const span = makeSpan('doc1:p1:n1', 'Un pointeur contient l’adresse mémoire d’une autre variable.');
  const compiled = compileTutorPrompt({
    question: "j'ai pas compris la 1ere page",
    skillId: 'course_explainer_v1',
    preferences: { language: 'fr', depth: 'auto', courseFirst: true },
    evidence: [span],
    maxTotalChars: 24_000,
  });

  const strictReq = buildOpenRouterTutorRequest({
    endpoint: openaiEp,
    compiledPrompt: compiled,
    maxOutputTokens: 800,
    useStrictSchema: true,
    now: new Date('2026-12-29T00:00:00Z'),
  });
  assert.equal(strictReq.body.response_format.type, 'json_schema');
  assert.equal(strictReq.body.response_format.json_schema.name, TUTOR_ANSWER_STRICT_SCHEMA_NAME);
  assert.equal(strictReq.body.response_format.json_schema.strict, true);
  assert.equal(strictReq.body.provider.zdr, true);
  assert.equal(strictReq.body.provider.allow_fallbacks, false);
  assert.equal(strictReq.body.provider.require_parameters, true);

  // Unqualified endpoint stays on json_object even if useStrictSchema=true
  const fallbackReq = buildOpenRouterTutorRequest({
    endpoint: unqualifiedEp,
    compiledPrompt: compiled,
    maxOutputTokens: 800,
    useStrictSchema: true,
    now: new Date('2026-12-29T00:00:00Z'),
  });
  assert.equal(fallbackReq.body.response_format.type, 'json_object');
});

test('adaptStrictProviderTutorDraft strips nullable optional fields without bypassing required-field or citation validation', () => {
  const span = makeSpan('25f89188-e111-4b67-ad91-033ef5ebea97:p1:n1', 'Dans la déclaration int *p, l’étoile indique le type pointeur.');

  const providerStrictPayload = {
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        citations: [
          {
            spanId: '25f89188-e111-4b67-ad91-033ef5ebea97:p1:n1',
            // ASCII apostrophe matching PDF curly apostrophe!
            quote: "l'étoile indique le type pointeur",
          },
        ],
        text: 'Dans `int *p`, le symbole `*` indique que `p` est un pointeur.',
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
  };

  const receipt = {
    generationId: 'gen-strict-1',
    inputTokens: 100,
    outputTokens: 60,
    reportedMicroUsd: 50n,
    servedModelRevision: 'openai/gpt-4o-mini-2024-07-18',
    servedProvider: 'OpenAI',
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    modelRevisionDrift: false,
    providerDrift: false,
    suspiciousZeroCost: false,
  };

  const result = validateBilledTutorChoice(
    {
      choices: [
        {
          finish_reason: 'stop',
          message: { content: JSON.stringify(providerStrictPayload) },
        },
      ],
    },
    receipt,
    [span],
    { useStrictSchema: true },
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.projection.blocks.length, 1);
  // Returned quote MUST be the exact canonical PDF substring (with original curly apostrophe)!
  assert.equal(result.projection.blocks[0].citations[0].quote, 'l’étoile indique le type pointeur');
  assert.equal(
    result.projection.blocks[0].citations[0].quoteSha256,
    sha256('l’étoile indique le type pointeur'),
  );

  // Required field left null MUST still be rejected by validateTutorDraft!
  const missingText = adaptStrictProviderTutorDraft({
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'general',
        derivedFrom: null,
        citations: [],
        text: null,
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
  });
  const badProjection = validateTutorDraft(missingText, { canonicalSpans: [span] });
  assert.equal(badProjection.status, 'validation_failed');
});

test('findCanonicalQuoteSlice enforces strict context-sensitive prose normalization and blocks math/Arabic corruption (Audit Q4)', () => {
  // 1. Curly apostrophes, typographic quotes, NFD/NFC combining accents, and line-start list bullets PASS and return exact canonical slice
  const canonicalProse =
    'CHAPITRE 5 • LES POINTEURS\n' +
    '• Une variable « normale » contient l’adresse de e\u0301tude.\n' +
    'Calcul : 2 · 3 = 6 et 5 − 2 = 3.\n' +
    'الْعَرَبِيَّةُ الفصحى';
  const span = makeSpan('doc:p1:n1', canonicalProse);

  const okDraft = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Explication du pointeur.',
          citations: [
            {
              spanId: 'doc:p1:n1',
              quote: '- Une variable " normale " contient l\'adresse de étude.',
            },
          ],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  assert.equal(okDraft.status, 'completed');
  assert.equal(
    okDraft.blocks[0].citations[0].quote,
    '• Une variable « normale » contient l’adresse de e\u0301tude.',
  );

  // 2. FORBIDDEN: Middle dot (2 · 3 = 6) MUST NEVER match minus (2 - 3 = 6)
  const midDotReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Calcul.',
          citations: [{ spanId: 'doc:p1:n1', quote: '2 - 3 = 6' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  assert.equal(midDotReject.status, 'validation_failed');

  // 3. FORBIDDEN: Mid-line bullet `CHAPITRE 5 • LES POINTEURS` MUST NOT match hyphen `-`
  const midLineBulletReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Titre.',
          citations: [{ spanId: 'doc:p1:n1', quote: 'CHAPITRE 5 - LES POINTEURS' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  assert.equal(midLineBulletReject.status, 'validation_failed');

  // 4. FORBIDDEN: Math minus `−` (U+2212) MUST NOT match ASCII hyphen `-`
  const mathMinusReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Soustraction.',
          citations: [{ spanId: 'doc:p1:n1', quote: '5 - 2 = 3' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  assert.equal(mathMinusReject.status, 'validation_failed');

  // 5. FORBIDDEN: Stripping Arabic diacritics (tashkeel) MUST NOT match
  const arabicTashkeelReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Arabic.',
          citations: [{ spanId: 'doc:p1:n1', quote: 'العربية الفصحى' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  assert.equal(arabicTashkeelReject.status, 'validation_failed');

  // 6. Ambiguous normalized collision (two different raw slices normalizing identically) fails closed!
  const ambigSpan = makeSpan('doc:p1:n2', "l'adresse mémoire est unique; l’adresse mémoire est unique");
  const ambigReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Ambiguous test.',
          // Uses a quote form that does not match exact indexOf, forcing normalized path where both raw slices differ!
          citations: [{ spanId: 'doc:p1:n2', quote: 'l\u2018adresse mémoire est unique' }],
        },
      ],
    },
    { canonicalSpans: [ambigSpan] },
  );
  assert.equal(ambigReject.status, 'validation_failed');

  // 7. Cluster boundary integrity: dropping a trailing combining math diacritic (x̂ -> x) MUST FAIL
  const mathHatSpan = makeSpan('doc:p1:n3', 'l’estimateur sans biais est x\u0302 pour tout n.');
  const mathHatReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Estimateur.',
          citations: [{ spanId: 'doc:p1:n3', quote: "l'estimateur sans biais est x" }],
        },
      ],
    },
    { canonicalSpans: [mathHatSpan] },
  );
  assert.equal(mathHatReject.status, 'validation_failed');

  // 8. Cluster boundary integrity: dropping a trailing Arabic tashkeel mark MUST FAIL
  const arabicTrailSpan = makeSpan('doc:p1:n4', 'في  كَتَبَ  الطالب الدرس');
  const arabicTrailReject = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'Arabic cluster test.',
          citations: [{ spanId: 'doc:p1:n4', quote: 'في كَتَب' }],
        },
      ],
    },
    { canonicalSpans: [arabicTrailSpan] },
  );
  assert.equal(arabicTrailReject.status, 'validation_failed');
});

test('preference defaults and provenance inspector honor legacy_unknown without overwriting user choices (Audit Q8)', () => {
  assert.equal(DEFAULT_STUDENT_TUTOR_MEMORY.depth, 'auto');
  assert.equal(DEFAULT_STUDENT_TUTOR_MEMORY.teachingMode, 'concept_first');
  assert.deepEqual(DEFAULT_RIGOR_HABITS, ['use_course_notation']);

  const legacy = normalizeStudentMemoryRow({
    language: 'fr',
    depth: 'standard',
    depthSource: 'legacy_unknown',
    courseFirst: true,
    teachingMode: 'exam_rigor',
    teachingModeSource: 'legacy_unknown',
    rigorHabits: ['show_all_steps', 'use_course_notation'],
    rigorHabitsSource: 'legacy_unknown',
  });
  assert.equal(legacy.teachingMode, 'exam_rigor');
  assert.equal(legacy.teachingModeSource, 'legacy_unknown');
  assert.equal(legacy.depth, 'standard');
  assert.equal(legacy.depthSource, 'legacy_unknown');

  const inspector = buildPreferenceInspectorSummary(legacy);
  const depthEntry = inspector.find((e) => e.key === 'depth');
  const modeEntry = inspector.find((e) => e.key === 'teachingMode');
  assert.equal(depthEntry?.source, 'legacy_unknown');
  assert.equal(modeEntry?.source, 'legacy_unknown');
});

test('compileTutorPrompt omits variation_table/plot instructions for non-graph questions and includes them for graph questions', () => {
  const span = makeSpan('doc:p1:n1', 'Un pointeur contient une adresse mémoire en C.');
  const cPrompt = compileTutorPrompt({
    question: "j'ai pas compris la 1ere page",
    skillId: 'course_explainer_v1',
    preferences: { language: 'fr', depth: 'auto', courseFirst: true },
    evidence: [span],
    maxTotalChars: 24_000,
  });
  const cSkill = cPrompt.sections.find((s) => s.layer === 'builtin_skill')?.content ?? '';
  assert.equal(cSkill.includes('variation_table_block'), false);
  assert.equal(cSkill.includes('plot_block'), false);

  const graphPrompt = compileTutorPrompt({
    question: 'Trace le tableau de variation de f(x) = x^2 - 1',
    skillId: 'course_explainer_v1',
    preferences: { language: 'fr', depth: 'auto', courseFirst: true },
    evidence: [span],
    maxTotalChars: 24_000,
  });
  const graphSkill = graphPrompt.sections.find((s) => s.layer === 'builtin_skill')?.content ?? '';
  assert.equal(graphSkill.includes('variation_table_block'), true);
  assert.equal(graphSkill.includes('plot_block'), true);
  assert.equal(isGraphIntentQuestion('Trace le tableau de variation de f(x) = x^2 - 1'), true);
  assert.equal(isGraphIntentQuestion("j'ai pas compris la 1ere page"), false);
});

test('executeRoutedTutorTurn keeps json_object for graph prompts and reconciles backup strict-schema tokens on failover', async () => {
  const span = makeSpan('doc:p1:n1', 'La fonction f(x) = x^2 - 1 admet un minimum global en x = 0.');
  const seenRequests = [];
  let requestCount = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(raw);
      seenRequests.push(parsed);
      requestCount += 1;

      // Second test case simulates primary HTTP 503 -> qualified backup HTTP 200
      if (parsed.model === 'vendor/unqualified-primary') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
        return;
      }

      const content =
        parsed.response_format?.type === 'json_schema'
          ? JSON.stringify({
              outcome: 'answer',
              reason: null,
              blocks: [
                {
                  id: null,
                  type: 'text_block',
                  provenance: 'source',
                  derivedFrom: null,
                  citations: [{ spanId: 'doc:p1:n1', quote: 'La fonction f(x) = x^2 - 1 admet un minimum global en x = 0.' }],
                  text: 'Minimum atteint en x = 0.',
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
            })
          : JSON.stringify({
              outcome: 'answer',
              reason: null,
              blocks: [
                {
                  type: 'text_block',
                  provenance: 'source',
                  text: 'Minimum en x = 0.',
                  citations: [{ spanId: 'doc:p1:n1', quote: 'La fonction f(x) = x^2 - 1 admet un minimum global en x = 0.' }],
                },
              ],
            });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gen-slice2-${requestCount}`,
          model: parsed.model,
          provider: parsed.provider?.only?.[0] ?? 'OpenAI',
          choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 150, completion_tokens: 40, cost: 0.0001 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;

  const reservedInputs = [];
  const ledger = {
    async reserve(params) {
      reservedInputs.push({ idem: params.idempotencyKey, estInputTokens: params.estInputTokens });
      return { attemptId: `att-${reservedInputs.length}`, reservedMicroUsd: 500n };
    },
    async claim(attemptId) {
      return { attemptId, state: 'sending' };
    },
    async settle(params) {
      const backupAuthorized =
        params.outcome === 'failed_unbilled' &&
        [404, 502, 503].includes(params.httpStatus) &&
        params.retryAfterSec === null;
      return {
        attemptId: params.attemptId,
        state: params.outcome === 'uncertain' ? 'uncertain_quarantined' : params.outcome,
        settledMicroUsd: params.outcome === 'settled' ? 350n : 0n,
        backupAuthorized,
      };
    },
  };

  const publishedConfig = (primaryId, backupId = null) => ({
    schemaVersion: 'ai-studio-config-v1',
    routing: { routineTutorEndpointId: primaryId, routineTutorBackupEndpointId: backupId },
    retrieval: { embeddingSpaceId: 'e5-small-v1', denseFallbackEnabled: true, rrfK: 60, maxEvidenceSpans: 6 },
    prompts: { courseExplainerVersion: '1.2.0' },
    skills: { enabledBuiltins: ['course_explainer_v1'] },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
    deferredCapabilities: { accountWritesEnabled: false, deepRouteEnabled: false, visualRouteEnabled: false, voiceEnabled: false, memoryEnabled: false },
  });

  const makeState = (primary, backup = null) => ({
    environment: 'local',
    releasePosture: 'GO',
    generation: 2,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'b'.repeat(64),
    configJson: publishedConfig(primary.endpointId, backup?.endpointId ?? null),
    reviewCurrent: true,
    configValid: true,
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
      remainingBudgetMicroUsd: 50_000n,
    },
  });

  try {
    // A. Graph-intent question on strict-schema-qualified endpoint MUST downgrade response_format to json_object
    const openaiEp = makeEndpoint();
    const graphRes = await executeRoutedTutorTurn({
      route: 'standard',
      question: 'Trace le tableau de variation de f(x) = x^2 - 1',
      requiredEvidenceComplete: true,
      canonicalSpans: [span],
      openRouterOrigin: origin,
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-test-key',
      routingState: makeState(openaiEp, null),
      ledger,
      actor: { userId: '11111111-1111-4111-8111-111111111111', runId: '44444444-4444-4444-8444-444444444441', periodKey: '2026-12', baseIdempotencyKey: 'idem-graph-slice2-0001' },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(graphRes.mode, 'generated', `expected generated, got ${graphRes.mode}:${graphRes.reason ?? ''}`);
    assert.equal(seenRequests[0].response_format.type, 'json_object');

    // B. Unqualified primary -> strict-schema-qualified backup reconciles schema token overhead & reserves extra tokens
    const unqualifiedPrimary = makeEndpoint({
      endpointId: 'unqualified-primary',
      provider: 'VendorA',
      modelRevision: 'vendor/unqualified-primary',
      inputNanoUsdPerToken: 150,
      outputNanoUsdPerToken: 600,
    });
    const qualifiedBackup = makeEndpoint({
      endpointId: 'openrouter-gpt-4o-mini-2024-07-18-openai',
      provider: 'OpenAI',
      modelRevision: 'openai/gpt-4o-mini-2024-07-18',
      inputNanoUsdPerToken: 150,
      outputNanoUsdPerToken: 600,
    });

    const failoverRes = await executeRoutedTutorTurn({
      route: 'standard',
      question: 'Explique le minimum de cette fonction.',
      requiredEvidenceComplete: true,
      canonicalSpans: [span],
      openRouterOrigin: origin,
      allowLoopbackMock: true,
      openRouterApiKey: 'sk-or-test-key',
      routingState: makeState(unqualifiedPrimary, qualifiedBackup),
      ledger,
      actor: { userId: '11111111-1111-4111-8111-111111111111', runId: '44444444-4444-4444-8444-444444444442', periodKey: '2026-12', baseIdempotencyKey: 'idem-failover-slice2-0002' },
      now: () => new Date('2026-12-29T00:00:00Z'),
    });
    assert.equal(failoverRes.mode, 'generated', `expected generated, got ${failoverRes.mode}:${failoverRes.reason ?? ''}`);
    assert.equal(failoverRes.usedBackup, true);
    assert.equal(seenRequests[1].response_format.type, 'json_object');
    assert.equal(seenRequests[2].response_format.type, 'json_schema');
    // Backup reservation MUST include TUTOR_ANSWER_STRICT_SCHEMA_TOKENS beyond primary's estInputTokens!
    const primaryEstTokens = reservedInputs[1].estInputTokens;
    const backupEstTokens = reservedInputs[2].estInputTokens;
    assert.ok(
      backupEstTokens >= primaryEstTokens + TUTOR_ANSWER_STRICT_SCHEMA_TOKENS,
      `expected backup estInputTokens (${backupEstTokens}) >= primary (${primaryEstTokens}) + schema (${TUTOR_ANSWER_STRICT_SCHEMA_TOKENS})`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
