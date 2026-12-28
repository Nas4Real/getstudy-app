import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateTutorDraft } from '../src/lib/ai/tutor-output.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import { formatTutorBlockPlainText } from '../src/lib/ai/tutor-types.ts';
import { getBlockPlainText } from '../src/lib/ai/verifier/symbolic.ts';
import { buildBoundedAskHistory } from '../src/lib/ai/ask-client-contract.ts';
import {
  buildPlotSeriesPathCommands,
  computeNiceTicks,
  describePlotForScreenReader,
  formatPlotNumber,
  projectXToSvg,
  projectYToSvg,
  resolveVariationPointLayouts,
} from '../src/lib/ai/stem-visual-geometry.ts';

function makeSpan(id, quote) {
  return {
    id,
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: 'v1',
    page: 1,
    start: 0,
    end: quote.length,
    quote,
    quoteSha256: createHash('sha256').update(quote).digest('hex'),
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
  };
}

const MATH_SPAN = makeSpan(
  'span-var-1',
  'Pour f(x) = 1/(x - 1), la dérivée f\'(x) = -1/(x - 1)^2 < 0 sur chaque intervalle et x = 1 est une asymptote verticale.',
);

const validTableBlock = {
  id: 'tbl-1',
  type: 'table_block',
  provenance: 'source',
  caption: 'Valeurs remarquables de $f(x) = 1/(x-1)$',
  headers: ['$x$', '$f(x)$', 'Remarque'],
  rows: [
    ['$0$', '$-1$', 'Ordonnée à l\'origine'],
    ['$2$', '$1$', 'Point symétrique'],
    ['$3$', '$0.5$', ''],
  ],
  align: ['center', 'center', 'left'],
  citations: [{ spanId: 'span-var-1', quote: 'Pour f(x) = 1/(x - 1)' }],
};

const validVariationBlock = {
  id: 'var-1',
  derivedFrom: ['tbl-1'],
  type: 'variation_table_block',
  provenance: 'derived',
  title: 'Tableau de variations de $f$',
  variable: '$x$',
  functionLabel: '$f(x)$',
  derivativeLabel: "$f'(x)$",
  points: [
    { x: '$-\\infty$', value: '$0$' },
    { x: '$1$', derivativeMark: '||', discontinuous: true, leftValue: '$-\\infty$', rightValue: '$+\\infty$' },
    { x: '$+\\infty$', value: '$0$' },
  ],
  intervals: [
    { derivativeSign: '-', trend: 'down' },
    { derivativeSign: '-', trend: 'down' },
  ],
  citations: [],
};

const validPlotBlock = {
  id: 'plt-1',
  derivedFrom: ['tbl-1'],
  type: 'plot_block',
  provenance: 'derived',
  title: 'Courbe représentative de $f(x) = 1/(x - 1)$',
  xLabel: 'x',
  yLabel: 'f(x)',
  xDomain: [-3, 5],
  yDomain: [-4, 4],
  series: [
    {
      label: 'f(x) = 1/(x - 1)',
      tone: 'primary',
      style: 'solid',
      points: [
        [-3, -0.25],
        [-1, -0.5],
        [0, -1],
        [0.5, -2],
        null,
        [1.5, 2],
        [2, 1],
        [3, 0.5],
        [5, 0.25],
      ],
    },
  ],
  annotations: [
    { kind: 'vertical_asymptote', x: 1, label: 'x = 1' },
    { kind: 'horizontal_asymptote', y: 0, label: 'y = 0' },
    { kind: 'point', x: 2, y: 1, label: 'A(2, 1)' },
  ],
  citations: [],
};

test('PR B3: validates valid table_block, variation_table_block, and plot_block end-to-end', () => {
  const result = validateTutorDraft(
    { outcome: 'answer', blocks: [validTableBlock, validVariationBlock, validPlotBlock] },
    { canonicalSpans: [MATH_SPAN] },
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.rejectedBlockCount, 0);
  assert.equal(result.blocks.length, 3);
  assert.equal(result.blocks[0].type, 'table_block');
  assert.equal(result.blocks[1].type, 'variation_table_block');
  assert.equal(result.blocks[2].type, 'plot_block');

  const academic = verifyAcademicAnswer(result, [MATH_SPAN]);
  assert.equal(academic.verifiedBlocks.length, 3);
  assert.equal(academic.rejectedBlockCount, 0);
});

test('PR B3 security: rejects raw HTML, SVG, entity-encoded XSS, javascript URI, and unsafe KaTeX across all visual blocks', () => {
  const attacks = [
    '<script>alert(1)</script>',
    '<svg onload=alert(1)>',
    '<img src=x onerror=alert(1)>',
    '&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg/>',
    '\\href{javascript:alert(1)}{click}',
    '\\htmlStyle{color:red}{x}',
    '\\def\\x{y}',
  ];

  for (const payload of attacks) {
    const tblRes = validateTutorDraft(
      {
        outcome: 'answer',
        blocks: [{ ...validTableBlock, provenance: 'general', citations: [], rows: [[payload, '1', 'ok']] }],
      },
      { canonicalSpans: [] },
    );
    assert.equal(tblRes.status, 'validation_failed', `table cell must reject ${payload}`);

    const varRes = validateTutorDraft(
      {
        outcome: 'answer',
        blocks: [
          {
            ...validVariationBlock,
            provenance: 'general',
            derivedFrom: undefined,
            title: payload,
            citations: [],
          },
        ],
      },
      { canonicalSpans: [] },
    );
    assert.equal(varRes.status, 'validation_failed', `variation title must reject ${payload}`);

    const pltRes = validateTutorDraft(
      {
        outcome: 'answer',
        blocks: [
          {
            ...validPlotBlock,
            provenance: 'general',
            derivedFrom: undefined,
            annotations: [{ kind: 'point', x: 1, y: 1, label: payload }],
            citations: [],
          },
        ],
      },
      { canonicalSpans: [] },
    );
    assert.equal(pltRes.status, 'validation_failed', `plot annotation must reject ${payload}`);
  }
});

test('PR B3 schema bounds: rejects malformed table, variation table, and plot inputs', () => {
  const badBlocks = [
    // Mismatched row column count
    { ...validTableBlock, provenance: 'general', citations: [], rows: [['a', 'b']] },
    // Too many columns
    {
      ...validTableBlock,
      provenance: 'general',
      citations: [],
      headers: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
      rows: [['1', '2', '3', '4', '5', '6', '7', '8', '9']],
      align: undefined,
    },
    // Invalid alignment enum
    { ...validTableBlock, provenance: 'general', citations: [], align: ['justify', 'left', 'right'] },
    // Variation table interval count mismatch
    {
      ...validVariationBlock,
      provenance: 'general',
      derivedFrom: undefined,
      intervals: [{ derivativeSign: '-', trend: 'down' }],
    },
    // Variation table leftValue without discontinuous:true
    {
      ...validVariationBlock,
      provenance: 'general',
      derivedFrom: undefined,
      points: [
        { x: '0', leftValue: '1' },
        { x: '1', value: '2' },
      ],
      intervals: [{ trend: 'up' }],
    },
    // Variation table value with discontinuous:true
    {
      ...validVariationBlock,
      provenance: 'general',
      derivedFrom: undefined,
      points: [
        { x: '0', discontinuous: true, value: '1' },
        { x: '1', value: '2' },
      ],
      intervals: [{ trend: 'up' }],
    },
    // Plot inverted domain
    { ...validPlotBlock, provenance: 'general', derivedFrom: undefined, xDomain: [5, 5] },
    // Plot NaN coordinate
    {
      ...validPlotBlock,
      provenance: 'general',
      derivedFrom: undefined,
      series: [{ label: 'bad', points: [[0, 0], [1, Number.NaN]] }],
    },
    // Plot huge unbounded coordinate
    {
      ...validPlotBlock,
      provenance: 'general',
      derivedFrom: undefined,
      series: [{ label: 'huge', points: [[0, 0], [1, 1e12]] }],
    },
    // Plot with no contiguous 2-point segment
    {
      ...validPlotBlock,
      provenance: 'general',
      derivedFrom: undefined,
      series: [{ label: 'broken', points: [[0, 0], null, [1, 1]] }],
    },
    // Plot invalid tone enum (prevents arbitrary CSS color injection)
    {
      ...validPlotBlock,
      provenance: 'general',
      derivedFrom: undefined,
      series: [{ label: 'c', tone: '#ff0000;background:url(x)', points: [[0, 0], [1, 1]] }],
    },
    // Plot vertical_asymptote with unexpected y
    {
      ...validPlotBlock,
      provenance: 'general',
      derivedFrom: undefined,
      annotations: [{ kind: 'vertical_asymptote', x: 1, y: 2, label: 'bad' }],
    },
    // Source visual block without citations
    { ...validTableBlock, provenance: 'source', citations: [] },
    // Model-authored account_receipt forbidden
    { ...validTableBlock, provenance: 'account_receipt' },
  ];

  for (let i = 0; i < badBlocks.length; i += 1) {
    const res = validateTutorDraft(
      { outcome: 'answer', blocks: [badBlocks[i]] },
      { canonicalSpans: [MATH_SPAN] },
    );
    assert.equal(res.status, 'validation_failed', `badBlock[${i}] must be rejected`);
  }
});

test('PR B3 academic verifier: catches false arithmetic and fabricated structural refs inside visual blocks', () => {
  const falseArithTable = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          type: 'table_block',
          provenance: 'general',
          headers: ['Expression', 'Result'],
          rows: [['Check', '2 + 2 = 5']],
          citations: [],
        },
      ],
    },
    { canonicalSpans: [] },
  );
  assert.equal(falseArithTable.status, 'completed');
  const verifiedArith = verifyAcademicAnswer(falseArithTable, []);
  assert.equal(verifiedArith.verifiedBlocks.length, 0);
  assert.ok(verifiedArith.issues.some((i) => i.code === 'arithmetic_contradiction'));

  const fabricatedRefPlot = validateTutorDraft(
    {
      outcome: 'answer',
      blocks: [
        {
          ...validPlotBlock,
          provenance: 'source',
          derivedFrom: undefined,
          title: 'D\'après le Théorème 99',
          citations: [{ spanId: 'span-var-1', quote: 'Pour f(x) = 1/(x - 1)' }],
        },
      ],
    },
    { canonicalSpans: [MATH_SPAN] },
  );
  assert.equal(fabricatedRefPlot.status, 'completed');
  const verifiedRef = verifyAcademicAnswer(fabricatedRefPlot, [MATH_SPAN]);
  assert.equal(verifiedRef.verifiedBlocks.length, 0);
  assert.ok(verifiedRef.issues.some((i) => i.code === 'fabricated_identifier_reference'));
});

test('PR B3 geometry & serialization helpers: ticks, path splitting, variation layouts, plain text & history', () => {
  const layouts = resolveVariationPointLayouts({
    points: [
      { x: '-∞', value: '-∞' },
      { x: '0', value: '4' },
      { x: '2', value: '0' },
      { x: '+∞', value: '+∞' },
    ],
    intervals: [
      { derivativeSign: '+', trend: 'up' },
      { derivativeSign: '-', trend: 'down' },
      { derivativeSign: '+', trend: 'up' },
    ],
  });
  assert.equal(layouts[0].singleAlign, 'bottom');
  assert.equal(layouts[1].singleAlign, 'top');
  assert.equal(layouts[2].singleAlign, 'bottom');
  assert.equal(layouts[3].singleAlign, 'top');

  const discLayouts = resolveVariationPointLayouts(validVariationBlock);
  assert.equal(discLayouts[1].leftAlign, 'bottom');
  assert.equal(discLayouts[1].rightAlign, 'top');

  const ticks = computeNiceTicks([-3, 5], 5);
  assert.ok(ticks.length >= 2 && ticks.includes(0));
  assert.deepEqual(computeNiceTicks([5, 5]), []);
  assert.equal(formatPlotNumber(-0), '0');
  assert.equal(formatPlotNumber(0.00025), '2.5e-4');

  const cmds = buildPlotSeriesPathCommands(validPlotBlock.series[0], validPlotBlock.xDomain, validPlotBlock.yDomain);
  assert.equal(cmds.length, 2, 'null break must produce 2 separate SVG path commands');
  assert.ok(cmds[0].startsWith('M ') && cmds[1].startsWith('M '));

  // Extreme out-of-domain coordinate clamps finitely without NaN/Infinity
  const clampedY = projectYToSvg(1e9, [-4, 4]);
  assert.ok(Number.isFinite(clampedY));
  assert.ok(Number.isFinite(projectXToSvg(-1e9, [-3, 5])));

  const srText = describePlotForScreenReader(validPlotBlock);
  assert.match(srText, /Cartesian plot/);
  assert.match(srText, /x = 1/);

  const validated = validateTutorDraft(
    { outcome: 'answer', blocks: [validTableBlock, validVariationBlock, validPlotBlock] },
    { canonicalSpans: [MATH_SPAN] },
  );
  for (const blk of validated.blocks) {
    assert.equal(getBlockPlainText(blk), formatTutorBlockPlainText(blk));
    assert.ok(getBlockPlainText(blk).length > 10);
  }

  const history = buildBoundedAskHistory(
    [
      { sender: 'user', text: 'Étudie f(x) = 1/(x - 1)' },
      {
        sender: 'assistant',
        text: 'Voici l\'étude complète.',
        generation: { mode: 'generated', blocks: validated.blocks },
      },
    ],
    { question: 'Et la tangente en x = 2 ?' },
  );
  assert.equal(history.length, 2);
  assert.match(history[1].content, /Tableau de variations/);
});
