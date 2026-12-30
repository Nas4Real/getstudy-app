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
import { normalizeAndValidateV2Draft, stripInlineMicroSpanTags } from '../src/lib/ai/semantic-normalizer.ts';
import { classifyProactiveSituation } from '../src/lib/ai/proactive-study-coach.ts';
import { resolveStructuredConversationContext } from '../src/lib/ai/conversation-context-resolver.ts';
import { routeStudentChatIntent } from '../src/lib/ai/chat-intent-router.ts';
import { matchConversationalGreeting } from '../src/lib/ai/live-tutor.ts';
import { buildDraftActionProposalFromPrompt } from '../src/lib/ai/account-proposals.ts';
import { resolveTurnPlan, focusDomainForTurnPlan } from '../src/lib/ai/turn-orchestrator.ts';
import {
  EXECUTION_ENVELOPE_DEFAULTS,
  createExecutionEnvelope,
  remainingProviderBudgetMs,
  resolveBoundedOutputTokens,
} from '../src/lib/ai/execution-envelope.ts';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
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

test('v6 live transcript bug regressions: strip raw [S1] tags, pause_and_resume fatigue match, vague "pas compris ce ours"/"oui", and smalltalk "How are you"', () => {
  // 1. Strip raw inline [S5][S6] tags from prose while preserving code spans & C array syntax S[1]
  assert.equal(
    stripInlineMicroSpanTags('Une chaîne se termine par `\\0`. [S5][S6] Attention à `S[1]` et `[S2]` dans le code. [S2][S3]'),
    'Une chaîne se termine par `\\0`. Attention à `S[1]` et `[S2]` dans le code.',
  );
  const ptrSpan = makeSpan(SYNTHETIC_DOC_IDS.chap5Pointers, 1);
  const ptrIdx = buildMicroSpanIndex([ptrSpan]);
  const proj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [{ kind: 'course', body: 'Un pointeur contient une adresse mémoire. [S1]', cites: ['S1'] }],
    },
    { groundingMode: 'course_grounded', microSpanIndex: ptrIdx },
  );
  assert.equal(proj.status, 'completed');
  assert.equal(proj.blocks[0]?.type, 'text_block');
  assert.equal(proj.blocks[0]?.text, 'Un pointeur contient une adresse mémoire.');
  assert.equal(proj.blocks[0]?.citations.length, 1);

  // 2. Fatigue / stop-for-today message routes to Proactive Study Coach pause_and_resume (NEVER random C pointers PDF!)
  const fatigue = classifyProactiveSituation('je suis fatigué maintenant, je vais completer demain');
  assert.equal(fatigue.matched, true);
  assert.equal(fatigue.situation, 'pause_and_resume');
  assert.equal(fatigue.language, 'fr');

  // 3. "pas compris ce ours" (typo for "ce cours") on explicit attach orients from Page 1; "oui" stays continuation
  const chap6Id = SYNTHETIC_DOC_IDS.chap6Strings;
  const vagueAttach = resolveStructuredConversationContext({
    question: 'pas compris ce ours',
    explicitDocumentId: chap6Id,
    explicitDocumentTitle: SYNTHETIC_DOCUMENTS[chap6Id].title,
    explicitAction: 'attach',
    workingSet: null,
  });
  assert.equal(vagueAttach.effectiveDocumentId, chap6Id);
  assert.deepEqual(vagueAttach.effectivePages, [1]);
  assert.equal(vagueAttach.isDocumentOrientationOverview, true);

  const ouiFollowup = resolveStructuredConversationContext({
    question: 'oui',
    explicitDocumentId: chap6Id,
    explicitDocumentTitle: SYNTHETIC_DOCUMENTS[chap6Id].title,
    explicitAction: 'inherit',
    workingSet: {
      exists: true,
      conversationId: '00000000-0000-4000-8000-000000007777',
      workingSetVersion: 1,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: chap6Id, title: SYNTHETIC_DOCUMENTS[chap6Id].title, version: 'v1', sha256: '', pages: [1] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
    },
  });
  assert.equal(ouiFollowup.pattern, 'continuation');
  assert.equal(ouiFollowup.effectiveDocumentId, chap6Id);
  assert.deepEqual(ouiFollowup.effectivePages, [1]);

  // 4. Casual smalltalk "How are you" / "ça va ?" / "ca va ?" / "labes ?" / "kifek ?" answers locally in matching language
  assert.equal(routeStudentChatIntent('How are you').intent, 'greeting');
  assert.equal(routeStudentChatIntent('ça va ?').intent, 'greeting');
  assert.equal(routeStudentChatIntent('ca va ?').intent, 'greeting');
  assert.equal(routeStudentChatIntent('ca va ?').language, 'fr');
  assert.equal(routeStudentChatIntent('labes ?').intent, 'greeting');
  assert.equal(routeStudentChatIntent('labes ?').language, 'ar');
  assert.equal(routeStudentChatIntent('kifek ?').language, 'ar');
  assert.match(matchConversationalGreeting('How are you', 'en') ?? '', /doing great/i);
  assert.match(matchConversationalGreeting('ça va ?', 'fr') ?? '', /très bien/i);
  assert.match(matchConversationalGreeting('ca va ?', 'auto') ?? '', /très bien/i);
  assert.match(matchConversationalGreeting('labes ?', 'auto') ?? '', /بخير/u);

  // 5. P0 security regressions: splitting forbidden HTML/URI/KaTeX/fence with [S1] MUST NOT bypass validation!
  for (const smuggled of [
    '<scr[S1]ipt>alert(1)</scr[S1]ipt>',
    '<im[S1]g src=x on[S1]error=alert(1)>',
    '![x](ht[S1]tps://evil.com/a)',
    '[x](java[S1]script:alert(1))',
    '$\\hr[S1]ef{ht[S1]tps://evil.com}{x}$',
    '``[S1]`',
  ]) {
    const res = normalizeAndValidateV2Draft(
      {
        status: 'answer',
        reason: null,
        sections: [{ kind: 'course', body: smuggled, cites: ['S1'] }],
      },
      { groundingMode: 'course_grounded', microSpanIndex: ptrIdx },
    );
    if (res.status !== 'validation_failed') {
      const rendered = res.blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
      assert.equal(/<script|<img|https:\/\/evil|javascript:|\\href/i.test(rendered), false, `smuggled payload must never survive: ${smuggled} -> ${rendered}`);
    }
  }

  // 6. P1 STEM & French punctuation preservation: (S1), $P(S1, S2)$, tab[S1], and French " : " / " ! " are NEVER mangled!
  assert.equal(
    stripInlineMicroSpanTags('Soit le système (S1) de masse m1 et la sphère (S2). [S1]'),
    'Soit le système (S1) de masse m1 et la sphère (S2).',
  );
  assert.equal(
    stripInlineMicroSpanTags('On calcule $P(S1, S2) = P(S1) \\times P(S2)$ et `tab[S1] = 0` ou tab[S1] = 0. [S2]'),
    'On calcule $P(S1, S2) = P(S1) \\times P(S2)$ et `tab[S1] = 0` ou tab[S1] = 0.',
  );
  assert.equal(
    stripInlineMicroSpanTags('Soit un pointeur : voici comment ça marche ! [S3]'),
    'Soit un pointeur : voici comment ça marche !',
  );
  // P2 spacing regression: no stray space before period or double space mid-sentence
  assert.equal(
    stripInlineMicroSpanTags('Un pointeur contient une adresse mémoire [S1].'),
    'Un pointeur contient une adresse mémoire.',
  );
  assert.equal(
    stripInlineMicroSpanTags('Un pointeur [S1] contient une adresse.'),
    'Un pointeur contient une adresse.',
  );
  assert.equal(
    stripInlineMicroSpanTags('Ligne 1 [S1]\nLigne 2 [S2]'),
    'Ligne 1\nLigne 2',
  );

  // P1 >=4-char affirmations & "go ahead" stay continuation on active course focus (NEVER drop active PDF via topic_shift!)
  for (const longAffirm of ["d'accord", 'ouais', 'okay', 'yeah', 'sure', 'iyeh', 'حسنا', 'go ahead']) {
    const afterCourse = resolveStructuredConversationContext({
      question: longAffirm,
      explicitDocumentId: chap6Id,
      explicitDocumentTitle: SYNTHETIC_DOCUMENTS[chap6Id].title,
      explicitAction: 'inherit',
      workingSet: {
        exists: true,
        conversationId: '00000000-0000-4000-8000-000000007779',
        workingSetVersion: 2,
        scopeKind: 'document',
        activeChapterId: null,
        documents: [{ documentId: chap6Id, title: SYNTHETIC_DOCUMENTS[chap6Id].title, version: 'v1', sha256: '', pages: [1] }],
        privacyEpoch: 0,
        invalidated: false,
        lastFocusDomain: 'course',
      },
    });
    assert.equal(afterCourse.pattern, 'continuation', `"${longAffirm}" on course focus must stay continuation`);
    assert.equal(afterCourse.effectiveDocumentId, chap6Id);
    assert.deepEqual(afterCourse.effectivePages, [1]);
  }

  // 7. P1: Bare affirmation ("oui", "ok", "yes", "نعم") after local calendar/tasks/profile focus clarifies instead of hijacking back to stale PDF!
  for (const affirm of ['oui', 'ok', 'yes', 'نعم']) {
    const afterCal = resolveStructuredConversationContext({
      question: affirm,
      explicitDocumentId: chap6Id,
      explicitDocumentTitle: SYNTHETIC_DOCUMENTS[chap6Id].title,
      explicitAction: 'inherit',
      workingSet: {
        exists: true,
        conversationId: '00000000-0000-4000-8000-000000007778',
        workingSetVersion: 2,
        scopeKind: 'document',
        activeChapterId: null,
        documents: [{ documentId: chap6Id, title: SYNTHETIC_DOCUMENTS[chap6Id].title, version: 'v1', sha256: '', pages: [4] }],
        privacyEpoch: 0,
        invalidated: false,
        lastFocusDomain: 'calendar',
      },
    });
    assert.equal(afterCal.pattern, 'ambiguous_followup_clarify', `"${affirm}" after calendar focus must clarify, not hijack stale PDF`);
    assert.equal(afterCal.effectiveDocumentId, undefined);
  }

  // 8. P2: Genuine study/help/tonight prompts MUST NOT false-match pause_and_resume
  for (const studyPrompt of [
    'Aide-moi à finir ce soir ce chapitre',
    'Je dois finir ce soir mon rapport de TP',
    "Help me finish tomorrow's lab",
    'Je suis fatigué de ce cours, aide-moi à comprendre les pointeurs',
    'I am tired, give me a quick summary of page 2',
  ]) {
    const cls = classifyProactiveSituation(studyPrompt);
    assert.equal(cls.matched, false, `study prompt must NOT trigger proactive coach: "${studyPrompt}"`);
  }
});

test('v6 live production transcript #2 regressions: adaptive output ceiling, task-mentioning-flashcards, library documents read, dangling untill, compound greetings', async () => {
  // Bug 1: Adaptive routine profile gets full 26s hard ceiling (so gpt-6-luna is NOT choked to 884 tokens!)
  // while keeping routine $0.003 financial reserve cap intact, and v2 prompt guides multi-part sectioning.
  assert.match(buildV2CoursePromptContract(), /multi-part|2-5 concise sections/i);
  const adaptiveEnv = createExecutionEnvelope({
    requestStartedAtMs: 0,
    hardCeilingMs: EXECUTION_ENVELOPE_DEFAULTS.adaptivePremiumHardCeilingMs,
    settleAndFence2ReserveMs: EXECUTION_ENVELOPE_DEFAULTS.settleAndFence2ReserveMs,
  });
  const remProviderMs = remainingProviderBudgetMs(adaptiveEnv, 800);
  const lunaBounded = resolveBoundedOutputTokens({
    requestedMaxOutputTokens: 2000,
    endpointMaxOutputTokens: 2000,
    measuredTokensPerSec: 112,
    remainingProviderMs: remProviderMs,
  });
  assert.ok(
    lunaBounded >= 1800,
    `gpt-6-luna under adaptive 26s envelope must allow >=1800 output tokens (got ${lunaBounded})`,
  );

  // Verify model-router allows >15s elapsed window on adaptive routine profile while preserving $0.003 reserve cap
  const chap6Span = makeSpan(SYNTHETIC_DOC_IDS.chap6Strings, 1);
  const nowDate = new Date('2026-12-30T16:00:00.000Z');
  const adaptiveLunaEndpoint = {
    endpointId: 'openrouter-gpt-6-luna-openai',
    modelRevision: 'openai/gpt-6-luna',
    provider: 'OpenAI',
    exactEndpointSlug: 'openai',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 500,
    maxRpm: 120,
    maxTpm: 200_000,
    maxConcurrency: 8,
    approvalStatus: 'approved',
    expiresAt: '2027-01-28T00:00:00.000Z',
    capabilityProfile: {
      schemaVersion: 'endpoint-capability-v1',
      maxOutputTokens: 2000,
      maxInputContextTokens: 1_050_000,
      providerTimeoutMs: 18_000,
      measuredTokensPerSec: 112,
      strictJsonSchemaSupported: true,
      temperatureSupported: false,
      reasoningMode: 'optional',
      reasoningEffortSupported: true,
      minReasoningBudgetTokens: 256,
    },
  };
  const adaptiveEscalationEndpoint = {
    ...adaptiveLunaEndpoint,
    endpointId: 'openrouter-gpt-6-1-terra-openai',
    modelRevision: 'openai/gpt-6.1-terra',
    capabilityClass: 'deep_tutor',
    inputNanoUsdPerToken: 2000,
    outputNanoUsdPerToken: 10_000,
  };
  let capturedMaxTokens = null;
  const mockLedger = {
    async reserve(req) {
      capturedMaxTokens = req.estOutputTokens;
      return { attemptId: 'att-adaptive-luna-1', reservedMicroUsd: 1200n, existing: false };
    },
    async claim() {
      return { attemptId: 'att-adaptive-luna-1', dispatchState: 'sending' };
    },
    async settle() {
      return { attemptId: 'att-adaptive-luna-1', dispatchState: 'settled', settledMicroUsd: 400n };
    },
    async markUncertain() {
      return { attemptId: 'att-adaptive-luna-1', dispatchState: 'uncertain' };
    },
    async failUnbilled() {
      return { attemptId: 'att-adaptive-luna-1', dispatchState: 'failed_unbilled' };
    },
  };
  const routingState = {
    environment: 'local',
    generation: 6,
    activeRevisionId: '33333333-3333-4333-8333-333333333336',
    configSha256: 'c'.repeat(64),
    configJson: {
      schemaVersion: 'ai-studio-config-v1',
      routing: {
        routineTutorEndpointId: adaptiveLunaEndpoint.endpointId,
        routineTutorBackupEndpointId: null,
        escalationTutorEndpointId: adaptiveEscalationEndpoint.endpointId,
        escalationTutorBackupEndpointId: null,
      },
      retrieval: {
        embeddingSpaceId: 'e5-small-v1',
        denseFallbackEnabled: true,
        rrfK: 60,
        maxEvidenceSpans: 8,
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
      v83Policy: { activeProfile: 'adaptive' },
    },
    activeProfile: 'adaptive',
    reviewCurrent: true,
    configValid: true,
    releasePosture: 'CANARY',
    canaryEligible: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    budget: {
      periodKey: '2026-12',
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 5_000_000n,
    },
    primaryEndpoint: adaptiveLunaEndpoint,
    backupEndpoint: null,
    escalationEndpoint: adaptiveEscalationEndpoint,
    escalationBackupEndpoint: null,
  };
  const routerTestStart = performance.now();
  const mockEnvelope = createExecutionEnvelope({
    requestStartedAtMs: routerTestStart - 800,
    hardCeilingMs: EXECUTION_ENVELOPE_DEFAULTS.adaptivePremiumHardCeilingMs,
    settleAndFence2ReserveMs: EXECUTION_ENVELOPE_DEFAULTS.settleAndFence2ReserveMs,
  });
  const routedRes = await executeRoutedTutorTurn({
    question: 'expliquer ce cours en des parties',
    route: 'standard',
    groundingMode: 'course_grounded',
    routingState,
    openRouterOrigin: 'http://127.0.0.1:1',
    openRouterApiKey: 'sk-or-test-key-1234567890',
    allowLoopbackMock: true,
    ledger: mockLedger,
    actor: {
      userId: '00000000-0000-4000-8000-000000000001',
      runId: '00000000-0000-4000-8000-000000000002',
      periodKey: '2026-12',
      baseIdempotencyKey: 'ask:live-transcript-2-adaptive-luna',
    },
    canonicalSpans: [chap6Span],
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    schemaVersion: 'v2',
    maxOutputTokens: 2000,
    executionEnvelope: mockEnvelope,
    requestedTier: 'affordable',
    elapsedSecondsBeforeGeneration: 0.8,
    now: () => nowDate,
  });
  assert.ok(
    typeof capturedMaxTokens === 'number' && capturedMaxTokens >= 1800,
    `adaptive routine turn must reserve >=1800 output tokens (got ${String(capturedMaxTokens)}, result=${routedRes.reason})`,
  );

  // Bug 2: Explicit task creation mentioning "flashcards" MUST route to workspace_action (create_task), NOT chapter_flashcards!
  for (const taskPrompt of [
    'create a task for the owner of this application to fix flashcards UI',
    'add a task to review my flashcards for physics tomorrow',
    'ajoute une tâche pour corriger l’interface des flashcards',
    'أنشئ مهمة لمراجعة بطاقات الفيزياء غدا',
  ]) {
    const decision = routeStudentChatIntent(taskPrompt);
    assert.equal(decision.intent, 'workspace_action', `"${taskPrompt}" must route to workspace_action, not ${decision.intent}/${decision.workflowKind}`);
  }
  const taskDraft = buildDraftActionProposalFromPrompt(
    'create a task for the owner of this application to fix flashcards UI',
    { subjects: [], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.ok(taskDraft, 'task prompt mentioning flashcards must produce a valid task proposal');
  assert.equal(taskDraft.actionKind, 'create_task');
  assert.match(taskDraft.payload.title, /fix flashcards UI/i);

  // Legitimate flashcard batch workflows still route to chapter_flashcards
  for (const fcPrompt of [
    'Crée 3 flashcards sur les séries de Fourier',
    'Create 5 flashcards on pointers in C',
    'Generate flashcards for thermodynamics',
    'Give me 4 study flashcards about optics',
    'أنشئ بطاقات حول المصفوفات',
  ]) {
    const dec = routeStudentChatIntent(fcPrompt);
    assert.equal(dec.intent, 'workspace_workflow', `"${fcPrompt}" must remain workspace_workflow`);
    assert.equal(dec.workflowKind, 'chapter_flashcards');
  }

  // Bug 3: Library / available documents queries route to workspace_read ('documents') at $0, never hijacking content queries!
  for (const libPrompt of [
    'can you see my available documents ?',
    'like from my library',
    'what PDFs do I have?',
    'list my documents',
    'quels sont mes documents ?',
    'dans ma bibliothèque',
    'ملفاتي',
  ]) {
    const dec = routeStudentChatIntent(libPrompt);
    assert.equal(dec.intent, 'workspace_read', `"${libPrompt}" must route to workspace_read`);
    assert.equal(dec.workspaceReadKind, 'documents', `"${libPrompt}" must use workspaceReadKind='documents'`);
    const plan = resolveTurnPlan({ question: libPrompt });
    assert.equal(plan.intent, 'workspace');
    assert.equal(plan.workspaceReadKind, 'documents');
    assert.equal(focusDomainForTurnPlan(plan, 'local'), 'profile');
  }
  for (const contentPrompt of [
    'explain my document on pointers',
    'what does my PDF say about page 1?',
    'résume ce document',
    'explique la page 2 de mon fichier',
  ]) {
    const dec = routeStudentChatIntent(contentPrompt);
    assert.notEqual(
      dec.workspaceReadKind,
      'documents',
      `content prompt "${contentPrompt}" must NOT be hijacked into documents listing`,
    );
  }

  // Bug 4: Dangling temporal prepositions ("untill", "until", "before", "jusqu'à") stripped cleanly from task titles
  const mathHw = buildDraftActionProposalFromPrompt(
    'i need to finish my homework of math subject untill tomorrow',
    { subjects: [{ id: 'subj-math', name: 'Math' }], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.ok(mathHw);
  assert.equal(mathHw.actionKind, 'create_task');
  assert.equal(mathHw.payload.dueDate, '2026-12-31');
  assert.equal(mathHw.payload.title, 'Finish my homework of math subject');

  const frHw = buildDraftActionProposalFromPrompt(
    "Je dois finir mon devoir d'algèbre jusqu'à demain",
    { subjects: [], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.ok(frHw);
  assert.equal(frHw.actionKind, 'create_task');
  assert.equal(/jusqu|demain/i.test(frHw.payload.title), false, `dangling preposition leaked: "${frHw.payload.title}"`);

  // Bug 5: Compound greetings ("HI, How Are you ?") & casual vocatives ("How are you bro", "Salut mon ami") answer locally at $0
  for (const [prompt, expectedLang, expectedRe] of [
    ['HI, How Are you ?', 'en', /doing great/i],
    ['How are you bro', 'en', /doing great/i],
    ['Salut, ça va mon ami ?', 'fr', /très bien/i],
    ['Salam sahbi, labes ?', 'ar', /بخير/u],
    ['Hi bro', 'en', /GetStudy AI/i],
  ]) {
    const dec = routeStudentChatIntent(prompt);
    assert.equal(dec.intent, 'greeting', `"${prompt}" must route locally to greeting`);
    assert.equal(dec.language, expectedLang);
    assert.match(matchConversationalGreeting(prompt, 'auto') ?? '', expectedRe);
  }
  // Never hijack real questions starting with "Hi, ..." or "Salut bro, ..."
  assert.equal(routeStudentChatIntent('Hi, explain pointers in C').intent, 'course_tutor');
  assert.equal(routeStudentChatIntent('Salut bro, explique la page 1').intent, 'course_tutor');

  // Review P1-1: EN/FR/AR document-content & passage-lookup prompts MUST NOT be hijacked into workspace_read('documents')
  for (const contentPrompt of [
    'Find Ohm law in my library',
    'Where is Bayes theorem in my library?',
    'Give me the definition of recursion from my library',
    'Can you check my PDF for the formula of entropy?',
    'Quel document parle de thermodynamique ?',
    'Où est la loi de Gauss dans ma bibliothèque ?',
    'أين يوجد قانون أوم في ملفاتي؟',
    'ماذا تقول ملفاتي عن الفيزياء؟',
    'ابحث عن التكامل في مكتبتي',
    'حل التمرين من ملفاتي',
    'ترجم النص من ملفاتي',
  ]) {
    const dec = routeStudentChatIntent(contentPrompt);
    assert.notEqual(
      dec.workspaceReadKind,
      'documents',
      `P1-1: content/lookup prompt "${contentPrompt}" must NOT route to workspace_read('documents')`,
    );
  }

  // Review P1-2: 10+ & French -moi flashcard batches stay chapter_flashcards, while prefixed tasks/reminders stay workspace_action
  for (const fcBatch of [
    'Create 10 flashcards on pointers in C',
    'Generate 15 flashcards about thermodynamics',
    'Crée 12 flashcards sur les intégrales',
    'Crée-moi 5 flashcards sur les séries de Fourier',
  ]) {
    const dec = routeStudentChatIntent(fcBatch);
    assert.equal(dec.intent, 'workspace_workflow', `P1-2: "${fcBatch}" must stay workspace_workflow`);
    assert.equal(dec.workflowKind, 'chapter_flashcards');
  }
  for (const prefixedTask of [
    'I need to create a task to make flashcards for physics',
    'Please create a task to generate flashcards for math',
    'Remind me to create flashcards for physics',
  ]) {
    const dec = routeStudentChatIntent(prefixedTask);
    assert.equal(dec.intent, 'workspace_action', `P1-2: "${prefixedTask}" must route to workspace_action`);
  }
  // P2-2: singular "flashcard" in task title drafts create_task (never null!)
  const singularFcTask = buildDraftActionProposalFromPrompt('create a task to fix flashcard UI', {
    subjects: [],
    todayDate: '2026-12-30',
    timeZone: 'Africa/Tunis',
  });
  assert.ok(singularFcTask);
  assert.equal(singularFcTask.actionKind, 'create_task');
  assert.equal(singularFcTask.payload.title, 'Fix flashcard UI');

  // Review P1-3: Never strip legitimate trailing words when no date was matched, and strip weekdays / day-after-tomorrow / Arabic dates cleanly
  const standBy = buildDraftActionProposalFromPrompt('Add a task: Read chapter on stand by', {
    subjects: [],
    todayDate: '2026-12-30',
    timeZone: 'Africa/Tunis',
  });
  assert.equal(standBy?.payload.title, 'Read chapter on stand by');

  const whatIsDue = buildDraftActionProposalFromPrompt('Add a task: check what is due', {
    subjects: [],
    todayDate: '2026-12-30',
    timeZone: 'Africa/Tunis',
  });
  assert.equal(whatIsDue?.payload.title, 'Check what is due');

  const byMonday = buildDraftActionProposalFromPrompt(
    'i need to finish my homework of math subject by next monday',
    { subjects: [], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.equal(byMonday?.payload.title, 'Finish my homework of math subject');

  const untilFri = buildDraftActionProposalFromPrompt(
    'i need to finish my homework of math subject until friday',
    { subjects: [], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.equal(untilFri?.payload.title, 'Finish my homework of math subject');

  const dayAfter = buildDraftActionProposalFromPrompt(
    'i need to finish my homework until the day after tomorrow',
    { subjects: [], todayDate: '2026-12-30', timeZone: 'Africa/Tunis' },
  );
  assert.equal(dayAfter?.payload.title, 'Finish my homework');

  const arBeforeTomorrow = buildDraftActionProposalFromPrompt('أضف مهمة مراجعة الفيزياء قبل غداً', {
    subjects: [],
    todayDate: '2026-12-30',
    timeZone: 'Africa/Tunis',
  });
  assert.equal(arBeforeTomorrow?.payload.title, 'مراجعة الفيزياء');

  const arAfterDays = buildDraftActionProposalFromPrompt('أضف مهمة مراجعة الفيزياء بعد 3 أيام', {
    subjects: [],
    todayDate: '2026-12-30',
    timeZone: 'Africa/Tunis',
  });
  assert.equal(arAfterDays?.payload.title, 'مراجعة الفيزياء');
});
