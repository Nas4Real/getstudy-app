import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { EvidenceContractError, packEvidence } from '../src/lib/ai/packing.ts';

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');

function span(overrides) {
  const quote = overrides.quote ?? 'La loi d Ohm U = R * I.';
  const start = overrides.start ?? 0;
  return {
    id: overrides.id ?? 's1',
    documentId: overrides.documentId ?? '11111111-1111-4111-8111-111111111111',
    sourceVersion: overrides.sourceVersion ?? '22222222-2222-4222-8222-222222222222',
    sourceSha256: overrides.sourceSha256 ?? 'a'.repeat(64),
    parser: 'pdfium',
    page: overrides.page ?? 1,
    start,
    end: overrides.end ?? start + quote.length,
    quote,
    quoteSha256: overrides.quoteSha256 ?? sha(quote),
    groupId: overrides.groupId,
    required: overrides.required ?? false,
  };
}

test('packEvidence rejects forged quoteSha256 and unauthorized document/version scope', () => {
  const badHash = span({ id: 'forged', quoteSha256: '0'.repeat(64) });
  assert.throws(() => packEvidence([badHash], { maxChars: 500 }), EvidenceContractError);

  const foreignDoc = span({
    id: 'foreign',
    documentId: '99999999-9999-4999-8999-999999999999',
  });
  assert.throws(
    () =>
      packEvidence([foreignDoc], {
        maxChars: 500,
        allowedScope: {
          documentId: '11111111-1111-4111-8111-111111111111',
          sourceVersion: '22222222-2222-4222-8222-222222222222',
        },
      }),
    EvidenceContractError,
  );
});

test('packEvidence deduplicates contained spans while preserving distinct spans on the same page', () => {
  const outer = span({ id: 'outer', page: 1, start: 0, end: 50, quote: 'A'.repeat(50) });
  const inner = span({ id: 'inner', page: 1, start: 10, end: 30, quote: 'A'.repeat(20) });
  const second = span({ id: 'second', page: 1, start: 60, end: 90, quote: 'B'.repeat(30) });

  const result = packEvidence([outer, inner, second], { maxChars: 500 });
  assert.equal(result.complete, true);
  assert.deepEqual(result.packed.map(p => p.id), ['outer', 'second']);
  assert.equal(result.dedupedCount, 1);
  assert.equal(result.usedChars, 80);
});

test('packEvidence prioritizes required groups before optional spans and reports missing required groups without truncating quotes', () => {
  const optionalLarge = span({ id: 'opt', page: 1, start: 0, quote: 'O'.repeat(90), required: false });
  const req1 = span({ id: 'req1', page: 2, start: 0, quote: 'Formule: U = R * I', groupId: 'g-ohm', required: true });
  const req2 = span({ id: 'req2', page: 3, start: 0, quote: 'Unite: Volt = Ohm * Ampere', groupId: 'g-unit', required: true });

  // Budget fits both required spans (18 + 26 = 44 chars) but NOT optionalLarge (90 chars)
  const tight = packEvidence([optionalLarge, req1, req2], { maxChars: 60 });
  assert.equal(tight.complete, true);
  assert.deepEqual(tight.packed.map(p => p.id), ['req1', 'req2']);
  assert.deepEqual(tight.missingRequiredGroups, []);
  // Canonical quotes preserved verbatim (zero truncation!)
  assert.equal(tight.packed[0].quote, req1.quote);
  assert.equal(tight.packed[1].quote, req2.quote);

  // Budget too small for req2 -> reports incomplete & missingRequiredGroups honestly without chopping req2!
  const tooSmall = packEvidence([req1, req2], { maxChars: 25 });
  assert.equal(tooSmall.complete, false);
  assert.deepEqual(tooSmall.packed.map(p => p.id), ['req1']);
  assert.deepEqual(tooSmall.missingRequiredGroups, ['g-unit']);
});

test('packEvidence supersedes already-packed inner spans when a wider outer span arrives later, including across required groups (E4-PACK-001)', () => {
  const inner = span({ id: 'inner', page: 1, start: 10, end: 30, quote: 'A'.repeat(20) });
  const outer = span({ id: 'outer', page: 1, start: 0, end: 50, quote: 'A'.repeat(50) });

  const optRes = packEvidence([inner, outer], { maxChars: 500 });
  assert.equal(optRes.complete, true);
  assert.deepEqual(optRes.packed.map(p => p.id), ['outer']);
  assert.equal(optRes.dedupedCount, 1);
  assert.equal(optRes.usedChars, 50);

  // Across required groups where small inner group sorts before larger outer group
  const reqInner = span({ id: 'req-inner', page: 1, start: 10, end: 30, quote: 'A'.repeat(20), groupId: 'g-small', required: true });
  const reqOuter = span({ id: 'req-outer', page: 1, start: 0, end: 50, quote: 'A'.repeat(50), groupId: 'g-large', required: true });
  // Tight budget = 50 chars: outer fits ONLY if inner's 20 chars are reclaimed when evicted!
  const reqRes = packEvidence([reqOuter, reqInner], { maxChars: 50, maxSpans: 1 });
  assert.equal(reqRes.complete, true);
  assert.deepEqual(reqRes.packed.map(p => p.id), ['req-outer']);
  assert.equal(reqRes.dedupedCount, 1);
  assert.equal(reqRes.usedChars, 50);
});

test('packEvidence validates sourceSha256 and half-open codepoint offset length against quote (E4-PACK-002)', () => {
  const badSourceHash = span({ id: 'bad-src', sourceSha256: 'not-a-sha' });
  assert.throws(() => packEvidence([badSourceHash], { maxChars: 500 }), EvidenceContractError);

  const mismatchedBounds = span({ id: 'bad-bounds', start: 0, end: 1000, quote: 'x' });
  assert.throws(() => packEvidence([mismatchedBounds], { maxChars: 500 }), EvidenceContractError);

  // Non-BMP Unicode emoji counts as 1 codepoint (end - start === 1), even though UTF-16 length is 2
  const emojiQuote = 'a😀b';
  const unicodeSpan = span({ id: 'unicode-ok', start: 5, end: 8, quote: emojiQuote });
  const ok = packEvidence([unicodeSpan], { maxChars: 500 });
  assert.equal(ok.complete, true);
  assert.equal(ok.packed[0].id, 'unicode-ok');
});

test('packEvidence fails closed on empty/whitespace allowedScope and blank provenance fields even with zero candidates (E4-PACK-003)', () => {
  assert.throws(
    () => packEvidence([], { maxChars: 500, allowedScope: { documentId: '', sourceVersion: '' } }),
    EvidenceContractError,
  );
  assert.throws(
    () => packEvidence([], { maxChars: 500, allowedScope: { documentId: '   ', sourceVersion: '22222222-2222-4222-8222-222222222222' } }),
    EvidenceContractError,
  );
  const blankDoc = span({ id: 'blank-doc', documentId: '   ' });
  assert.throws(() => packEvidence([blankDoc], { maxChars: 500 }), EvidenceContractError);
});

test('packEvidence passes all 16 V8.3 P01-P16 representation-aware containment & final coverage cases plus replacedSpanMap (V8.3 F13/F25 / BUG-04)', () => {
  const sp = (id, start, quote, required = true, extra = {}) => ({
    id,
    documentId: 'd1',
    sourceVersion: 'v1',
    sourceSha256: 'a'.repeat(64),
    parser: 'native-v1',
    page: 1,
    start,
    end: start + [...quote].length,
    quote,
    quoteSha256: sha(quote),
    required,
    ...extra,
  });
  const opts = (maxChars = 100, maxSpans = 10) => ({
    maxChars,
    maxSpans,
    allowedScope: { documentId: 'd1', sourceVersion: 'v1' },
  });

  const cases = [
    { id: 'P01', desc: 'optional superset covers initially missed group', spans: [sp('A', 0, 'ab'), sp('B', 4, 'ef'), sp('C', 0, 'abcdef', false)], opts: opts(6, 1), expected: { complete: true, ids: ['C'], missing: [] } },
    { id: 'P02', desc: 'same offsets differing OCR parser and sign', spans: [sp('A', 0, 'x+1'), sp('B', 0, 'x-1', true, { parser: 'ocr-v2' })], opts: opts(6, 2), expected: { complete: true, ids: ['A', 'B'], missing: [] } },
    { id: 'P03', desc: 'same parser conflicting quote cannot cover required group', spans: [sp('A', 0, 'x+1'), sp('B', 0, 'x-1')], opts: opts(3, 1), expected: { complete: false, ids: ['A'], missing: ['B'] } },
    { id: 'P04', desc: 'equal content different original digest not interchangeable', spans: [sp('A', 0, 'xy'), sp('B', 0, 'xy', true, { sourceSha256: 'b'.repeat(64) })], opts: opts(4, 2), expected: { complete: true, ids: ['A', 'B'], missing: [] } },
    { id: 'P05', desc: 'compatible superset evicts inner span', spans: [sp('A', 1, 'bc'), sp('B', 0, 'abcd', false)], opts: opts(4, 1), expected: { complete: true, ids: ['B'], missing: [] } },
    { id: 'P06', desc: 'nonoverlap required group cannot fit', spans: [sp('A', 0, 'ab'), sp('B', 3, 'de')], opts: opts(2, 1), expected: { complete: false, ids: ['A'], missing: ['B'] } },
    { id: 'P07', desc: 'conjunctive group is atomic', spans: [sp('A', 0, 'ab', true, { groupId: 'G' }), sp('B', 3, 'de', true, { groupId: 'G' })], opts: opts(2, 2), expected: { complete: false, ids: [], missing: ['G'] } },
    { id: 'P08', desc: 'cross-page offsets not equivalent', spans: [sp('A', 0, 'xy'), sp('B', 0, 'xy', true, { page: 2 })], opts: opts(4, 2), expected: { complete: true, ids: ['A', 'B'], missing: [] } },
    { id: 'P09', desc: 'cross-document rejected by scope', spans: [sp('A', 0, 'xy', true, { documentId: 'd2' })], opts: opts(), expected: { error: true } },
    { id: 'P10', desc: 'corrupted digest rejected', spans: [sp('A', 0, 'xy', true, { quoteSha256: 'b'.repeat(64) })], opts: opts(), expected: { error: true } },
    { id: 'P11', desc: 'unicode codepoint offsets inside wider quote', spans: [sp('A', 1, 'x'), sp('B', 0, '😀xé', false)], opts: opts(4, 1), expected: { complete: true, ids: ['B'], missing: [] } },
    { id: 'P12', desc: 'same representation and same exact quote deduplicate', spans: [sp('A', 0, 'xy'), sp('B', 0, 'xy')], opts: opts(2, 1), expected: { complete: true, ids: ['A'], missing: [] } },
    { id: 'P13', desc: 'optional unrelated evidence must not cover missing group', spans: [sp('A', 0, 'abc'), sp('B', 4, 'de'), sp('C', 9, 'f', false)], opts: opts(2, 2), expected: { complete: false, ids: ['B'], missing: ['A'] } },
    { id: 'P14', desc: 'bad offset rejects', spans: [sp('A', 0, 'xy', true, { end: 3 })], opts: opts(), expected: { error: true } },
    { id: 'P15', desc: 'same group contains conflicting representation', spans: [sp('A', 0, 'x+1', true, { groupId: 'G' }), sp('B', 0, 'x-1', true, { groupId: 'G', parser: 'ocr-v2' })], opts: opts(3, 1), expected: { complete: false, ids: [], missing: ['G'] } },
    { id: 'P16', desc: 'negative span cap rejects', spans: [sp('A', 0, 'xy')], opts: opts(10, -1), expected: { error: true } },
  ];

  for (const c of cases) {
    let actual;
    try {
      const r = packEvidence(c.spans, c.opts);
      actual = { complete: r.complete, ids: r.packed.map((x) => x.id), missing: r.missingRequiredGroups };
    } catch {
      actual = { error: true };
    }
    assert.deepEqual(actual, c.expected, `${c.id} (${c.desc})`);
  }

  // Distinct representationId with identical parser/offsets/quote must NOT be collapsed
  const repDiff = packEvidence(
    [
      sp('R1', 0, 'xy', true, { representationId: 'rep-pdfium-v1' }),
      sp('R2', 0, 'xy', true, { representationId: 'rep-mathpix-v2' }),
    ],
    opts(4, 2),
  );
  assert.equal(repDiff.complete, true);
  assert.deepEqual(repDiff.packed.map((s) => s.id), ['R1', 'R2']);

  // replacedSpanMap records deterministic transitive remap from superseded span IDs to final surviving span ID
  const p01 = packEvidence([sp('A', 0, 'ab'), sp('B', 4, 'ef'), sp('C', 0, 'abcdef', false)], opts(6, 1));
  assert.deepEqual(p01.replacedSpanMap, { A: 'C', B: 'C' });
});
