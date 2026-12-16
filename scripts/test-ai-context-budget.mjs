import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateConservativeTextUnits,
  evaluateJointContextPreflight,
  revalidatePostDraftCriticBudget,
} from '../src/lib/ai/context-budget.ts';

// Exact 12 V8.3 C02_joint_context boundary cases (from historical_replay/contract_replay.py)
const V83_C02_CASES = [
  { id: 'J01', solverNeedUnits: 6000, solverCapUnits: 10000, criticFixedUnits: 3000, maxVisibleDraftUnits: 2000, visualMediaUnits: 0, criticOutputHeadroomUnits: 700, criticCapUnits: 8000, expected: true },
  { id: 'J02', solverNeedUnits: 6000, solverCapUnits: 10000, criticFixedUnits: 5000, maxVisibleDraftUnits: 3000, visualMediaUnits: 0, criticOutputHeadroomUnits: 700, criticCapUnits: 8000, expected: false },
  { id: 'J03', solverNeedUnits: 6000, solverCapUnits: 10000, criticFixedUnits: 4000, maxVisibleDraftUnits: 2000, visualMediaUnits: 1000, criticOutputHeadroomUnits: 1000, criticCapUnits: 8000, expected: true },
  { id: 'J04', solverNeedUnits: 6000, solverCapUnits: 10000, criticFixedUnits: 4000, maxVisibleDraftUnits: 2000, visualMediaUnits: 1001, criticOutputHeadroomUnits: 1000, criticCapUnits: 8000, expected: false },
  { id: 'J05', solverNeedUnits: 10001, solverCapUnits: 10000, criticFixedUnits: 2000, maxVisibleDraftUnits: 1000, visualMediaUnits: 0, criticOutputHeadroomUnits: 500, criticCapUnits: 8000, expected: false },
  { id: 'J06', solverNeedUnits: 6000, solverCapUnits: 10000, criticFixedUnits: 8001, maxVisibleDraftUnits: 1, visualMediaUnits: 0, criticOutputHeadroomUnits: 500, criticCapUnits: 8000, expected: false },
  { id: 'J07', solverNeedUnits: 4000, solverCapUnits: 8000, criticFixedUnits: 2500, maxVisibleDraftUnits: 800, visualMediaUnits: 1000, criticOutputHeadroomUnits: 500, criticCapUnits: 5000, expected: true },
  { id: 'J08', solverNeedUnits: 4000, solverCapUnits: 8000, criticFixedUnits: 2500, maxVisibleDraftUnits: 1200, visualMediaUnits: 2000, criticOutputHeadroomUnits: 500, criticCapUnits: 5000, expected: false },
  { id: 'J09', solverNeedUnits: 2000, solverCapUnits: 4000, criticFixedUnits: 2500, maxVisibleDraftUnits: 700, visualMediaUnits: 0, criticOutputHeadroomUnits: 900, criticCapUnits: 4000, expected: false },
  { id: 'J10', solverNeedUnits: 2000, solverCapUnits: 4000, criticFixedUnits: 2400, maxVisibleDraftUnits: 700, visualMediaUnits: 0, criticOutputHeadroomUnits: 900, criticCapUnits: 4000, expected: true },
  { id: 'J11', solverNeedUnits: 2000, solverCapUnits: 4000, criticFixedUnits: 2400, maxVisibleDraftUnits: 700, visualMediaUnits: 1, criticOutputHeadroomUnits: 900, criticCapUnits: 4000, expected: false },
  { id: 'J12', solverNeedUnits: 2000, solverCapUnits: 4000, criticFixedUnits: 400, maxVisibleDraftUnits: 400, visualMediaUnits: 0, criticOutputHeadroomUnits: 400, criticCapUnits: 1600, expected: true },
];

test('evaluateJointContextPreflight matches all 12/12 V8.3 C02_joint_context boundary cases', () => {
  for (const c of V83_C02_CASES) {
    const res = evaluateJointContextPreflight(c);
    assert.equal(res.ok, c.expected, `case ${c.id} expected ok=${c.expected}, got ${JSON.stringify(res)}`);
    assert.equal(res.silentTruncationForbidden, true);
    if (!res.ok) {
      assert.equal(res.action, 'narrow_scope_or_abstain');
      assert.ok(res.overflowUnits > 0, `case ${c.id} must report positive overflowUnits`);
    }
  }

  // Specific failure codes for each boundary class
  const solverOverflow = evaluateJointContextPreflight(V83_C02_CASES[4]); // J05
  assert.equal(solverOverflow.ok, false);
  assert.equal(solverOverflow.code, 'solver_context_exceeded');

  const fixedOverflow = evaluateJointContextPreflight(V83_C02_CASES[5]); // J06
  assert.equal(fixedOverflow.ok, false);
  assert.equal(fixedOverflow.code, 'critic_fixed_context_exceeded');

  const jointOverflow = evaluateJointContextPreflight(V83_C02_CASES[1]); // J02
  assert.equal(jointOverflow.ok, false);
  assert.equal(jointOverflow.code, 'checker_context_exceeded');
  assert.equal(jointOverflow.overflowUnits, 700);
});

test('evaluateJointContextPreflight enforces visual media caps, serialization overhead, and invalid input fail-closed', () => {
  const mediaOverflow = evaluateJointContextPreflight({
    solverNeedUnits: 2000,
    solverCapUnits: 8000,
    criticFixedUnits: 1000,
    maxVisibleDraftUnits: 500,
    visualMediaUnits: 3000,
    criticOutputHeadroomUnits: 500,
    criticCapUnits: 8000,
    maxVisualMediaUnits: 2048,
  });
  assert.equal(mediaOverflow.ok, false);
  assert.equal(mediaOverflow.code, 'visual_media_budget_exceeded');
  assert.equal(mediaOverflow.overflowUnits, 952);

  const overheadOverflow = evaluateJointContextPreflight({
    solverNeedUnits: 2000,
    solverCapUnits: 8000,
    criticFixedUnits: 2400,
    maxVisibleDraftUnits: 700,
    visualMediaUnits: 0,
    criticOutputHeadroomUnits: 900,
    serializationOverheadUnits: 1,
    criticCapUnits: 4000,
  });
  assert.equal(overheadOverflow.ok, false);
  assert.equal(overheadOverflow.code, 'checker_context_exceeded');
  assert.equal(overheadOverflow.overflowUnits, 1);

  for (const bad of [
    { solverNeedUnits: -1, solverCapUnits: 1000, criticFixedUnits: 100, maxVisibleDraftUnits: 100, visualMediaUnits: 0, criticOutputHeadroomUnits: 100, criticCapUnits: 1000 },
    { solverNeedUnits: 100, solverCapUnits: 0, criticFixedUnits: 100, maxVisibleDraftUnits: 100, visualMediaUnits: 0, criticOutputHeadroomUnits: 100, criticCapUnits: 1000 },
    { solverNeedUnits: 100, solverCapUnits: 1000, criticFixedUnits: Number.NaN, maxVisibleDraftUnits: 100, visualMediaUnits: 0, criticOutputHeadroomUnits: 100, criticCapUnits: 1000 },
    { solverNeedUnits: 100, solverCapUnits: 1000, criticFixedUnits: Number.MAX_SAFE_INTEGER, maxVisibleDraftUnits: 10, visualMediaUnits: 0, criticOutputHeadroomUnits: 10, criticCapUnits: Number.MAX_SAFE_INTEGER },
  ]) {
    const res = evaluateJointContextPreflight(bad);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid_budget_input');
    assert.equal(res.action, 'reject_invalid');
  }
});

test('revalidatePostDraftCriticBudget rejects oversized serialized drafts without silent truncation', () => {
  const baseInput = {
    criticSystemInstructions: 'Verify every scientific obligation against original evidence.',
    originalQuestion: "Résoudre l'équation différentielle y' = -y avec y(0) = 2.",
    mandatoryEvidenceTexts: [
      "Cours Chapitre 3 p. 12 : L'équation y' = -y admet y(t) = C exp(-t).",
      'Condition initiale donnée : y(0) = 2 donc C = 2.',
    ],
    assumptionsText: 'Domaine réel t ∈ R.',
    toolReceiptsText: '{"sympy_residual":0}',
    visibleDraftText: 'On obtient y(t) = 2 exp(-t) pour tout t réel.',
    visualMediaUnits: 512,
    criticOutputHeadroomUnits: 400,
    criticCapUnits: 2000,
  };

  const okRes = revalidatePostDraftCriticBudget(baseInput);
  assert.equal(okRes.ok, true);
  assert.ok(okRes.textUnits > 0);
  assert.equal(okRes.totalCriticUnits, okRes.textUnits + 512 + 400);
  assert.equal(okRes.headroomUnits, 2000 - okRes.totalCriticUnits);

  // Post-draft verbosity bloat causes serialized payload to exceed critic cap -> fail closed
  const bloated = revalidatePostDraftCriticBudget({
    ...baseInput,
    visibleDraftText: 'Étape détaillée de démonstration mathématique. '.repeat(250),
  });
  assert.equal(bloated.ok, false);
  assert.equal(bloated.code, 'checker_context_exceeded');
  assert.equal(bloated.action, 'narrow_scope_or_abstain');
  assert.equal(bloated.silentTruncationForbidden, true);
  assert.ok(bloated.overflowUnits > 0);

  // Visual media cap overflow on post-draft check
  const visualBloat = revalidatePostDraftCriticBudget({
    ...baseInput,
    visualMediaUnits: 2500,
    maxVisualMediaUnits: 1500,
    criticCapUnits: 10000,
  });
  assert.equal(visualBloat.ok, false);
  assert.equal(visualBloat.code, 'visual_media_budget_exceeded');

  // Conservative estimator handles UTF-8 math/Arabic/French deterministically
  assert.ok(estimateConservativeTextUnits('∫ f(x) dx = ∑ a_n — الطاقة') >= 10);
});
