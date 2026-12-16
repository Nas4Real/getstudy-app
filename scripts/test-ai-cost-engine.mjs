import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDenominatorSummary,
  computeCompletePlanDiff,
  computeProviderFundingBreakdown,
  createAnalyticsRequestGuard,
  evaluateCompletePlanCost,
  parseExactDecimalToBigInt,
  runAllV83ReferenceEconomicsScenarios,
} from '../src/lib/ai/cost-engine.ts';

test('T4.4: exact BigInt pricing reproduces all 8/8 V8.3 §11.2 / economics_results.json scenarios to 8 decimals with zero floats', () => {
  const scenarios = runAllV83ReferenceEconomicsScenarios();
  assert.equal(scenarios.length, 8);

  const expected = [
    '2647.79819125',
    '2671.37855485',
    '2699.89355485',
    '3091.72917250',
    '4046.40770485',
    '2481.48273325',
    '21210.27009000',
    '21495.42009000',
  ];

  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(
      scenarios[i].totalUsdFormatted,
      expected[i],
      `Scenario ${i + 1} (${scenarios[i].name}) mismatch: got ${scenarios[i].totalUsdFormatted}, want ${expected[i]}`,
    );
  }

  // Exact counts parity with V8.3 economics.py
  assert.equal(scenarios[0].totalMessages, 922000n);
  assert.equal(scenarios[0].totalPages, 109500n);
  assert.equal(scenarios[0].criticCountPer100, 40612000n); // 406,120.00
  assert.equal(scenarios[0].repairCountPer100, 4271805n); // 42,718.05
  assert.equal(scenarios[0].recheckCountPer100, 0n);
  assert.equal(scenarios[1].recheckCountPer100, 4271805n); // 42,718.05 mandatory post-repair rechecks!

  // Reject NaN/Infinity/invalid decimal strings fail-closed
  assert.throws(() => parseExactDecimalToBigInt('NaN'));
  assert.throws(() => parseExactDecimalToBigInt('Infinity'));
  assert.throws(() => parseExactDecimalToBigInt('1e5'));
});

test('T4.4 (C09): complete-plan recomputation avoids overlapping single-feature savings double-counting (120 vs naive 140)', () => {
  const leaves = [
    { leafId: 'base-solver', stageKind: 'solver', microUsd: 1000n, activeWhenAllFlags: [] },
    { leafId: 'visual-evidence', stageKind: 'visual_crop', microUsd: 100n, activeWhenAllFlags: ['visual'] },
    { leafId: 'visual-rerank', stageKind: 'rerank', microUsd: 20n, activeWhenAllFlags: ['visual', 'rerank'] },
  ];

  const base = evaluateCompletePlanCost(leaves, { visual: true, rerank: true });
  assert.equal(base.totalMicroUsd, 1120n);

  const visualOffDiff = computeCompletePlanDiff(leaves, { visual: true, rerank: true }, { visual: false, rerank: true });
  const rerankOffDiff = computeCompletePlanDiff(leaves, { visual: true, rerank: true }, { visual: true, rerank: false });
  const combinedDiff = computeCompletePlanDiff(leaves, { visual: true, rerank: true }, { visual: false, rerank: false });

  assert.equal(visualOffDiff.savingsMicroUsd, 120n);
  assert.equal(rerankOffDiff.savingsMicroUsd, 20n);
  // Naive sum = 120 + 20 = 140, actual unique leaf union savings = 120 (overstatement = 20)!
  assert.equal(combinedDiff.savingsMicroUsd, 120n);
  assert.equal(visualOffDiff.savingsMicroUsd + rerankOffDiff.savingsMicroUsd - combinedDiff.savingsMicroUsd, 20n);
  assert.equal(combinedDiff.readOnlyPreview, true);
});

test('T4.4 (F70-F72): separate 5.5%/8% credit-funding fees, separate denominators, and stale-period race rejection', () => {
  const f55 = computeProviderFundingBreakdown(10_000n, 550);
  assert.equal(f55.usageMicroUsd, 10_000n);
  assert.equal(f55.fundingFeeMicroUsd, 550n);
  assert.equal(f55.totalCashOutflowMicroUsd, 10_550n);

  const f80 = computeProviderFundingBreakdown(10_000n, 800);
  assert.equal(f80.fundingFeeMicroUsd, 800n);
  assert.equal(f80.totalCashOutflowMicroUsd, 10_800n);

  // Separate offered / admitted / completed / correctOnTime / excerptFallback denominators
  const denom = buildDenominatorSummary({
    offered: 100,
    admitted: 80,
    completed: 72,
    correctOnTime: 68,
    excerptFallback: 28,
  });
  assert.equal(denom.admissionRateBps, 8000);
  assert.equal(denom.completionRateBps, 9000);
  assert.equal(denom.correctOnTimeOfOfferedBps, 6800);
  assert.equal(denom.excerptFallback, 28);
  assert.equal(denom.excerptFallbackSeparate, true);

  // Monotonic async request-generation guard prevents stale November response overwriting December
  const guard = createAnalyticsRequestGuard();
  const novGen = guard.beginRequest();
  const decGen = guard.beginRequest();
  assert.equal(guard.isCurrent(novGen), false, 'Stale November request must be rejected');
  assert.equal(guard.isCurrent(decGen), true, 'Latest December request must be accepted');
});
