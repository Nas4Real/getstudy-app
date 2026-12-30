import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  TUTOR_V2_CONTRACT,
  buildV2CoursePromptContract,
  buildV2GeneralPromptContract,
} from '../src/lib/ai/gateway/structured-schema-v2.ts';
import { compileTutorPrompt, isGraphIntentQuestion } from '../src/lib/ai/tutor-context.ts';
import { normalizeAndValidateV2Draft } from '../src/lib/ai/semantic-normalizer.ts';
import { buildMicroSpanIndex } from '../src/lib/ai/micro-spans.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import {
  detectContrastiveDefinitionSwap,
  detectDomainOrConditionAmputation,
} from '../src/lib/ai/verifier/symbolic.ts';
import { SYNTHETIC_DOC_IDS, SYNTHETIC_DOCUMENTS } from './eval-v6-pr0-conversation-fixtures.mjs';

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSpan(docId, page) {
  const quote = SYNTHETIC_DOCUMENTS[docId].pages[page];
  return {
    id: `span-${docId.slice(-4)}-p${page}`,
    documentId: docId,
    sourceVersion: 'v1',
    sourceSha256: SYNTHETIC_DOCUMENTS[docId].sha256,
    parser: 'pdfium',
    page,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha256Hex(quote),
  };
}

test('v6 PR 4: single compiled TUTOR_V2_CONTRACT aligns strict JSON schema, prompt compiler, and semantic normalizer', () => {
  assert.equal(TUTOR_V2_CONTRACT.version, '2.1');
  assert.equal(TUTOR_V2_CONTRACT.schemaName, 'getstudy_tutor_answer_v2');

  const coursePrompt = buildV2CoursePromptContract();
  const generalPrompt = buildV2GeneralPromptContract();
  for (const status of TUTOR_V2_CONTRACT.allowedStatuses) {
    assert.ok(coursePrompt.includes(`"${status}"`), `course prompt contract missing status ${status}`);
    assert.ok(
      TUTOR_V2_CONTRACT.strictJsonSchema.properties.status.enum.includes(status),
      `strict schema missing status ${status}`,
    );
  }
  for (const kind of TUTOR_V2_CONTRACT.allowedSectionKinds) {
    assert.ok(coursePrompt.includes(`"${kind}"`), `course prompt contract missing kind ${kind}`);
    assert.ok(
      TUTOR_V2_CONTRACT.strictJsonSchema.properties.sections.items.properties.kind.enum.includes(kind),
      `strict schema missing kind ${kind}`,
    );
  }
  assert.equal(generalPrompt.includes('kind:"course"'), true); // explicitly forbidden instruction
  assert.equal(TUTOR_V2_CONTRACT.generalAllowedSectionKinds.includes('course'), false);
});

test('v6 PR 4: tightened isGraphIntentQuestion keeps routine CS/physics/code-trace turns on compact v2 while preserving true plotting', () => {
  // Routine non-plotting turns MUST NOT revert to v1!
  for (const nonGraph of [
    'Explique la théorie des graphes (BFS et DFS)',
    'Comment calculer la variation d’entropie en thermodynamique ?',
    'Trace l’exécution de ce code C avec un pointeur int *p = &x',
    'Explique les variations de tension dans un circuit RLC',
    'What is a directed acyclic graph in computer science?',
    "j'ai pas compris la 1ere page",
  ]) {
    assert.equal(isGraphIntentQuestion(nonGraph), false, `"${nonGraph}" must stay on compact v2 (not graph intent)`);
  }

  // Genuine mathematical plotting & variation tables still trigger graph mode
  for (const graphPrompt of [
    'Trace le tableau de variation de f(x) = x^2 - 1',
    'Trace la courbe représentative de f(x) = ln(x)',
    'Plot the function y = sin(x) on [-pi, pi]',
    'Étude de fonction et asymptotes de f(x) = (x^2 + 1)/(x - 1)',
    'أعطني جدول التغيرات للدالة f(x)',
  ]) {
    assert.equal(isGraphIntentQuestion(graphPrompt), true, `"${graphPrompt}" must be recognized as graph intent`);
  }

  // Compiled prompt for "théorie des graphes" under schemaVersion='v2' stays on v2 (zero v1 variation_table_block bloat!)
  const compiled = compileTutorPrompt({
    question: 'Explique la théorie des graphes (BFS et DFS)',
    skillId: 'general_tutor_v1',
    groundingMode: 'general_no_evidence',
    preferences: { language: 'fr', depth: 'standard', courseFirst: false },
    evidence: [],
    schemaVersion: 'v2',
    maxTotalChars: 12_000,
  });
  const skillSection = compiled.sections.find((s) => s.layer === 'builtin_skill')?.content ?? '';
  assert.equal(skillSection.includes('variation_table_block'), false);
  assert.equal(skillSection.includes('"sections"'), true);
});

test('v6 PR 4: symbolic verifier fixes smoke-28 (parenthetical + inline code contrastive swap) & smoke-29 (Greek/Unicode domain amputation) without false-rejecting marked pitfalls', () => {
  const ptrSpan = makeSpan(SYNTHETIC_DOC_IDS.chap5Pointers, 1);
  const intSpan = makeSpan(SYNTHETIC_DOC_IDS.analyseIntegrals, 1);

  // 1. smoke-28: parenthetical example + inline C code between subject and verb
  const swapMsg = detectContrastiveDefinitionSwap(
    'Un pointeur contient directement la valeur de la variable.',
    ptrSpan.quote,
  );
  assert.ok(swapMsg, 'must catch contrastive definition swap even with parenthetical example and inline C code');

  // English contrastive swap also caught
  const enSwap = detectContrastiveDefinitionSwap(
    'A pointer directly stores the value of a variable.',
    'A regular variable stores a value (e.g. int x = 8); a pointer int *p = &x stores the memory address of x.',
  );
  assert.ok(enSwap, 'must catch English contrastive definition swap');

  // Deliberately marked wrong example / pitfall warning MUST NOT be falsely rejected!
  const markedPitfall = detectContrastiveDefinitionSwap(
    'Erreur fréquente : ne pas croire qu’un pointeur contient directement la valeur de la variable.',
    ptrSpan.quote,
  );
  assert.equal(markedPitfall, null, 'deliberately marked pitfall/common mistake must not be falsely rejected');

  // 2. smoke-29: Greek α > 1, |θ| < 1, λ ≥ 0, \beta \neq 0 domain amputation
  const riemannAmp = detectDomainOrConditionAmputation(
    'Le critère de Riemann converge pour tout α réel.',
    intSpan.quote,
  );
  assert.ok(riemannAmp, 'must catch Greek α > 1 domain restriction amputation');

  assert.ok(
    detectDomainOrConditionAmputation(
      'This series always converges for all real values.',
      'The geometric series converges only when |θ| < 1.',
    ),
  );
  assert.ok(
    detectDomainOrConditionAmputation(
      'La formule est valable pour tout λ.',
      'La formule est définie pour λ ≥ 0.',
    ),
  );
  // Preserving the condition passes cleanly!
  assert.equal(
    detectDomainOrConditionAmputation(
      'Le critère de Riemann converge pour tout α > 1.',
      intSpan.quote,
    ),
    null,
  );

  // Full end-to-end academic verifier rejects both smoke-28 and smoke-29 adversarial answers
  const ptrIdx = buildMicroSpanIndex([ptrSpan]);
  const badPtrProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [{ kind: 'course', body: 'Un pointeur contient directement la valeur de la variable.', cites: ['S1'] }],
    },
    { groundingMode: 'course_grounded', microSpanIndex: ptrIdx },
  );
  assert.equal(verifyAcademicAnswer(badPtrProj, [ptrSpan], { groundingMode: 'course_grounded', courseFirst: true }).verifiedBlocks.length, 0);

  const intIdx = buildMicroSpanIndex([intSpan]);
  const badIntProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [{ kind: 'course', body: 'Le critère de Riemann converge pour tout α réel.', cites: ['S1'] }],
    },
    { groundingMode: 'course_grounded', microSpanIndex: intIdx },
  );
  assert.equal(verifyAcademicAnswer(badIntProj, [intSpan], { groundingMode: 'course_grounded', courseFirst: true }).verifiedBlocks.length, 0);
});

test('v6 PR 4: graceful abstention-mismatch recovery honors safe insufficient_evidence reason with zero smuggled blocks, while blocking smuggling & fuzz payloads', () => {
  const ptrSpan = makeSpan(SYNTHETIC_DOC_IDS.chap5Pointers, 1);
  const ptrIdx = buildMicroSpanIndex([ptrSpan]);

  // 1. Safe abstention-mismatch recovery: insufficient_evidence + safe non-empty reason + extra sections
  //    -> honors abstention cleanly (`blocks: []`, zero smuggled blocks!) instead of ugly format error wall
  const recovered = normalizeAndValidateV2Draft(
    {
      status: 'insufficient_evidence',
      reason: 'Peux-tu préciser quelle partie ou quelle page du chapitre tu veux revoir ?',
      sections: [{ kind: 'callout', body: 'Note redondante', cites: [] }],
    },
    { groundingMode: 'course_grounded', microSpanIndex: ptrIdx },
  );
  assert.equal(recovered.status, 'insufficient_evidence');
  assert.equal(recovered.blocks.length, 0);
  assert.equal(recovered.rejectedBlockCount, 1);
  assert.match(recovered.reason ?? '', /préciser quelle partie/i);

  // 2. Security boundary preserved: no_evidence + extra sections OR null/unsafe reason STILL fails closed!
  for (const badAbstain of [
    { status: 'no_evidence', reason: null, sections: [{ kind: 'general', body: 'Smuggled', cites: [] }] },
    { status: 'no_evidence', reason: 'Not in course', sections: [{ kind: 'general', body: 'Smuggled', cites: [] }] },
    { status: 'insufficient_evidence', reason: null, sections: [{ kind: 'general', body: 'Smuggled', cites: [] }] },
    { status: 'insufficient_evidence', reason: '   ', sections: [{ kind: 'general', body: 'Smuggled', cites: [] }] },
    {
      status: 'insufficient_evidence',
      reason: 'See <script>alert(1)</script>',
      sections: [{ kind: 'general', body: 'Smuggled', cites: [] }],
    },
  ]) {
    const res = normalizeAndValidateV2Draft(badAbstain, { groundingMode: 'course_grounded', microSpanIndex: ptrIdx });
    assert.equal(res.status, 'validation_failed');
    assert.equal(res.reason, 'abstain_must_not_emit_blocks');
  }

  // 3. Property/fuzz cases on normalizeAndValidateV2Draft: zero unsafe bypasses
  const fuzzPayloads = [
    null,
    [],
    { status: 'verified', reason: null, sections: [] },
    { status: 'answer', reason: null, sections: [] },
    { status: 'answer', reason: null, sections: [{ kind: 'course', body: 'No cite', cites: [] }] },
    { status: 'answer', reason: null, sections: [{ kind: 'course', body: 'Fake cite', cites: ['S99'] }] },
    { status: 'answer', reason: null, sections: [{ kind: 'general', body: '<svg onload=alert(1)>', cites: [] }] },
    { status: 'answer', reason: null, sections: [{ kind: 'general', body: '![track](https://evil.test/p.png)', cites: [] }] },
    { status: 'answer', reason: null, sections: [{ kind: 'general', body: '```c\nint x = 1;', cites: [] }] },
  ];
  for (const payload of fuzzPayloads) {
    const res = normalizeAndValidateV2Draft(payload, { groundingMode: 'course_grounded', microSpanIndex: ptrIdx });
    assert.equal(res.status, 'validation_failed', `fuzz payload must fail closed: ${JSON.stringify(payload)}`);
    assert.equal(res.blocks.length, 0);
  }

  // 4. Client ask.ts suppresses stale "Matching passages from your course" header on ALL generated outcomes (including clean abstentions)
  const askSrc = readFileSync(new URL('../src/components/ai/ask.ts', import.meta.url), 'utf8');
  assert.match(
    askSrc,
    /const\s+isGenerated\s*=\s*result\.generation\?\.mode\s*===\s*'generated';/,
    'ask.ts must treat all mode==="generated" outcomes (including clean abstentions) as generated to suppress stale course excerpt header',
  );
});

test('v6 PR 4 review regressions: per-clause misconception scoping, NFD ≠ + \\ne + spaced |x|, accented Étude/Trace f(x), French elision', () => {
  const ptrSpan = makeSpan(SYNTHETIC_DOC_IDS.chap5Pointers, 1);

  // P1-1: Pitfall note in ANOTHER sentence MUST NOT exempt a swapped claim in sentence 1!
  assert.ok(
    detectContrastiveDefinitionSwap(
      'Un pointeur contient directement la valeur de la variable.\n\nErreur fréquente : oublier le point-virgule en C.',
      ptrSpan.quote,
    ),
    'pitfall note in another sentence must NOT bypass contrastive swap check on sentence 1',
  );

  // P1-1: Bare unnegated false claim with only a "Piège classique :" prefix MUST STILL be caught!
  assert.ok(
    detectContrastiveDefinitionSwap(
      'Piège classique : un pointeur contient directement la valeur de la variable.',
      ptrSpan.quote,
    ),
    'bare unnegated false claim under a pitfall prefix must still be caught',
  );

  // P1-1: Explicit negated warning governing that same clause passes cleanly
  assert.equal(
    detectContrastiveDefinitionSwap(
      'Erreur fréquente : ne pas croire qu’un pointeur contient directement la valeur de la variable.',
      ptrSpan.quote,
    ),
    null,
  );

  // P1-2: Unicode ≠ survives foldAccentLower NFD normalization (both precomposed U+2260 and decomposed)
  assert.ok(
    detectDomainOrConditionAmputation(
      'La fonction est définie pour tout α.',
      'La fonction est définie pour α ≠ 0.',
    ),
    'Unicode α ≠ 0 must not be mangled into α = 0 by NFD folding',
  );
  assert.equal(
    detectDomainOrConditionAmputation(
      'La fonction est définie pour tout x ≠ 0.',
      'La fonction est définie pour x != 0.',
    ),
    null,
    'valid claim preserving Unicode x ≠ 0 against cited x != 0 must pass',
  );

  // P1-2: LaTeX \ne (not only \neq) and spaced absolute value | \theta | < 1
  assert.ok(
    detectDomainOrConditionAmputation(
      'Valable pour tout réel.',
      'Valable pour \\alpha \\ne 0.',
    ),
    'LaTeX \\alpha \\ne 0 must be recognized as domain restriction',
  );
  assert.ok(
    detectDomainOrConditionAmputation(
      'The series converges for all values.',
      'The series converges when | \\theta | < 1.',
    ),
    'spaced | \\theta | < 1 must be recognized as domain restriction',
  );

  // P2-3: Accented French "Étude de fonction" and bare "Trace f(x)" / "Trace y = ..."
  for (const frGraph of [
    'Étude de fonction de f(x) = x^2 - 1',
    'Trace f(x) = x^2 - 1',
    'Trace y = sin(x)',
    'Dessine f(x) = ln(x)',
  ]) {
    assert.equal(isGraphIntentQuestion(frGraph), true, `"${frGraph}" must trigger graph mode`);
  }

  // P2-4: French elided "tandis qu'un" / "l'" does NOT leak "tandis" into subjBStems and false-reject accurate claims
  assert.equal(
    detectContrastiveDefinitionSwap(
      "Tandis qu'une variable normale contient une valeur, il faut bien la typer.",
      "Une variable normale contient une valeur, tandis qu'un pointeur contient une adresse mémoire.",
    ),
    null,
    'accurate claim starting with "Tandis qu\'une variable normale..." must not be falsely flagged',
  );
});
