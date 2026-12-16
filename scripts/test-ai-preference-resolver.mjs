import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  computeLocalCalendarDayBounds,
  resolveActivePreferencesForTurn,
  resolveScopedPreference,
} from '../src/lib/ai/preference-resolver.ts';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  buildPreferenceInspectorSummary,
} from '../src/lib/ai/personalization.ts';

function* permute(items) {
  if (items.length <= 1) {
    yield items;
    return;
  }
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permute(rest)) {
      yield [items[i], ...p];
    }
  }
}

test('T5.4: all 50/50 V8.3 prior_memory selector cases & 114/114 record-order permutation invariance checks pass', () => {
  const raw = readFileSync('scripts/fixtures/memory-selector-cases.json', 'utf8');
  assert.equal(
    createHash('sha256').update(raw, 'utf8').digest('hex'),
    '3e0add6e183405d07539454e71c4e76fae9f1d5e57a6b273b6e0d8a4841aa809',
    'Canonical 50-case fixture SHA-256 must match V8.3 spec verbatim',
  );
  const cases = JSON.parse(raw);
  assert.equal(cases.length, 50);

  const runCase = (c, recordsOverride = null) =>
    resolveScopedPreference({
      owner: c.owner ?? 'u',
      key: c.key ?? 'depth',
      now: c.now,
      context: c.context ?? {},
      records: (recordsOverride ?? c.records).map((r) => ({
        ...r,
        key: r.key ?? 'depth',
      })),
      requiredPolicyValue: c.required ?? null,
      currentExplicitDirective: c.current ?? null,
      memoryEnabled: c.enabled ?? true,
      suppressed: c.suppressed ?? false,
      // V8.3 replay stage 4 tests explicit-over-inferred dominance on historical inferred fixtures
      allowInferredRecords: true,
    });

  let passed = 0;
  let permutationChecks = 0;
  for (const c of cases) {
    const res = runCase(c);
    assert.equal(
      res.value,
      c.expected,
      `Selector case ${c.id} failed: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(res.value)} (reason=${res.reason})`,
    );
    passed += 1;

    for (const perm of permute(c.records)) {
      const pRes = runCase(c, perm);
      assert.equal(pRes.value, res.value, `Permutation invariance violated on case ${c.id}`);
      permutationChecks += 1;
    }
  }

  assert.equal(passed, 50);
  assert.equal(permutationChecks, 114);
});

test('T5.4: DST 23h/24h/25h local calendar bounds, inferred-writes-OFF default, UNKNOWN context non-wildcard & F38 inspector', () => {
  // Exact local day arithmetic via @js-temporal/polyfill (never +24h UTC!)
  assert.equal(computeLocalCalendarDayBounds('2026-12-15T10:30:00Z', 'Africa/Tunis', 1).durationHours, 24);
  assert.equal(computeLocalCalendarDayBounds('2026-03-08T12:00:00Z', 'America/New_York', 1).durationHours, 23);
  assert.equal(computeLocalCalendarDayBounds('2026-11-01T12:00:00Z', 'America/New_York', 1).durationHours, 25);
  assert.equal(computeLocalCalendarDayBounds('2026-03-29T12:00:00Z', 'Europe/Paris', 1).durationHours, 23);

  // Default inferredDurableWritesEnabled = false ignores inferred-only records
  const turn = resolveActivePreferencesForTurn({
    owner: 'student-a',
    keys: ['depth', 'language'],
    now: 100,
    context: { subjectId: 'math', chapterId: 'UNKNOWN' },
    records: [
      {
        owner: 'student-a',
        key: 'depth',
        value: 'concise',
        status: 'active',
        explicit: false, // inferred -> ignored by default!
        seq: 10,
        scope: { subjectId: 'math' },
        start: 0,
        end: 200,
      },
      {
        owner: 'student-a',
        key: 'language',
        value: 'en',
        status: 'active',
        explicit: true,
        seq: 2,
        scope: { chapterId: 'ch1' }, // UNKNOWN chapterId in context MUST NOT match!
        start: 0,
        end: 200,
      },
      {
        owner: 'student-a',
        key: 'language',
        value: 'fr',
        status: 'active',
        explicit: true,
        seq: 1,
        scope: { subjectId: 'math' },
        start: 0,
        end: 200,
      },
    ],
  });

  assert.equal(turn.inferredDurableWritesEnabled, false);
  assert.equal(turn.applied.depth, undefined, 'inferred record must stay off by default');
  assert.equal(turn.applied.language, 'fr', 'UNKNOWN chapterId must never match ch1; falls back to matching math scope');
  assert.equal(turn.inspector.length, 2);

  // Incomparable overlapping scopes (chapter-only vs today-only) suppress key & ask for clarification
  const conflict = resolveScopedPreference({
    owner: 'student-a',
    key: 'depth',
    now: 50,
    context: { chapterId: 'ch1' },
    records: [
      {
        owner: 'student-a',
        key: 'depth',
        value: 'detailed',
        status: 'active',
        explicit: true,
        seq: 1,
        scope: { chapterId: 'ch1' },
        start: 0,
        end: 1000,
      },
      {
        owner: 'student-a',
        key: 'depth',
        value: 'concise',
        status: 'active',
        explicit: true,
        seq: 2,
        scope: {},
        start: 40,
        end: 60,
      },
    ],
  });
  assert.equal(conflict.value, null);
  assert.equal(conflict.reason, 'conflict_incomparable_scopes');
  assert.equal(conflict.requiresClarification, true);
  assert.deepEqual(conflict.competingValues, ['concise', 'detailed']);

  // F38 student memory inspector surfaces "why used" clearly including optional explicit displayName
  const inspector = buildPreferenceInspectorSummary({
    ...DEFAULT_STUDENT_TUTOR_MEMORY,
    language: 'ar',
    displayName: 'Youssef',
  });
  assert.ok(inspector.some((e) => e.key === 'language' && e.source === 'explicit_saved'));
  assert.ok(inspector.some((e) => e.key === 'displayName' && e.value === 'Youssef'));
});
