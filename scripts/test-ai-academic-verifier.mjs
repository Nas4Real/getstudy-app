import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  evaluateArithmeticExpression,
  normalizeLatexToAscii,
  verifyAcademicAnswer,
  verifyArithmeticEqualities,
} from '../src/lib/ai/academic-verifier.ts';
import { validateTutorDraft } from '../src/lib/ai/tutor-output.ts';
import { formatScopedVerificationLabel } from '../src/lib/ai/tutor-types.ts';
import {
  createAnswerRevision,
  evaluatePublicationGate,
} from '../src/lib/ai/publication-gate.ts';

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function makeSpan(overrides = {}) {
  const quote =
    overrides.quote ??
    "Exercice 2 (Page 3) : La loi d'Ohm relie tension, résistance et courant : U = R * I. Pour R = 5 Ohm et I = 2 A, on trouve U = 10 V.";
  const start = overrides.start ?? 0;
  return {
    id: overrides.id ?? 'span-ohm-1',
    documentId: overrides.documentId ?? '11111111-1111-4111-8111-111111111111',
    sourceVersion: overrides.sourceVersion ?? '22222222-2222-4222-8222-222222222222',
    sourceSha256: overrides.sourceSha256 ?? 'a'.repeat(64),
    parser: 'pdfium',
    page: overrides.page ?? 3,
    start,
    end: overrides.end ?? start + [...quote].length,
    quote,
    quoteSha256: overrides.quoteSha256 ?? sha(quote),
  };
}

test('evaluateArithmeticExpression and verifyArithmeticEqualities evaluate safe math and catch false arithmetic deterministically', () => {
  assert.equal(normalizeLatexToAscii('\\frac{10}{2} \\cdot 3'), '((10)/(2)) * 3');
  assert.equal(evaluateArithmeticExpression('2 + 3 * 4')?.value, 14);
  assert.equal(evaluateArithmeticExpression('2(3 + 4)')?.value, 14);
  assert.equal(evaluateArithmeticExpression('\\frac{12}{4} + 3^{2}')?.value, 12);
  assert.equal(evaluateArithmeticExpression('\\sqrt{16} + 1')?.value, 5);
  assert.equal(evaluateArithmeticExpression('-3 + 8')?.value, 5);
  assert.equal(evaluateArithmeticExpression('10 / 0'), null);
  assert.equal(evaluateArithmeticExpression('sqrt(-4)'), null);
  assert.equal(evaluateArithmeticExpression('R * I'), null);
  assert.equal(evaluateArithmeticExpression('2^100'), null); // exponent bound guard

  // Valid arithmetic chain including symbolic LHS (`U = 5 * 2 = 10`)
  const okChain = verifyArithmeticEqualities('U = 5 \\cdot 2 = 10', true);
  assert.equal(okChain.length, 1);
  assert.equal(okChain[0].valid, true);

  // False arithmetic caught deterministically
  const badArith = verifyArithmeticEqualities('U = 5 \\cdot 2 = 12', true);
  assert.equal(badArith.length, 1);
  assert.equal(badArith[0].valid, false);

  // Large integer precision guard: 10000 + 1 = 10000 must fail (exact integers allow zero relative slop)
  const badLargeInt = verifyArithmeticEqualities('10000 + 1 = 10000', true);
  assert.equal(badLargeInt.length, 1);
  assert.equal(badLargeInt[0].valid, false);

  // Inequalities / approximations are NOT misread as strict equalities
  const ineq = verifyArithmeticEqualities('x \\neq 5, y \\leq 10, z \\approx 3.14', false);
  assert.equal(ineq.length, 0);
});

test('verifyAcademicAnswer approves grounded answers and marks verified numeric steps/formulas server-side', () => {
  const span = makeSpan();
  const projection = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: "Dans l'Exercice 2 (page 3), la loi d'Ohm relie tension, résistance et courant.",
          citations: [{ spanId: span.id, quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I." }],
        },
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'U = R \\cdot I',
          verified: true,
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
        {
          type: 'steps_block',
          provenance: 'derived',
          steps: [
            'On remplace $R = 5$ et $I = 2$.',
            'On calcule $U = 5 \\cdot 2 = 10$.',
          ],
          verified: true,
          citations: [{ spanId: span.id, quote: 'Pour R = 5 Ohm et I = 2 A, on trouve U = 10 V.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );

  const report = verifyAcademicAnswer(projection, [span], {
    courseFirst: true,
    question: "Explique l'exercice 2 sur la loi d'Ohm",
  });

  assert.equal(report.passed, true);
  assert.equal(report.status, 'completed');
  assert.equal(report.failureCode, null);
  assert.equal(report.verifiedBlocks.length, 3);
  assert.equal(report.rejectedBlockCount, 0);
  assert.equal(report.verifiedStepCount, 1);
  assert.equal(report.checkedArithmeticCount, 1);
  assert.equal(report.groundedBlockCount, 3);
  assert.equal(report.blockReports[2].verdict, 'verified_arithmetic');
  assert.equal(report.blockReports[2].verifiedByServer, true);
});

test('verifyAcademicAnswer rejects arithmetic contradictions, inverted source formulas, fabricated references, and off-topic claims', () => {
  const span = makeSpan();

  // 1. False arithmetic in formula_block -> rejected
  const badArithProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'derived',
          latex: 'U = 5 \\cdot 2 = 15',
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const badArithReport = verifyAcademicAnswer(badArithProj, [span], { courseFirst: true });
  assert.equal(badArithReport.passed, false);
  assert.equal(badArithReport.failureCode, 'arithmetic_contradiction');

  // 2. Inverted operator in source formula (U = R / I contradicting cited U = R * I) -> rejected
  const invertedProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'U = \\frac{R}{I}',
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const invertedReport = verifyAcademicAnswer(invertedProj, [span], { courseFirst: true });
  assert.equal(invertedReport.passed, false);
  assert.equal(invertedReport.failureCode, 'formula_contradiction');

  // 3. Fabricated exercise/page reference ("Exercice 9" / "page 14" absent from cited span & question) -> rejected
  const fabRefProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: "Voir l'Exercice 9 page 14 pour la loi d'Ohm.",
          citations: [{ spanId: span.id, quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I." }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const fabRefReport = verifyAcademicAnswer(fabRefProj, [span], {
    courseFirst: true,
    question: "Explique la loi d'Ohm",
  });
  assert.equal(fabRefReport.passed, false);
  assert.equal(fabRefReport.failureCode, 'fabricated_identifier_reference');

  // 4. Completely off-topic claim attached to an unrelated citation -> rejected
  const offTopicProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: 'La photosynthèse chlorophylienne produit du glucose dans les feuilles.',
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const offTopicReport = verifyAcademicAnswer(offTopicProj, [span], { courseFirst: true });
  assert.equal(offTopicReport.passed, false);
  assert.equal(offTopicReport.failureCode, 'ungrounded_source_claim');

  // 5. courseFirst=true rejects purely uncited general answers when authorized course spans exist
  const generalOnlyProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'general',
          text: "En physique générale, la loi d'Ohm est fondamentale.",
          citations: [],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const cfReport = verifyAcademicAnswer(generalOnlyProj, [span], { courseFirst: true });
  assert.equal(cfReport.passed, false);
  assert.equal(cfReport.failureCode, 'course_first_ungrounded');

  // 6. Tampered citation quoteSha256 fails cryptographic integrity verification
  const okProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: "La loi d'Ohm relie tension et courant.",
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const tamperedProj = {
    ...okProj,
    blocks: [
      {
        ...okProj.blocks[0],
        citations: [{ ...okProj.blocks[0].citations[0], quoteSha256: '0'.repeat(64) }],
      },
    ],
  };
  const tamperReport = verifyAcademicAnswer(tamperedProj, [span], { courseFirst: true });
  assert.equal(tamperReport.passed, false);
  assert.equal(tamperReport.failureCode, 'citation_integrity_mismatch');
});

test('verifyAcademicAnswer passes honest abstentions cleanly and preserves valid blocks in partial projections', () => {
  const span = makeSpan();
  const abstention = verifyAcademicAnswer(
    { status: 'no_evidence', blocks: [], rejectedBlockCount: 0, reason: 'missing topic' },
    [span],
    { courseFirst: true },
  );
  assert.equal(abstention.passed, true);
  assert.equal(abstention.status, 'no_evidence');

  // One good grounded block + one bad arithmetic block -> partial pass keeping ONLY the verified block
  const mixedProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'text_block',
          provenance: 'source',
          text: "La loi d'Ohm relie tension, résistance et courant.",
          citations: [{ spanId: span.id, quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I." }],
        },
        {
          type: 'formula_block',
          provenance: 'derived',
          latex: '5 \\cdot 2 = 99',
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const mixedReport = verifyAcademicAnswer(mixedProj, [span], { courseFirst: true });
  assert.equal(mixedReport.passed, true);
  assert.equal(mixedReport.status, 'partial');
  assert.equal(mixedReport.verifiedBlocks.length, 1);
  assert.equal(mixedReport.rejectedBlockCount, 1);
  assert.equal(mixedReport.issues[0].code, 'arithmetic_contradiction');
});

test('verifyAcademicAnswer handles French decimal commas, nested fractions, compound equations, prose arithmetic, sign flips, transitive chains, and NaN offsets (v2)', () => {
  // 1. French decimal commas & LaTeX `{,}` decimals pass cleanly without splitting mid-number
  for (const expr of [
    'U = 2,5 \\cdot 4 = 10',
    '1,5 + 2,5 = 4',
    '10 / 4 = 2,5',
    '0,5 * 2 = 1',
    'U = 2{,}5 \\cdot 4 = 10',
  ]) {
    const checks = verifyArithmeticEqualities(expr, true);
    assert.equal(checks.length, 1, `expected 1 check for ${expr}`);
    assert.equal(checks[0].valid, true, `expected valid for ${expr}`);
  }
  // Nested fraction evaluates cleanly under nesting budget
  const nestedFrac = evaluateArithmeticExpression('\\frac{\\frac{1}{2}}{\\frac{3}{4}}');
  assert.ok(nestedFrac && Math.abs(nestedFrac.value - 2 / 3) < 1e-9);

  // 2. Plain-prose single-equality arithmetic errors are caught; unit equations are not falsely rejected
  const proseErr1 = verifyArithmeticEqualities('Donc 5 * 2 = 12', false);
  assert.equal(proseErr1.length, 1);
  assert.equal(proseErr1[0].valid, false);
  const proseErr2 = verifyArithmeticEqualities('On calcule 2 + 2 = 5.', false);
  assert.equal(proseErr2.length, 1);
  assert.equal(proseErr2[0].valid, false);
  const unitEq = verifyArithmeticEqualities('On convertit 5 m = 500 cm.', false);
  assert.equal(unitEq.length, 0);

  // 3. Transitive numeric chains across symbolic middle term (`5 * 2 = U = 12`) catch contradiction
  const transErr = verifyArithmeticEqualities('5 * 2 = U = 12', true);
  assert.equal(transErr.length, 1);
  assert.equal(transErr[0].valid, false);

  // 4. Compound/multi-term cited equations do NOT falsely contradict valid formulas
  const compoundSpan = makeSpan({
    quote: 'On simplifie : f = x - 1 + 2 = x + 1. Dans la maille : E + U = R + I et par ailleurs U = R * I.',
  });
  const compoundProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'f = x + 1',
          citations: [{ spanId: compoundSpan.id, quote: 'f = x - 1 + 2 = x + 1.' }],
        },
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'U = R \\cdot I',
          citations: [{ spanId: compoundSpan.id, quote: 'E + U = R + I et par ailleurs U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [compoundSpan] },
  );
  const compoundReport = verifyAcademicAnswer(compoundProj, [compoundSpan], { courseFirst: true });
  assert.equal(compoundReport.passed, true);
  assert.equal(compoundReport.verifiedBlocks.length, 2);

  // 5. Sign-flip contradiction (`U = -R * I` vs cited `U = R * I`) is rejected
  const span = makeSpan();
  const signFlipProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'U = -R \\cdot I',
          citations: [{ spanId: span.id, quote: 'U = R * I.' }],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const signFlipReport = verifyAcademicAnswer(signFlipProj, [span], { courseFirst: true });
  assert.equal(signFlipReport.passed, false);
  assert.equal(signFlipReport.failureCode, 'formula_contradiction');

  // 6. Uncited derived block with fabricated English structural refs ("Exercise 9", "Theorem 4") is rejected
  // (Construct projection directly since validateTutorDraft now also rejects uncited derived blocks upstream.)
  const enFabProj = {
    status: 'completed',
    rejectedBlockCount: 0,
    blocks: [
      {
        type: 'text_block',
        provenance: 'derived',
        text: 'See Exercise 9 and Theorem 4 for the derivation.',
        citations: [],
      },
    ],
  };
  const enFabReport = verifyAcademicAnswer(enFabProj, [span], { courseFirst: false });
  assert.equal(enFabReport.passed, false);
  assert.equal(enFabReport.failureCode, 'fabricated_identifier_reference');

  // 7. Non-integer / NaN citation offsets fail closed in verifyCitationIntegrity
  const nanProj = {
    status: 'completed',
    rejectedBlockCount: 0,
    blocks: [
      {
        type: 'text_block',
        provenance: 'source',
        text: "La loi d'Ohm relie tension et courant.",
        citations: [
          {
            spanId: span.id,
            documentId: span.documentId,
            sourceVersion: span.sourceVersion,
            page: span.page,
            start: Number.NaN,
            end: Number.NaN,
            quote: '',
            quoteSha256: sha(''),
            sourceSha256: span.sourceSha256,
            parser: span.parser,
          },
        ],
      },
    ],
  };
  const nanReport = verifyAcademicAnswer(nanProj, [span], { courseFirst: true });
  assert.equal(nanReport.passed, false);
  assert.equal(nanReport.failureCode, 'citation_integrity_mismatch');

  // 8. course_first_ungrounded resets verifiedFormulaCount & verifiedStepCount to 0
  const generalFormulaProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'general',
          latex: '2 + 2 = 4',
          citations: [],
        },
      ],
    },
    { canonicalSpans: [span] },
  );
  const cfZero = verifyAcademicAnswer(generalFormulaProj, [span], { courseFirst: true });
  assert.equal(cfZero.passed, false);
  assert.equal(cfZero.failureCode, 'course_first_ungrounded');
  assert.equal(cfZero.verifiedFormulaCount, 0);
  assert.equal(cfZero.verifiedStepCount, 0);

  // 9. Comma-separated equations, logical arrows, prose conjunctions, ambiguous thousands comma, and `-x + 1 === 1 - x` (v3)
  assert.equal(evaluateArithmeticExpression('1,234'), null);

  for (const validMulti of [
    ['2 + 3 = 5, 4 + 4 = 8', true, 2],
    ['U = 2,5 \\cdot 4 = 10, I = 4', true, 1],
    ['On obtient 2 + 3 = 5, et 1 + 1 = 2', false, 2],
    ['On a 2 + 3 = 5 et 1 + 1 = 2', false, 2],
    ['On calcule 5 * 2 = 10 et I = 2', false, 1],
    ['Si 1 + 1 = 2 alors x = 3', false, 1],
    ['5 * 2 = 10 \\implies x = 3', true, 1],
    ['5 * 2 = 10 => x = 3', false, 1],
    ['U = 5 \\cdot 2 = 10 \\quad I = 2', true, 1],
  ]) {
    const [expr, isFormula, expectedCount] = validMulti;
    const checks = verifyArithmeticEqualities(expr, isFormula);
    assert.equal(checks.length, expectedCount, `expected ${expectedCount} checks for "${expr}", got ${JSON.stringify(checks)}`);
    assert.equal(checks.every(c => c.valid), true, `expected all valid for "${expr}", got ${JSON.stringify(checks)}`);
  }

  const trailingCommaErr = verifyArithmeticEqualities('Donc 5 * 2 = 12, soit faux', false);
  assert.equal(trailingCommaErr.length, 1);
  assert.equal(trailingCommaErr[0].valid, false);

  // Algebraically equivalent `y = 1 - x` vs cited `y = -x + 1` must PASS (not false contradiction)
  const addEquivSpan = makeSpan({ quote: 'La droite a pour équation y = -x + 1 dans le repère.' });
  const addEquivProj = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'formula_block',
          provenance: 'source',
          latex: 'y = 1 - x',
          citations: [{ spanId: addEquivSpan.id, quote: 'y = -x + 1' }],
        },
      ],
    },
    { canonicalSpans: [addEquivSpan] },
  );
  assert.equal(verifyAcademicAnswer(addEquivProj, [addEquivSpan], { courseFirst: true }).passed, true);

  // 10. Outer negation distribution `-(a + b) === -a - b` / `-(a - b) === b - a`, French decimal no-truncation, and multiline/semicolon formulas (v4)
  const negParenSpan = makeSpan({ quote: 'On obtient y = -(a + b) et z = -(a - b), ainsi que w = x - 2,5 et w = x + 2.' });
  const negParenOk = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        { type: 'formula_block', provenance: 'source', latex: 'y = -a - b', citations: [{ spanId: negParenSpan.id, quote: 'y = -(a + b)' }] },
        { type: 'formula_block', provenance: 'source', latex: 'z = b - a', citations: [{ spanId: negParenSpan.id, quote: 'z = -(a - b)' }] },
        { type: 'formula_block', provenance: 'source', latex: 'w = x + 2', citations: [{ spanId: negParenSpan.id, quote: 'w = x - 2,5 et w = x + 2.' }] },
      ],
    },
    { canonicalSpans: [negParenSpan] },
  );
  assert.equal(verifyAcademicAnswer(negParenOk, [negParenSpan], { courseFirst: true }).passed, true);

  const negParenWrong = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        { type: 'formula_block', provenance: 'source', latex: 'y = -a + b', citations: [{ spanId: negParenSpan.id, quote: 'y = -(a + b)' }] },
      ],
    },
    { canonicalSpans: [negParenSpan] },
  );
  assert.equal(verifyAcademicAnswer(negParenWrong, [negParenSpan], { courseFirst: true }).failureCode, 'formula_contradiction');

  // Multiline formulas with leading negative on line 2 pass; semicolon-separated errors are caught; LaTeX \; spacing stays intact
  const multiLineOk = verifyArithmeticEqualities('a = 2\n-1 + 1 = 0', true);
  assert.equal(multiLineOk.length, 1);
  assert.equal(multiLineOk[0].valid, true);
  const displayMultiOk = verifyArithmeticEqualities('$$a = 2\n-1 + 1 = 0$$', false);
  assert.equal(displayMultiOk.length, 1);
  assert.equal(displayMultiOk[0].valid, true);
  const semiErr = verifyArithmeticEqualities('$5 * 2 = 12; I = 2$', false);
  assert.equal(semiErr.length, 1);
  assert.equal(semiErr[0].valid, false);
  const latexSemiSpace = verifyArithmeticEqualities('2 \\; + \\; 3 = 5', true);
  assert.equal(latexSemiSpace.length, 1);
  assert.equal(latexSemiSpace[0].valid, true);

  // 11. LaTeX thin space `\,` (and `\!` before `=`) is preserved and never splits equations mid-expression (v5)
  for (const [expr, expectedCount] of [
    ['2 \\, + \\, 3 = 5', 1],
    ['\\frac{1}{2} \\, + \\, \\frac{1}{2} = 1', 1],
    ['U = 5 \\, \\cdot \\, 2 = 10', 1],
    ['1\\,000 + 500 = 1500', 0], // SI thin-space thousands fails closed without false contradiction
    ['2 + 3\\!=\\!5', 1],
  ]) {
    const checks = verifyArithmeticEqualities(expr, true);
    assert.equal(checks.length, expectedCount, `expected ${expectedCount} checks for "${expr}", got ${JSON.stringify(checks)}`);
    assert.equal(checks.every(c => c.valid), true, `expected all valid for "${expr}", got ${JSON.stringify(checks)}`);
  }
  const thinSpaceWrong = verifyArithmeticEqualities('2 \\, + \\, 3 = 6', true);
  assert.equal(thinSpaceWrong.length, 1);
  assert.equal(thinSpaceWrong[0].valid, false);
  const negThinSpaceWrong = verifyArithmeticEqualities('2 + 3\\!=\\!6', true);
  assert.equal(negThinSpaceWrong.length, 1);
  assert.equal(negThinSpaceWrong[0].valid, false);
});

test('T2.5 V1 mathematical negative witnesses never receive blanket whole-proof verification (F27)', () => {
  const witnesses = [
    {
      name: "misread ODE sign (y'=y vs y'=-y)",
      sourceQuote: "On résout l'équation différentielle y' = -y sur R.",
      claimText: "Pour y' = y, on a la solution y(t) = e^t.",
      formula: 'y(t) = e^t',
      obligationId: 'ob-ode-sign',
      obligationKind: 'equation',
    },
    {
      name: 'valid ODE residual with wrong initial condition y(0)=2',
      sourceQuote: "Équation y' = -y avec condition initiale y(0) = 2.",
      claimText: 'La fonction y(t) = e^{-t} vérifie y\' = -y et donne e^0 = 1.',
      formula: 'e^0 = 1',
      obligationId: 'ob-ic',
      obligationKind: 'initial_condition',
    },
    {
      name: 'membership vs completeness (x^2 = 1 returning only x = 1)',
      sourceQuote: "Résoudre dans R l'équation x^2 = 1.",
      claimText: 'Comme 1^2 = 1, la solution est x = 1.',
      formula: '1^2 = 1',
      obligationId: 'ob-completeness',
      obligationKind: 'completeness',
    },
    {
      name: 'extraneous squared root (sqrt(x+1) = x-1 accepting x = 0)',
      sourceQuote: "Résoudre dans R l'équation sqrt(x + 1) = x - 1.",
      claimText: 'En élevant au carré, x^2 - 3x = 0 donc 0^2 - 3*0 = 0 donne x = 0 et x = 3.',
      formula: '0^2 - 3*0 = 0',
      obligationId: 'ob-domain-extraneous',
      obligationKind: 'domain',
    },
    {
      name: 'distributional vs classical Heaviside step derivative',
      sourceQuote: "Calculer la dérivée au sens des distributions de l'échelon H(t).",
      claimText: "La dérivée de H(t) est nulle partout car H'(t) = 0.",
      formula: "H'(t) = 0",
      obligationId: 'ob-distributional',
      obligationKind: 'proof_step',
    },
    {
      name: 'correlation lag sign convention flip',
      sourceQuote: 'Convention du cours : R_xy(tau) = integrale x(t) y(t + tau) dt.',
      claimText: 'On utilise R_xy(tau) = integrale x(t) y(t - tau) dt.',
      formula: 'R_{xy}(\\tau) = \\int x(t) y(t - \\tau) dt',
      obligationId: 'ob-sign-convention',
      obligationKind: 'proof_step',
    },
    {
      name: 'quoted professor error in source PDF (source support != mathematical truth)',
      sourceQuote: "Erreur imprimée du polycopié : pour y' = -y, la solution est y(t) = e^t.",
      claimText: "D'après le polycopié, la solution est y(t) = e^t.",
      formula: 'y(t) = e^t',
      obligationId: 'ob-source-truth',
      obligationKind: 'source_truth',
    },
  ];

  for (const w of witnesses) {
    const span = makeSpan({ quote: w.sourceQuote });
    const proj = validateTutorDraft(
      {
        outcome: 'answer',
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: w.claimText,
            citations: [{ spanId: span.id, quote: w.sourceQuote }],
          },
          {
            type: 'formula_block',
            provenance: 'derived',
            latex: w.formula,
            citations: [{ spanId: span.id, quote: w.sourceQuote }],
          },
        ],
      },
      { canonicalSpans: [span] },
    );

    const v1 = verifyAcademicAnswer(proj, [span], { courseFirst: true });

    // Every formula block MUST remain verified: false from raw projection
    for (const b of proj.blocks) {
      if ('verified' in b) assert.equal(b.verified, false, `${w.name}: raw block must keep verified=false`);
    }

    // Scoped UI badge from V1 NEVER renders a blanket "Verified" claim
    const label = formatScopedVerificationLabel({
      passed: v1.passed,
      scope: v1.verifiedFormulaCount + v1.verifiedStepCount > 0 ? 'v1_arithmetic_only' : 'none',
      verifiedFormulaCount: v1.verifiedFormulaCount,
      verifiedStepCount: v1.verifiedStepCount,
    });
    assert.ok(
      !/^verified\b/i.test(label) && /draft/i.test(label),
      `${w.name}: V1 badge must stay scoped draft, got "${label}"`,
    );

    // Publication gate MUST deny whole-proof checked publication when only V1 receipt exists
    const rev = createAnswerRevision({
      revisionId: `rev-${w.obligationId}`,
      solverEndpointId: 'ep-solver-1',
      solverModelFamily: 'qwen',
      blocks: [{ blockId: 'b1', type: 'formula_block', provenance: 'derived', content: w.formula }],
    });
    const fence = {
      ownerId: 'u1',
      sessionId: 's1',
      sourceVersion: 'v1',
      representationDigest: 'b'.repeat(64),
      assumptionRevision: 'a1',
      memoryEpoch: 'm1',
      policyEpoch: 'p1',
      permissionEpoch: 'pm1',
      leaseEpoch: 'l1',
      sessionLive: true,
    };
    const gate = evaluatePublicationGate({
      snapshot: {
        ...fence,
        questionDigest: 'a'.repeat(64),
        requiredEvidenceGroups: ['grp1'],
        requiredObligations: [
          {
            id: w.obligationId,
            kind: w.obligationKind,
            critical: true,
            requiredScopes: ['arithmetic_v1', 'semantic_coverage_v2'],
          },
        ],
      },
      deliveryFence: fence,
      answerRevision: rev,
      receipts: [
        {
          receiptId: `v1-${w.obligationId}`,
          role: 'V1',
          checkerRevision: 'v1-local',
          checkerEndpointId: 'local-v1',
          checkerModelFamily: 'deterministic-v1',
          obligationId: w.obligationId,
          blockId: 'b1',
          blockDigest: rev.blockDigests.b1,
          answerRevisionId: rev.revisionId,
          answerDigest: rev.answerDigest,
          sourceVersion: fence.sourceVersion,
          representationDigest: fence.representationDigest,
          assumptionRevision: fence.assumptionRevision,
          scope: 'arithmetic_v1',
          outcome: 'pass',
        },
      ],
    });
    assert.equal(
      gate.allowedForCheckedPublication,
      false,
      `${w.name}: V1-only pass MUST NOT grant checked publication`,
    );
    assert.equal(gate.outcome, 'draft_scoped_only');
    assert.ok(gate.reasons.includes(`missing_required_scope:${w.obligationId}:semantic_coverage_v2`));
  }
});

test('Phase 1 Seam 3: verifyArithmeticEqualities accepts calibrated STEM rounding and rejects wrong math', () => {
  for (const okExpr of ['1/3 = 0.333', '1/3 = 0.33', '\\pi = 3.14', '\\sqrt{2} = 1.414', '2/3 = 0.667']) {
    const checks = verifyArithmeticEqualities(okExpr, true);
    assert.equal(checks.length, 1, `expected 1 check for ${okExpr}`);
    assert.equal(checks[0].valid, true, `expected valid STEM rounding for ${okExpr}`);
  }
  for (const badExpr of ['1/3 = 0.5', '\\pi = 3.5', '2 + 2 = 4.01', '2 + 2 = 5', '1/3 = 0.3']) {
    const checks = verifyArithmeticEqualities(badExpr, true);
    assert.equal(checks.length, 1, `expected 1 check for ${badExpr}`);
    assert.equal(checks[0].valid, false, `expected invalid math for ${badExpr}`);
  }
});
