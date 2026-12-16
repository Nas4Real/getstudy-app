import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createExerciseDagState,
  invalidateDagAssumptionTransitive,
  recordDagPartCheckpoint,
  selectNextRunnableDagPart,
  summarizeExerciseDagPublication,
} from '../src/lib/ai/long-exercise-dag.ts';

test('F47: bounded exercise DAG rejects cycles, executes in dependency order, prevents duplicate billing, invalidates downstream assumptions, and gates whole-solution badge', () => {
  // 1. Cycle detection fails closed
  const cyclic = createExerciseDagState({
    jobId: 'job-cyc',
    ownerId: 'owner-1',
    totalBudgetMicroUsd: 5000n,
    deadlineMs: 60_000,
    parts: [
      { partId: 'p1', label: 'Part 1', dependsOnPartIds: ['p2'], estimatedMicroUsd: 500n, assumptionHash: 'a1' },
      { partId: 'p2', label: 'Part 2', dependsOnPartIds: ['p1'], estimatedMicroUsd: 500n, assumptionHash: 'a2' },
    ],
  });
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.reasonCode, 'cyclic_dependency_graph');

  // 2. Valid 3-part DAG: p1 -> p2 -> p3
  const created = createExerciseDagState({
    jobId: 'job-td1',
    ownerId: 'owner-1',
    totalBudgetMicroUsd: 2000n,
    deadlineMs: 60_000,
    parts: [
      { partId: 'p3', label: 'Part 3', dependsOnPartIds: ['p2'], estimatedMicroUsd: 400n, assumptionHash: 'h3' },
      { partId: 'p1', label: 'Part 1', dependsOnPartIds: [], estimatedMicroUsd: 400n, assumptionHash: 'h1' },
      { partId: 'p2', label: 'Part 2', dependsOnPartIds: ['p1'], estimatedMicroUsd: 400n, assumptionHash: 'h2' },
    ],
  });
  assert.equal(created.ok, true);
  let state = created.state;
  assert.deepEqual(state.partOrder, ['p1', 'p2', 'p3']);

  // Select p1 first; missing V2 receipt fails closed
  assert.equal(selectNextRunnableDagPart(state, 1000).partId, 'p1');
  assert.equal(
    recordDagPartCheckpoint(state, {
      partId: 'p1',
      outcome: 'checked_passed',
      v2ReceiptDigest: null,
      billedMicroUsd: 350n,
    }).ok,
    false,
  );

  // Settle p1 and p2 with valid 64-hex V2 receipts
  const rec1 = 'a'.repeat(64);
  const rec2 = 'b'.repeat(64);
  const rec3 = 'c'.repeat(64);
  state = recordDagPartCheckpoint(state, {
    partId: 'p1',
    outcome: 'checked_passed',
    v2ReceiptDigest: rec1,
    billedMicroUsd: 350n,
  }).state;
  // Duplicate re-settlement of already checked part is rejected (zero duplicate billing)
  assert.equal(
    recordDagPartCheckpoint(state, {
      partId: 'p1',
      outcome: 'checked_passed',
      v2ReceiptDigest: rec1,
      billedMicroUsd: 350n,
    }).reasonCode,
    'already_settled_checked_part',
  );

  assert.equal(selectNextRunnableDagPart(state, 2000).partId, 'p2');
  state = recordDagPartCheckpoint(state, {
    partId: 'p2',
    outcome: 'checked_passed',
    v2ReceiptDigest: rec2,
    billedMicroUsd: 350n,
  }).state;

  // Partial progress: p1 & p2 checked, wholeSolutionVerified still FALSE
  assert.equal(summarizeExerciseDagPublication(state).wholeSolutionVerified, false);

  // Changing p1 assumption transitively invalidates p1, p2, AND p3 while preserving 700n settled spend!
  const inv = invalidateDagAssumptionTransitive(state, 'p1', 'h1-revised');
  assert.deepEqual(new Set(inv.invalidatedPartIds), new Set(['p1', 'p2', 'p3']));
  state = inv.state;
  assert.equal(state.totalSettledMicroUsd, 700n);
  assert.equal(state.parts.p2.v2ReceiptDigest, null);
  assert.equal(selectNextRunnableDagPart(state, 3000).partId, 'p1');

  // Re-run all 3 parts within remaining 1300n budget -> wholeSolutionVerified becomes TRUE
  state = recordDagPartCheckpoint(state, {
    partId: 'p1',
    outcome: 'checked_passed',
    v2ReceiptDigest: rec1,
    billedMicroUsd: 300n,
  }).state;
  state = recordDagPartCheckpoint(state, {
    partId: 'p2',
    outcome: 'checked_passed',
    v2ReceiptDigest: rec2,
    billedMicroUsd: 300n,
  }).state;
  state = recordDagPartCheckpoint(state, {
    partId: 'p3',
    outcome: 'checked_passed',
    v2ReceiptDigest: rec3,
    billedMicroUsd: 300n,
  }).state;

  const summary = summarizeExerciseDagPublication(state);
  assert.equal(summary.wholeSolutionVerified, true);
  assert.equal(state.totalSettledMicroUsd, 1600n);
  assert.equal(selectNextRunnableDagPart(state, 5000).reasonCode, 'all_completed');

  // S8-R1-F2 regressions: whitespace duplicate partIds, budget cap enforcement, cancelled lock, upstream dep check, prototype key safety
  assert.equal(
    createExerciseDagState({
      jobId: 'job-dup',
      ownerId: 'owner-1',
      totalBudgetMicroUsd: 1000n,
      deadlineMs: 10_000,
      parts: [
        { partId: 'p1', label: 'A', dependsOnPartIds: [], estimatedMicroUsd: 100n, assumptionHash: 'a' },
        { partId: ' p1 ', label: 'B', dependsOnPartIds: [], estimatedMicroUsd: 100n, assumptionHash: 'b' },
      ],
    }).reasonCode,
    'duplicate_or_empty_part_id',
  );

  const fresh = createExerciseDagState({
    jobId: 'job-guard',
    ownerId: 'owner-1',
    totalBudgetMicroUsd: 500n,
    deadlineMs: 10_000,
    parts: [
      { partId: 'p1', label: 'Part 1', dependsOnPartIds: [], estimatedMicroUsd: 200n, assumptionHash: 'h1' },
      { partId: 'p2', label: 'Part 2', dependsOnPartIds: ['p1'], estimatedMicroUsd: 200n, assumptionHash: 'h2' },
    ],
  }).state;

  // Prototype key lookup rejected cleanly
  assert.equal(
    recordDagPartCheckpoint(fresh, {
      partId: 'toString',
      outcome: 'checked_passed',
      v2ReceiptDigest: rec1,
      billedMicroUsd: 10n,
    }).reasonCode,
    'unknown_part_id',
  );
  // Downstream part cannot settle before upstream p1 passes
  assert.equal(
    recordDagPartCheckpoint(fresh, {
      partId: 'p2',
      outcome: 'checked_passed',
      v2ReceiptDigest: rec2,
      billedMicroUsd: 100n,
    }).reasonCode,
    'upstream_dependencies_not_satisfied',
  );
  // Exceeding totalBudgetMicroUsd fails closed
  assert.equal(
    recordDagPartCheckpoint(fresh, {
      partId: 'p1',
      outcome: 'checked_passed',
      v2ReceiptDigest: rec1,
      billedMicroUsd: 600n,
    }).reasonCode,
    'budget_cap_exceeded',
  );
  // Cancelled DAG rejects checkpoints and never publishes wholeSolutionVerified
  const cancelledState = { ...fresh, cancelled: true };
  assert.equal(
    recordDagPartCheckpoint(cancelledState, {
      partId: 'p1',
      outcome: 'checked_passed',
      v2ReceiptDigest: rec1,
      billedMicroUsd: 100n,
    }).reasonCode,
    'job_cancelled',
  );
  assert.equal(summarizeExerciseDagPublication({ ...state, cancelled: true }).wholeSolutionVerified, false);
});
