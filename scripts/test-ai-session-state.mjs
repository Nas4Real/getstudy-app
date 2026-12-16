import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWorkingStatePatch,
  compactWorkingState,
  createInitialWorkingState,
  getActiveVerifiedFacts,
  switchSessionTopic,
} from '../src/lib/ai/session-state.ts';

test('T5.3 (F34, F35): assumption/sign correction invalidates ONLY transitively dependent facts while preserving unrelated facts', () => {
  let state = createInitialWorkingState({
    sessionId: 'sess-signal-01',
    ownerId: 'student-a',
    activeSubjectId: 'subj-signal',
    activeExerciseId: 'ex-fourier-4',
    activeSkillId: 'scientific_solver_v1',
  });

  // Seed source, period assumption T=1, lag sign assumption, and 4 verified facts (A -> B -> C chain + unrelated D)
  const step1 = applyWorkingStatePatch(state, 0, {
    upsertSources: [
      {
        documentId: 'doc-td4',
        sourceVersion: 'v1',
        representationId: 'rep-td4-p2-v1',
        pageDigest: 'd'.repeat(64),
      },
    ],
    upsertAssumptions: [
      { assumptionId: 'period_T', label: 'Signal period', value: 'T = 1', updatedAt: '2026-12-16T10:00:00Z' },
      { assumptionId: 'lag_sign', label: 'Time shift sign', value: 'x(t - t0)', updatedAt: '2026-12-16T10:00:00Z' },
    ],
    upsertFacts: [
      {
        factId: 'fact-omega0',
        statement: 'omega_0 = 2*pi/T = 2*pi',
        checkReceiptId: 'rcpt-1',
        dependsOnAssumptions: ['period_T'],
        dependsOnSources: ['doc-td4'],
        dependsOnNotation: [],
        dependsOnFacts: [],
      },
      {
        factId: 'fact-coeff-c1',
        statement: 'c_1 derived from omega_0',
        checkReceiptId: 'rcpt-2',
        dependsOnAssumptions: [],
        dependsOnSources: ['doc-td4'],
        dependsOnNotation: [],
        dependsOnFacts: ['fact-omega0'],
      },
      {
        factId: 'fact-parseval',
        statement: 'Parseval energy sum derived from c_1',
        checkReceiptId: 'rcpt-3',
        dependsOnAssumptions: [],
        dependsOnSources: ['doc-td4'],
        dependsOnNotation: [],
        dependsOnFacts: ['fact-coeff-c1'],
      },
      {
        factId: 'fact-unrelated-lag',
        statement: 'Phase shift factor exp(-j*omega*t0)',
        checkReceiptId: 'rcpt-4',
        dependsOnAssumptions: ['lag_sign'],
        dependsOnSources: ['doc-td4'],
        dependsOnNotation: [],
        dependsOnFacts: [],
      },
    ],
    appendCheckpointMessageIds: ['m1', 'm2', 'm3', 'm4', 'm5'],
  });
  assert.equal(step1.ok, true);
  state = step1.state;
  assert.equal(state.sessionRevision, 1);
  assert.equal(getActiveVerifiedFacts(state).length, 4);

  // Correct assumption T=1 -> T=2! Must transitively invalidate omega0 -> c1 -> parseval, keeping lag_sign fact valid!
  const step2 = applyWorkingStatePatch(state, 1, {
    upsertAssumptions: [
      { assumptionId: 'period_T', label: 'Signal period', value: 'T = 2', updatedAt: '2026-12-16T10:05:00Z' },
    ],
  });
  assert.equal(step2.ok, true);
  assert.deepEqual(step2.invalidatedFactIds, ['fact-coeff-c1', 'fact-omega0', 'fact-parseval']);
  assert.equal(step2.state.verifiedFacts['fact-unrelated-lag'].status, 'valid');
  assert.deepEqual(
    getActiveVerifiedFacts(step2.state).map((f) => f.factId),
    ['fact-unrelated-lag'],
  );

  // Missing checkReceiptId fails closed
  const badFact = applyWorkingStatePatch(step2.state, 2, {
    upsertFacts: [
      {
        factId: 'fact-no-receipt',
        statement: 'Unchecked claim',
        checkReceiptId: '',
        dependsOnAssumptions: [],
        dependsOnSources: [],
        dependsOnNotation: [],
        dependsOnFacts: [],
      },
    ],
  });
  assert.equal(badFact.ok, false);
  assert.equal(badFact.code, 'invalid_fact_receipt');
});

test('T5.3: strict CAS rejects concurrent stale turns, topic switch unloads/restores with stale-source invalidation, and compaction stays non-authoritative', () => {
  let state = createInitialWorkingState({
    sessionId: 'sess-02',
    ownerId: 'student-a',
    activeSubjectId: 'subj-math',
    activeExerciseId: 'ex-1',
    activeSkillId: 'proof_solver_v1',
  });

  const seeded = applyWorkingStatePatch(state, 0, {
    upsertSources: [
      {
        documentId: 'doc-math',
        sourceVersion: 'v1',
        representationId: 'rep-1',
        pageDigest: '1'.repeat(64),
      },
    ],
    upsertFacts: [
      {
        factId: 'fact-math-1',
        statement: 'det(A) = 5',
        checkReceiptId: 'rcpt-math-1',
        dependsOnAssumptions: [],
        dependsOnSources: ['doc-math'],
        dependsOnNotation: [],
        dependsOnFacts: [],
      },
    ],
    addUnresolved: [{ itemId: 'u1', description: 'Verify eigenvector normalization' }],
    appendCheckpointMessageIds: ['m1', 'm2', 'm3', 'm4', 'm5'],
  });
  assert.equal(seeded.ok, true);
  state = seeded.state;

  // Concurrent stale turn trying to write with expectedRevision=0 MUST fail with cas_conflict!
  const stale = applyWorkingStatePatch(state, 0, {
    upsertNotation: { A: '3x3 matrix' },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'cas_conflict');
  assert.equal(stale.actualRevision, 1);

  // Bounded threshold compaction trims message IDs while preserving sources, assumptions, valid receipts & unresolved items
  const compacted = compactWorkingState(state, 1, {
    maxRetainedMessages: 2,
    summaryNote: 'Worked through determinant calculation; eigenvector check pending.',
  });
  assert.equal(compacted.ok, true);
  state = compacted.state;
  assert.deepEqual(state.checkpointMessageIds, ['m4', 'm5']);
  assert.equal(state.lastCompaction.authoritative, false);
  assert.equal(state.lastCompaction.compactedMessageCount, 3);
  assert.deepEqual(state.lastCompaction.preservedValidFactReceiptIds, ['rcpt-math-1']);
  assert.deepEqual(state.lastCompaction.preservedUnresolvedIds, ['u1']);

  // Topic switch to Physics unloads Math skill & evidence cleanly
  const toPhysics = switchSessionTopic(state, 2, {
    subjectId: 'subj-phys',
    exerciseId: 'ex-gauss',
    nextSkillId: 'physics_solver_v1',
  });
  assert.equal(toPhysics.ok, true);
  state = toPhysics.state;
  assert.equal(state.activeSubjectId, 'subj-phys');
  assert.equal(state.activeSkillId, 'physics_solver_v1');
  assert.equal(Object.keys(state.verifiedFacts).length, 0);

  // Return to Math with updated doc-math v2 -> restored slice automatically invalidates stale v1 fact!
  const backToMath = switchSessionTopic(state, 3, {
    subjectId: 'subj-math',
    exerciseId: 'ex-1',
    liveSourceVersions: {
      'doc-math': {
        documentId: 'doc-math',
        sourceVersion: 'v2',
        representationId: 'rep-2',
        pageDigest: '2'.repeat(64),
      },
    },
  });
  assert.equal(backToMath.ok, true);
  assert.equal(backToMath.state.activeSkillId, 'proof_solver_v1');
  assert.deepEqual(backToMath.invalidatedFactIds, ['fact-math-1']);
  assert.equal(getActiveVerifiedFacts(backToMath.state).length, 0);
});
