import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_FIXTURES_DIR,
  ExperimentBudgetGuard,
  evaluatePairedDecision,
  loadPilotDataset,
  runSciencePilot,
} from './eval-science-pilot.mjs';

test('loadPilotDataset cryptographically verifies manifest digests, 8 cases, local-only rights, and zero gold leakage', () => {
  const ds = loadPilotDataset(DEFAULT_FIXTURES_DIR);
  assert.equal(ds.cases.length, 8);
  assert.deepEqual(
    ds.cases.map((c) => c.caseId),
    [
      'science-pilot/P01',
      'science-pilot/P02',
      'science-pilot/P03',
      'science-pilot/P04',
      'science-pilot/P05',
      'science-pilot/P06',
      'science-pilot/P07',
      'science-pilot/P08',
    ],
  );
  for (const c of ds.cases) {
    assert.equal(c.rights.local, true);
    assert.equal(c.rights.external, false);
    assert.equal(c.rights.approval_ref, null);
    assert.ok(ds.goldById.has(c.caseId));
  }

  // Tampering with cases.jsonl fails closed on SHA-256 verification
  const tmp = mkdtempSync(join(tmpdir(), 'science-pilot-tamper-'));
  try {
    copyFileSync(join(DEFAULT_FIXTURES_DIR, 'manifest.json'), join(tmp, 'manifest.json'));
    copyFileSync(join(DEFAULT_FIXTURES_DIR, 'gold.jsonl'), join(tmp, 'gold.jsonl'));
    writeFileSync(join(tmp, 'cases.jsonl'), '{"tampered":true}\n', 'utf8');
    assert.throws(() => loadPilotDataset(tmp), /SHA-256 mismatch/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('runSciencePilot executes Arms D/A/B/C deterministically at $0 spend with gold_leakage=0 and oracle vs discovery separation', () => {
  const run1 = runSciencePilot();
  const run2 = runSciencePilot();

  // Byte-identical reproducible JSONL output across repeated runs
  assert.equal(run1.jsonl, run2.jsonl);
  assert.equal(run1.jsonlSha256, run2.jsonlSha256);
  assert.equal(run1.goldLeakageCount, 0);
  assert.equal(run1.records.length, 64); // 8 cases x 4 arms x 2 retrieval modes
  assert.equal(run1.budgetSnapshot.settledMicroUsd, '0');
  assert.equal(run1.budgetSnapshot.totalExposureMicroUsd, '0');
  assert.equal(run1.budgetSnapshot.syntheticMockOnly, true);

  // Every synthetic mock record & receipt is explicitly labeled syntheticMock: true
  assert.ok(run1.records.every((r) => r.syntheticMock === true && r.receipt.syntheticMock === true));

  // Distinguishes oracle_page vs end_to_end_discovery explicitly
  const p04OracleC = run1.records.find(
    (r) => r.caseId === 'science-pilot/P04' && r.arm === 'C' && r.retrievalMode === 'oracle_page',
  );
  const p04DiscoveryC = run1.records.find(
    (r) => r.caseId === 'science-pilot/P04' && r.arm === 'C' && r.retrievalMode === 'end_to_end_discovery',
  );
  assert.equal(p04OracleC?.overallPass, true);
  assert.equal(p04DiscoveryC?.overallPass, false);
  assert.equal(p04DiscoveryC?.failureBucket, 'retrieval_miss');

  // Bottleneck diagnosis isolates extraction (P02, P03 -> direct visual candidate) and retrieval (P04 discovery)
  const p02Diag = run1.diagnoses.find((d) => d.caseId === 'science-pilot/P02' && d.retrievalMode === 'oracle_page');
  const p03Diag = run1.diagnoses.find((d) => d.caseId === 'science-pilot/P03' && d.retrievalMode === 'oracle_page');
  const p04DiscDiag = run1.diagnoses.find((d) => d.caseId === 'science-pilot/P04' && d.retrievalMode === 'end_to_end_discovery');
  assert.equal(p02Diag?.diagnosis, 'extraction_bottleneck_direct_visual_candidate');
  assert.equal(p03Diag?.diagnosis, 'extraction_bottleneck_direct_visual_candidate');
  assert.equal(p04DiscDiag?.diagnosis, 'retrieval_bottleneck');

  // Paired decisions: Arm A improves over Arm B (KEEP); Arm C regresses vs Arm B on discovery P04 (REJECT); self-pair is INCONCLUSIVE
  assert.equal(run1.pairedAvsB.decision, 'KEEP');
  assert.equal(run1.pairedCvsB.decision, 'REJECT');
  const selfPair = evaluatePairedDecision(
    run1.records.filter((r) => r.arm === 'A'),
    run1.records.filter((r) => r.arm === 'A'),
  );
  assert.equal(selfPair.decision, 'INCONCLUSIVE');

  // Blocks external execution on synthetic local fixtures lacking rights.external + approval_ref
  assert.throws(
    () => runSciencePilot({ allowExternalApproved: true, maxBudgetMicroUsd: 30_000_000n }),
    /External execution blocked/,
  );

  // Markdown report preserves statistical boundary notice (30/30 smoke != <=1% proof)
  assert.match(run1.markdownReport, /~9\.5%/);
  assert.match(run1.markdownReport, /299/);
  assert.match(run1.markdownReport, /NO_GO/);
});

test('ExperimentBudgetGuard enforces standalone Phase 0B whole-experiment spend cap and retains uncertain exposure (C06)', () => {
  // Offline guard blocks any non-zero or real external spend at BOTH reserve() and settle()
  const offline = new ExperimentBudgetGuard({ maxBudgetMicroUsd: 50_000_000n, syntheticMockOnly: true });
  assert.equal(
    offline.reserve({ attemptId: 'ext-1', proposedMicroUsd: 100n, isRealExternalCall: true }).error,
    'external_spend_blocked_in_offline_mode',
  );
  assert.equal(offline.reserve({ attemptId: 'mock-0', proposedMicroUsd: 0n, isRealExternalCall: false }).ok, true);
  assert.equal(
    offline.settle({ attemptId: 'mock-0', receiptId: 'r-bad', outcome: 'settled', actualMicroUsd: 1n }).error,
    'external_spend_blocked_in_offline_mode',
  );

  // Research guard ($40 cap = 40_000_000 micro-USD) enforces settled + pending + uncertain + proposed <= cap
  const guard = new ExperimentBudgetGuard({ maxBudgetMicroUsd: 10n, syntheticMockOnly: false });
  assert.equal(guard.reserve({ attemptId: 'a1', proposedMicroUsd: 2n, isRealExternalCall: true }).ok, true);
  assert.equal(
    guard.settle({ attemptId: 'a1', receiptId: 'r1', outcome: 'settled', actualMicroUsd: 2n }).ok,
    true,
  );
  // Duplicate receipt ID rejected
  assert.equal(guard.reserve({ attemptId: 'a2', proposedMicroUsd: 3n, isRealExternalCall: true }).ok, true);
  assert.equal(
    guard.settle({ attemptId: 'a2', receiptId: 'r1', outcome: 'settled', actualMicroUsd: 3n }).error,
    'duplicate_receipt_id',
  );
  // Uncertain outcome retains reserved 3n exposure (settled 2 + uncertain 3 = 5)
  assert.equal(
    guard.settle({ attemptId: 'a2', receiptId: null, outcome: 'uncertain', actualMicroUsd: 0n }).ok,
    true,
  );
  assert.equal(guard.getTotalExposureMicroUsd(), 5n);
  // Pending reservation of 4n fits (5 + 4 = 9 <= 10), next 2n exceeds cap (9 + 2 = 11 > 10)
  assert.equal(guard.reserve({ attemptId: 'a3', proposedMicroUsd: 4n, isRealExternalCall: true }).ok, true);
  const denied = guard.reserve({ attemptId: 'a4', proposedMicroUsd: 2n, isRealExternalCall: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'experiment_budget_exceeded');
  // Releasing failed_unbilled frees its hold cleanly
  assert.equal(
    guard.settle({ attemptId: 'a3', receiptId: null, outcome: 'failed_unbilled', actualMicroUsd: 0n }).ok,
    true,
  );
  assert.equal(guard.getTotalExposureMicroUsd(), 5n);
  assert.equal(guard.reserve({ attemptId: 'a5', proposedMicroUsd: 5n, isRealExternalCall: true }).ok, true);
});
