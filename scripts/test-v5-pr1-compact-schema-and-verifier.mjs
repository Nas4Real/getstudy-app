import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { buildMicroSpanIndex } from '../src/lib/ai/micro-spans.ts';
import {
  isTruncationSalvageAllowed,
  parseStrictSingleJsonEnvelope,
  salvageTruncatedV2Sections,
} from '../src/lib/ai/gateway/local-json-repair.ts';
import {
  TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
  TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME,
  resolveConfiguredSchemaVersion,
} from '../src/lib/ai/gateway/structured-schema-v2.ts';
import { TUTOR_ANSWER_STRICT_JSON_SCHEMA } from '../src/lib/ai/gateway/structured-schema.ts';
import {
  extractLatexMathExpressions,
  normalizeAndValidateV2Draft,
} from '../src/lib/ai/semantic-normalizer.ts';
import { validateBilledTutorChoice } from '../src/lib/ai/gateway/transport.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import { runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';
import { tokenizeRichMarkdownBlocks } from '../src/components/common/rich-text-scanner.ts';

const DOC_ID = '25f89188-e111-4b67-ad91-033ef5ebea97';
const SOURCE_SHA = 'a'.repeat(64);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function makeSpan(id, page, quote) {
  return {
    id,
    documentId: DOC_ID,
    sourceVersion: 'v-live-1',
    sourceSha256: SOURCE_SHA,
    parser: 'pdfium',
    page,
    start: 0,
    end: Array.from(quote).length,
    quote,
    quoteSha256: sha256(quote),
  };
}

const POINTER_SPAN = makeSpan(
  `${DOC_ID}:p1:n1`,
  1,
  '1. Une variable possède une adresse et une valeur. Une variable normale contient une valeur ; un pointeur contient une adresse mémoire. Exemple : int x = 8; int *p = &x;',
);

const OHM_SPAN = makeSpan(
  `${DOC_ID}:p2:n1`,
  2,
  "La loi d'Ohm relie tension, résistance et courant : U = R * I. Elle s'applique pour R > 0 et ne s'applique pas aux dipôles non linéaires.",
);

const DOMAIN_SPAN = makeSpan(
  `${DOC_ID}:p3:n1`,
  3,
  "Pour résoudre (x^2 - 1)/(x - 1) = 2, on impose d'abord x ≠ 1. La simplification donne x + 1 = 2, donc x = 1, qui est exclu du domaine : S = ∅.",
);

function makeReceipt(outputTokens = 320) {
  return {
    generationId: 'gen-v5-pr1',
    inputTokens: 1100,
    outputTokens,
    reportedMicroUsd: 350n,
    servedModelRevision: 'openai/gpt-4o-mini-2024-07-18',
    servedProvider: 'OpenAI',
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    modelRevisionDrift: false,
    providerDrift: false,
    suspiciousZeroCost: false,
  };
}

test('F01: buildMicroSpanIndex enforces true private-closure immutability, exact offsets, and explicit overflow policy', () => {
  const index = buildMicroSpanIndex([POINTER_SPAN, OHM_SPAN]);
  assert.ok(index.size >= 2);
  assert.match(index.manifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(index.evidenceCoverageIncomplete, false);
  assert.equal(index.omittedSpanCount, 0);

  // F01: No internal Map exposed; index and entries are frozen
  assert.equal('set' in index, false);
  assert.equal('delete' in index, false);
  assert.equal('clear' in index, false);
  assert.throws(() => {
    index.size = 999;
  }, TypeError);

  const s1 = index.resolve('S1');
  assert.ok(s1);
  assert.equal(s1.manifestSha256, index.manifestSha256);
  assert.throws(() => {
    s1.quote = 'tampered';
  }, TypeError);

  // Exact codepoint round-trip invariant against parent span
  for (const ms of index.listAll()) {
    const parent = ms.parentSpanId === POINTER_SPAN.id ? POINTER_SPAN : OHM_SPAN;
    const cps = Array.from(parent.quote);
    const sliced = cps.slice(ms.start - parent.start, ms.end - parent.start).join('');
    assert.equal(sliced, ms.quote);
    assert.equal(sha256(ms.quote), ms.quoteSha256);
  }

  // Prompt items contain zero UUIDs or sourceVersion metadata
  for (const item of index.listPromptItems()) {
    assert.match(item.id, /^S\d+$/);
    assert.equal(JSON.stringify(item).includes(DOC_ID), false);
  }

  // Explicit overflow policy records incomplete coverage instead of silently dropping
  const overflowIdx = buildMicroSpanIndex([POINTER_SPAN, OHM_SPAN, DOMAIN_SPAN], {
    maxSpans: 2,
    maxTotalChars: 200,
  });
  assert.equal(overflowIdx.evidenceCoverageIncomplete, true);
  assert.ok(overflowIdx.omittedSpanCount > 0);
});

test('Schema v2 is >= 65% smaller than v1 with zero nullable section fields and supports env rollback', () => {
  const v1Len = JSON.stringify(TUTOR_ANSWER_STRICT_JSON_SCHEMA).length;
  const v2Len = JSON.stringify(TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA).length;
  assert.equal(TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME, 'getstudy_tutor_answer_v2');
  assert.ok(v2Len < v1Len * 0.35, `Expected v2 (${v2Len}c) < 35% of v1 (${v1Len}c)`);
  assert.deepEqual(
    TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA.properties.sections.items.required,
    ['kind', 'body', 'cites'],
  );
  assert.equal(resolveConfiguredSchemaVersion({}), 'v2');
  assert.equal(resolveConfiguredSchemaVersion({ GETSTUDY_AI_SCHEMA_VERSION: 'v1' }), 'v1');
});

test('F06: parseStrictSingleJsonEnvelope rejects duplicate keys, multi-object ambiguity, refusals+JSON, and fuzz inputs safely', () => {
  // Valid single envelope + single markdown json fence + trailing comma
  const ok = parseStrictSingleJsonEnvelope(
    '```json\n{"status":"answer","reason":null,"sections":[{"kind":"general","body":"Hi","cites":[],},]}\n```',
  );
  assert.equal(ok.ok, true);

  // Duplicate keys at root & nested depth MUST be rejected even in complete JSON
  assert.deepEqual(
    parseStrictSingleJsonEnvelope('{"status":"answer","status":"no_evidence","reason":null,"sections":[]}'),
    { ok: false, reason: 'duplicate_key' },
  );
  assert.deepEqual(
    parseStrictSingleJsonEnvelope(
      '{"status":"answer","reason":null,"sections":[{"kind":"course","kind":"general","body":"x","cites":[]}]}',
    ),
    { ok: false, reason: 'duplicate_key' },
  );
  // Prototype pollution keys rejected
  assert.deepEqual(
    parseStrictSingleJsonEnvelope('{"__proto__":{"polluted":true},"status":"answer"}'),
    { ok: false, reason: 'duplicate_key' },
  );
  // Multiple JSON objects or refusal followed by JSON rejected unambiguously
  assert.deepEqual(
    parseStrictSingleJsonEnvelope('{"status":"answer","reason":null,"sections":[]} {"status":"no_evidence"}'),
    { ok: false, reason: 'ambiguous_envelope' },
  );
  assert.deepEqual(
    parseStrictSingleJsonEnvelope('I cannot comply with that request. {"status":"answer","reason":null,"sections":[]}'),
    { ok: false, reason: 'ambiguous_envelope' },
  );
  // Deep nesting rejected
  const deep = '{"a":'.repeat(20) + '1' + '}'.repeat(20);
  assert.deepEqual(parseStrictSingleJsonEnvelope(deep), { ok: false, reason: 'max_depth_exceeded' });

  // Deterministic fuzz pass over parser + normalizer + Markdown scanner (must NEVER throw uncaught errors)
  const fuzzPayloads = [
    '',
    '   ',
    '{',
    '{}',
    '[]',
    'null',
    '{"status":"answer","sections":[{"body":"\\uZZZZ"}]}',
    '{"status":"answer","sections":[{"kind":"general","body":"![track](https://evil.test/x.png)","cites":[]}]}',
    '{"status":"answer","sections":[{"kind":"general","body":"[click](https://evil.test)","cites":[]}]}',
    '{"status":"answer","sections":[{"kind":"general","body":"```c\\nint *p = &x;","cites":[]}]}',
    '{"status":"answer","sections":[{"kind":"general","body":"<svg/onload=alert(1)>","cites":[]}]}',
    '{"status":"answer","sections":[{"kind":"general","body":"x\\u0000y","cites":[]}]}',
    '```json\n{"status":"answer"',
    '{"status":"answer","reason":null,"sections":' + '['.repeat(25),
    '{"a":1e99999}',
  ];
  for (const payload of fuzzPayloads) {
    const p = parseStrictSingleJsonEnvelope(payload);
    if (p.ok) {
      const norm = normalizeAndValidateV2Draft(p.value, {
        microSpanIndex: null,
        groundingMode: 'general_no_evidence',
      });
      assert.equal(norm.status, 'validation_failed', `Fuzz payload unexpectedly passed: ${payload}`);
    }
    const mdBlocks = tokenizeRichMarkdownBlocks(payload);
    assert.ok(Array.isArray(mdBlocks));
  }
});

test('Q1/Q4/F02/F03: v2 eliminates all 10 PR 0 defects with zero citation laundering and honest 5-state attribution', () => {
  const ptrIdx = buildMicroSpanIndex([POINTER_SPAN]);
  const ohmIdx = buildMicroSpanIndex([OHM_SPAN]);
  const ptrId = ptrIdx.listPromptItems()[0].id;
  const ohmId = ohmIdx.listPromptItems()[0].id;

  // 1. Benign FR pointers + practice + GFM table in v2 -> PASSES with source_supported & table_block!
  const goodV2 = {
    status: 'answer',
    reason: null,
    sections: [
      {
        kind: 'course',
        body:
          '## Les pointeurs en C\nUn pointeur est une variable qui stocke une adresse mémoire (`int *p = &x;`).\n\n| Opérateur | Rôle |\n| --- | --- |\n| `&x` | Adresse de `x` |\n| `*p` | Valeur pointée |',
        cites: [ptrId],
      },
      {
        kind: 'practice',
        body: '**Exercice 1 :** Soit `int a = 12; int *p = &a;`. Que vaut `*p` ?',
        cites: [],
      },
    ],
  };
  const goodProj = normalizeAndValidateV2Draft(goodV2, {
    microSpanIndex: ptrIdx,
    groundingMode: 'course_grounded',
  });
  assert.equal(goodProj.status, 'completed');
  assert.ok(goodProj.blocks.some((b) => b.type === 'table_block'));
  assert.ok(goodProj.blocks.some((b) => b.type === 'text_block' && b.sectionRole === 'practice'));
  const goodVerify = verifyAcademicAnswer(goodProj, [POINTER_SPAN], { courseFirst: true });
  assert.equal(goodVerify.passed, true);
  assert.equal(goodVerify.attributionState, 'source_supported');

  // 2. Zero Citation Laundering: unsupported kind:"course" section with bad cite is REJECTED (never relabeled general!)
  const badCourseCite = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [{ kind: 'course', body: 'Théorème inventé sur les pointeurs.', cites: ['S99'] }],
    },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  assert.equal(badCourseCite.status, 'validation_failed');
  assert.equal(badCourseCite.reason, 'all_blocks_rejected:citation_span_unknown');

  // 3. F02: Model labels false claim about the student PDF as kind:"general" -> REJECTED!
  const f02Proj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'general',
          body: 'Dans la page 1 de ton cours, ton professeur explique que les pointeurs contiennent directement les valeurs.',
          cites: [],
        },
      ],
    },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  const f02Verify = verifyAcademicAnswer(f02Proj, [POINTER_SPAN], { courseFirst: false });
  assert.equal(f02Verify.passed, false);
  assert.equal(f02Verify.failureCode, 'unverified_course_claim_in_general');

  // 4. F03: Cross-language AR and EN explanations of French PDF PASS with attributionState = 'translation_unverified' (NEVER green verified!)
  for (const body of [
    'المؤشر هو متغير يخزّن عنوانًا في الذاكرة بدلاً من القيمة المباشرة.',
    'It holds a slot in RAM instead of keeping a plain value directly.',
  ]) {
    const xlangProj = normalizeAndValidateV2Draft(
      { status: 'answer', reason: null, sections: [{ kind: 'course', body, cites: [ptrId] }] },
      { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
    );
    const xlangVerify = verifyAcademicAnswer(xlangProj, [POINTER_SPAN], { courseFirst: true });
    assert.equal(xlangVerify.passed, true);
    assert.equal(xlangVerify.attributionState, 'translation_unverified');
    assert.equal(xlangVerify.blockReports[0].verdict, 'translation_unverified');
  }

  // 5. Q1: Contrastive definition swap ("Un pointeur contient directement la valeur") -> REJECTED!
  const swapProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: 'Un pointeur contient directement la valeur de la variable.',
          cites: [ptrId],
        },
      ],
    },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  const swapVerify = verifyAcademicAnswer(swapProj, [POINTER_SPAN], { courseFirst: true });
  assert.equal(swapVerify.passed, false);
  assert.equal(swapVerify.failureCode, 'definition_swap_contradiction');

  // 6. Q1: Negation amputation on Ohm's law -> REJECTED!
  const negProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: "La loi d'Ohm s'applique aux dipôles non linéaires.",
          cites: [ohmId],
        },
      ],
    },
    { microSpanIndex: ohmIdx, groundingMode: 'course_grounded' },
  );
  const negVerify = verifyAcademicAnswer(negProj, [OHM_SPAN], { courseFirst: true });
  assert.equal(negVerify.passed, false);
  assert.equal(negVerify.failureCode, 'negation_contradiction');

  // 7. Q1: Domain/condition amputation ("pour tout R") -> REJECTED!
  const condProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: "La loi d'Ohm relie tension et courant pour tout R dans tous les cas.",
          cites: [ohmId],
        },
      ],
    },
    { microSpanIndex: ohmIdx, groundingMode: 'course_grounded' },
  );
  const condVerify = verifyAcademicAnswer(condProj, [OHM_SPAN], { courseFirst: true });
  assert.equal(condVerify.passed, false);
  assert.equal(condVerify.failureCode, 'condition_amputation');

  // 8. Q4: Inline Markdown LaTeX formula contradiction ($U = R / I$) inside prose -> REJECTED!
  assert.deepEqual(extractLatexMathExpressions("Tension: $U = R / I$ et `int *p = &x;`"), ['U = R / I']);
  const latexProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: "D'après la loi d'Ohm, la tension vaut $U = R / I$.",
          cites: [ohmId],
        },
      ],
    },
    { microSpanIndex: ohmIdx, groundingMode: 'course_grounded' },
  );
  const latexVerify = verifyAcademicAnswer(latexProj, [OHM_SPAN], { courseFirst: true });
  assert.equal(latexVerify.passed, false);
  assert.equal(latexVerify.failureCode, 'formula_contradiction');
});

test('Q5/F07: Truncation salvage recovers complete practice exercises ONLY and strictly forbids incomplete math proofs/code/refusals', () => {
  const ptrIdx = buildMicroSpanIndex([POINTER_SPAN]);
  const domIdx = buildMicroSpanIndex([DOMAIN_SPAN]);
  const ptrId = ptrIdx.listPromptItems()[0].id;
  const domId = domIdx.listPromptItems()[0].id;

  // 1. Practice exercises truncated mid-exercise 3 -> salvages complete anchor + 2 exercises with truncated: true
  const truncatedPractice =
    `{"status":"answer","reason":null,"sections":[{"kind":"course","body":"Un pointeur stocke une adresse mémoire.","cites":["${ptrId}"]},{"kind":"practice","body":"Exercice 1 : Soit int a = 4; int *p = &a;","cites":[]},{"kind":"practice","body":"Exercice 2 : Modifie a via *p = 10;","cites":[]},{"kind":"practice","body":"Exercice 3 : écris un prog`;

  const salvagedChoice = validateBilledTutorChoice(
    { choices: [{ finish_reason: 'length', message: { content: truncatedPractice } }] },
    makeReceipt(),
    [POINTER_SPAN],
    {
      schemaVersion: 'v2',
      microSpanIndex: ptrIdx,
      groundingMode: 'course_grounded',
      salvagePolicy: {
        skillId: 'course_explainer_v1',
        turnIntentCue: 'practice_exercises',
        question: "donnes moi des exercices d'entrainement pour cette page",
      },
    },
  );
  assert.equal(salvagedChoice.status, 'partial');
  assert.equal(salvagedChoice.projection.truncated, true);
  assert.equal(salvagedChoice.projection.blocks.length, 3);

  // 2. Incomplete math proof (x^2 - 1)/(x - 1) = 2 -> NEVER salvaged!
  assert.equal(
    isTruncationSalvageAllowed({
      finishReason: 'length',
      skillId: 'course_explainer_v1',
      question: 'Résous (x^2 - 1)/(x - 1) = 2',
    }),
    false,
  );
  assert.equal(
    isTruncationSalvageAllowed({
      finishReason: 'length',
      skillId: 'exam_rigor_v1',
      question: 'Explique la page 3',
    }),
    false,
  );
  const truncatedMath =
    `{"status":"answer","reason":null,"sections":[{"kind":"course","body":"On simplifie en x + 1 = 2 donc x = 1.","cites":["${domId}"]},{"kind":"course","body":"Mais x = 1 est exc`;
  const blockedMath = validateBilledTutorChoice(
    { choices: [{ finish_reason: 'length', message: { content: truncatedMath } }] },
    makeReceipt(),
    [DOMAIN_SPAN],
    {
      schemaVersion: 'v2',
      microSpanIndex: domIdx,
      groundingMode: 'course_grounded',
      salvagePolicy: {
        skillId: 'course_explainer_v1',
        question: 'Résous (x^2 - 1)/(x - 1) = 2',
      },
    },
  );
  assert.equal(blockedMath.status, 'fallback_excerpts_only');
  assert.equal(blockedMath.reason, 'truncated_output');

  // 3. Truncated refusal or content_filter -> NEVER salvaged!
  assert.equal(
    salvageTruncatedV2Sections(
      '{"status":"no_evidence","reason":"Not in PDF","sections":[{"kind":"general","body":"x","cites":[]',
      { finishReason: 'length', turnIntentCue: 'practice_exercises' },
    ).ok,
    false,
  );
  assert.equal(
    isTruncationSalvageAllowed({ finishReason: 'content_filter', turnIntentCue: 'practice_exercises' }),
    false,
  );
});

test('E2E: runLiveRoutedTutorForAsk with schemaVersion=v2 sends compact 3-field schema, S-ids, zero plugins, and returns verified attributionState', async () => {
  let capturedBody = null;
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-v2-e2e-1',
          model: 'openai/gpt-4o-mini-2024-07-18',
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
                      kind: 'course',
                      body: 'Un pointeur est une variable qui stocke une adresse mémoire (`int *p = &x;`).',
                      cites: ['S1'],
                    },
                    {
                      kind: 'practice',
                      body: '**Exercice 1 :** Déclare un pointeur `p` sur `int a = 5;` et affiche `*p`.',
                      cites: [],
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 920, completion_tokens: 180, cost: 0.000246 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const rpcClient = {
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
                  routineTutorEndpointId: 'openrouter-gpt-4o-mini-2024-07-18-openai',
                  routineTutorBackupEndpointId: null,
                },
                retrieval: {
                  embeddingSpaceId: 'e5-small-v1',
                  denseFallbackEnabled: false,
                  rrfK: 60,
                  maxEvidenceSpans: 6,
                },
                prompts: { courseExplainerVersion: '1.0.0' },
                skills: { enabledBuiltins: ['course_explainer_v1', 'general_tutor_v1'] },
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
                endpointId: 'openrouter-gpt-4o-mini-2024-07-18-openai',
                provider: 'OpenAI',
                exactEndpointSlug: 'openai',
                modelRevision: 'openai/gpt-4o-mini-2024-07-18',
                modality: 'text',
                capabilityClass: 'routine_tutor',
                region: 'us',
                approvalStatus: 'approved',
                privateDataApproved: true,
                zdrEnforced: true,
                allowDataCollection: false,
                retentionPolicy: 'zero_data_retention',
                expiresAt: '2027-06-01T00:00:00.000Z',
                inputNanoUsdPerToken: 150,
                outputNanoUsdPerToken: 600,
                maxRpm: 60,
                maxTpm: 120000,
                maxConcurrency: 5,
                supportsStructuredOutputs: true,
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
        if (fn === 'reserve_attempt') return { data: { attemptId: 'att-v2-1', reservedMicroUsd: '900' }, error: null };
        if (fn === 'claim_dispatch') return { data: { attemptId: 'att-v2-1', state: 'sending' }, error: null };
        if (fn === 'settle_attempt' || fn === 'settle_attempt_v2') {
          return { data: { attemptId: 'att-v2-1', state: 'settled', settledMicroUsd: '246' }, error: null };
        }
        return { data: null, error: { message: 'unexpected rpc ' + fn } };
      },
    };

    let lastTel = null;
    const result = await runLiveRoutedTutorForAsk({
      question: "donnes moi des exercices d'entrainement pour cette page",
      userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
      grounding: { kind: 'course_grounded' },
      citations: [
        {
          documentId: DOC_ID,
          title: 'Chapitre 5 Les pointeurs',
          page: 1,
          passageNumber: 1,
          excerpt: POINTER_SPAN.quote,
          mimeType: 'application/pdf',
          extractionMethod: 'embedded_text',
          sourceVersion: 'v-live-1',
          sourceSha256: SOURCE_SHA,
        },
      ],
      preferences: { language: 'fr', depth: 'standard', courseFirst: true },
      turnIntentCue: 'practice_exercises',
      schemaVersion: 'v2',
      idempotencyKey: 'pr1-v2-e2e-test-key',
      authorizeInputManifest: async () => ({ authorized: true }),
      serviceRpcClient: rpcClient,
      now: () => new Date('2026-12-29T12:00:00Z'),
      onServerTelemetry: (t) => {
        lastTel = t;
      },
      runtimeConfig: {
        supabaseUrl: 'http://127.0.0.1:55421',
        serviceRoleKey: 'dummy-key',
        openRouterApiKey: 'sk-or-test-key-01234567890123456789',
        openRouterOrigin: `http://127.0.0.1:${port}`,
        allowLoopbackMock: true,
        environment: 'local',
      },
    });

    assert.equal(result.mode, 'generated', `got ${JSON.stringify(result)} tel=${JSON.stringify(lastTel)}`);
    assert.equal(result.status, 'completed');
    assert.equal(result.attributionState, 'source_supported');
    assert.equal(result.blocks.length, 2);
    assert.equal(result.blocks[0].citations[0].documentId, DOC_ID);
    assert.equal(result.blocks[0].citations[0].microSpanId, 'S1');

    // Verify wire request used compact v2 schema, zero plugins, strict ZDR, and S1 evidence without UUIDs
    assert.equal(capturedBody.response_format.type, 'json_schema');
    assert.equal(capturedBody.response_format.json_schema.name, 'getstudy_tutor_answer_v2');
    assert.equal('plugins' in capturedBody, false);
    assert.equal(capturedBody.provider.zdr, true);
    assert.equal(capturedBody.provider.require_parameters, true);
    assert.equal(capturedBody.messages[1].content.includes('"id":"S1"'), true);
    assert.equal(capturedBody.messages[1].content.includes(DOC_ID), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PR 1 review regressions: plain-text formulas, currency+math, Arabic proof/quantifier boundaries, mixed-script gaming, trailing dup keys, partial status, multi-line display math, & broadened F02', () => {
  const ptrIdx = buildMicroSpanIndex([POINTER_SPAN]);
  const ohmIdx = buildMicroSpanIndex([OHM_SPAN]);
  const ptrId = ptrIdx.listPromptItems()[0].id;
  const ohmId = ohmIdx.listPromptItems()[0].id;

  // 1. Plain-text formula contradiction (no $ delimiters) AND currency+math differential
  assert.deepEqual(
    extractLatexMathExpressions('Le livre coûte $5 et la formule est $U = R / I$.'),
    ['U = R / I'],
  );
  const plainFormulaProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: "D'après la loi d'Ohm, la tension vaut U = R / I.",
          cites: [ohmId],
        },
      ],
    },
    { microSpanIndex: ohmIdx, groundingMode: 'course_grounded' },
  );
  const plainFormulaVerify = verifyAcademicAnswer(plainFormulaProj, [OHM_SPAN], { courseFirst: true });
  assert.equal(plainFormulaVerify.passed, false);
  assert.equal(plainFormulaVerify.failureCode, 'formula_contradiction');

  // 2. Arabic math-proof salvage MUST be blocked (no ASCII \b bug) + Arabic universal quantifier domain amputation
  assert.equal(
    isTruncationSalvageAllowed({
      finishReason: 'length',
      skillId: 'course_explainer_v1',
      question: 'برهن أن الدالة متصلة على المجال',
    }),
    false,
  );
  const arCondProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: 'قانون أوم صالح دائما لكل المقاومات',
          cites: [ohmId],
        },
      ],
    },
    { microSpanIndex: ohmIdx, groundingMode: 'course_grounded' },
  );
  const arCondVerify = verifyAcademicAnswer(arCondProj, [OHM_SPAN], { courseFirst: true });
  assert.equal(arCondVerify.passed, false);
  assert.equal(arCondVerify.failureCode, 'condition_amputation');

  // 3. Mixed-script gaming (8 Arabic chars prepended to unrelated French hallucination) MUST fail ungrounded_source_claim
  const gamedProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        {
          kind: 'course',
          body: 'ملاحظة مهمة: La photosynthèse transforme la lumière solaire en glucose dans les chloroplastes.',
          cites: [ptrId],
        },
      ],
    },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  const gamedVerify = verifyAcademicAnswer(gamedProj, [POINTER_SPAN], { courseFirst: true });
  assert.equal(gamedVerify.passed, false);
  assert.equal(gamedVerify.failureCode, 'ungrounded_source_claim');

  // 4. Truncation salvage rejects trailing duplicate keys after `]`, and verifyAcademicAnswer preserves status: 'partial'
  assert.equal(
    salvageTruncatedV2Sections(
      '{"status":"answer","reason":null,"sections":[{"kind":"practice","body":"Exo 1","cites":[]}],"status":"no_evidence"',
      { finishReason: 'length', turnIntentCue: 'practice_exercises' },
    ).ok,
    false,
  );
  const salvagedProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        { kind: 'course', body: 'Un pointeur stocke une adresse mémoire.', cites: [ptrId] },
        { kind: 'practice', body: 'Exercice 1 : Soit int a = 4; int *p = &a;', cites: [] },
      ],
    },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded', truncated: true },
  );
  const salvagedVerify = verifyAcademicAnswer(salvagedProj, [POINTER_SPAN], { courseFirst: true });
  assert.equal(salvagedVerify.passed, true);
  assert.equal(salvagedVerify.status, 'partial');

  // 5. RichTutorMarkdown preserves multi-line display math $$...$$ containing `- ` without splitting into <ul>
  const mathBlocks = tokenizeRichMarkdownBlocks('$$\na + b\n- c = 0\n$$');
  assert.equal(mathBlocks.length, 1);
  assert.equal(mathBlocks[0].type, 'paragraph');
  assert.equal(mathBlocks[0].tokens[0].type, 'display_math');

  // 6. Broadened F02 blocks common FR/EN course-attribution phrasings inside general sections
  for (const sneaky of [
    'À la page 1, un pointeur contient directement la valeur.',
    "Page 1 : la loi d'Ohm s'applique aux dipôles non linéaires.",
    'Dans ce cours, les pointeurs ne stockent pas d’adresses.',
    'According to page 1, pointers store values directly.',
    'In this PDF, Ohm law is U = R / I.',
  ]) {
    const f02Proj = normalizeAndValidateV2Draft(
      { status: 'answer', reason: null, sections: [{ kind: 'general', body: sneaky, cites: [] }] },
      { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
    );
    const f02Verify = verifyAcademicAnswer(f02Proj, [POINTER_SPAN], { courseFirst: false });
    assert.equal(f02Verify.passed, false, `Expected F02 reject for "${sneaky}"`);
    assert.equal(f02Verify.failureCode, 'unverified_course_claim_in_general');
  }

  // 7. v2 abstention with reason: null/undefined/whitespace and empty sections succeeds with mode-aware default reason;
  //    unsafe/oversized/non-string reason fails closed with invalid_abstain_reason;
  //    abstention emitting blocks (even with reason: null) fails closed with abstain_must_not_emit_blocks
  const nullReasonAbstain = normalizeAndValidateV2Draft(
    { status: 'no_evidence', reason: null, sections: [] },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  assert.equal(nullReasonAbstain.status, 'no_evidence');
  assert.equal(nullReasonAbstain.blocks.length, 0);
  assert.match(nullReasonAbstain.reason ?? '', /course excerpts/i);

  const generalNullReasonAbstain = normalizeAndValidateV2Draft(
    { status: 'insufficient_evidence', reason: '   ', sections: [] },
    { microSpanIndex: null, groundingMode: 'general_no_evidence' },
  );
  assert.equal(generalNullReasonAbstain.status, 'insufficient_evidence');
  assert.equal(generalNullReasonAbstain.blocks.length, 0);
  assert.doesNotMatch(generalNullReasonAbstain.reason ?? '', /attached course excerpts/i);

  const unsafeReasonAbstain = normalizeAndValidateV2Draft(
    { status: 'no_evidence', reason: 'See [click](https://evil.test)', sections: [] },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  assert.equal(unsafeReasonAbstain.status, 'validation_failed');
  assert.equal(unsafeReasonAbstain.reason, 'invalid_abstain_reason');

  const nonStringReasonAbstain = normalizeAndValidateV2Draft(
    { status: 'no_evidence', reason: 42, sections: [] },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  assert.equal(nonStringReasonAbstain.status, 'validation_failed');
  assert.equal(nonStringReasonAbstain.reason, 'invalid_abstain_reason');

  const blockSmuggleAbstain = normalizeAndValidateV2Draft(
    { status: 'no_evidence', reason: null, sections: [{ kind: 'general', body: 'Smuggled', cites: [] }] },
    { microSpanIndex: ptrIdx, groundingMode: 'course_grounded' },
  );
  assert.equal(blockSmuggleAbstain.status, 'validation_failed');
  assert.equal(blockSmuggleAbstain.reason, 'abstain_must_not_emit_blocks');
});
