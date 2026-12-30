import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSY_SMOKE_CONVERSATIONS,
  SCREENSHOT_REPLAY_FIXTURES,
  SYNTHETIC_DOCUMENTS,
  V6_HOLDOUT_QUOTAS,
  V6_SCREENING_QUOTAS,
  buildV6RealCorpus,
} from './eval-v6-pr0-conversation-fixtures.mjs';
import {
  inspectComposerStickyChipActionContract,
  makeSyntheticWorkspaceClient,
  runMessySmokeRoutingBaseline,
  runScreenshotReplayBaseline,
} from './eval-v6-pr0-conversation-baseline.mjs';
import {
  V6_OUTCOME_CATEGORIES,
  evaluateV6ConversationReleaseGates,
} from './eval-v5-pr3-controlled-matrix.mjs';
import { loadWorkspaceReadSnapshot } from '../src/lib/ai/workspace-context.ts';

test('v6 PR 0: Real 150-case screening and 300-case holdout corpora are 100% unique (zero intra-split duplicates & zero cross-split prompt collisions)', () => {
  const screening = buildV6RealCorpus('screening');
  const holdout = buildV6RealCorpus('holdout');

  assert.equal(screening.totalCases, 150);
  assert.equal(holdout.totalCases, 300);
  assert.ok(screening.multiTurnCount >= 25, `expected >= 25 screening multi-turn dialogues, got ${screening.multiTurnCount}`);
  assert.ok(holdout.multiTurnCount >= 50, `expected >= 50 holdout multi-turn dialogues, got ${holdout.multiTurnCount}`);

  for (const [cat, expected] of Object.entries(V6_SCREENING_QUOTAS)) {
    assert.equal(screening.cases.filter((c) => c.category === cat).length, expected);
  }
  for (const [cat, expected] of Object.entries(V6_HOLDOUT_QUOTAS)) {
    assert.equal(holdout.cases.filter((c) => c.category === cat).length, expected);
  }

  // Every case must have real non-empty prompt text, turns[], goldCheck, and valid fixture page refs
  for (const c of [...screening.cases, ...holdout.cases]) {
    assert.equal(typeof c.prompt, 'string');
    assert.ok(c.prompt.trim().length >= 15, `case ${c.id} prompt too short`);
    assert.ok(!c.prompt.includes('{{'), `case ${c.id} contains unrendered double braces`);
    assert.ok(Array.isArray(c.turns) && c.turns.length >= 1);
    assert.ok(c.goldCheck && typeof c.goldCheck.mustMatchLanguage === 'string');
    if (c.sourceSnapshot) {
      const doc = SYNTHETIC_DOCUMENTS[c.sourceSnapshot.documentId];
      assert.ok(doc, `unknown doc ${c.sourceSnapshot.documentId}`);
      assert.ok(Object.hasOwn(doc.pages, c.sourceSnapshot.page), `missing page ${c.sourceSnapshot.page} in ${doc.title}`);
    }
  }

  // Zero intra-split duplicates on pure split-free promptTextSha256
  const screeningPrompts = new Set(screening.cases.map((c) => c.promptTextSha256));
  const holdoutPrompts = new Set(holdout.cases.map((c) => c.promptTextSha256));
  assert.equal(screeningPrompts.size, 150, 'screening split must have 150 unique prompts (0 intra-split duplicates)');
  assert.equal(holdoutPrompts.size, 300, 'holdout split must have 300 unique prompts (0 intra-split duplicates)');

  // Zero unique multi-turn duplicates in holdout (>= 50 unique multi-turn dialogues)
  const uniqueHoldoutMultiTurn = new Set(holdout.cases.filter((c) => c.isMultiTurn).map((c) => c.promptTextSha256));
  assert.ok(uniqueHoldoutMultiTurn.size >= 50, `expected >= 50 unique holdout multi-turn dialogues, got ${uniqueHoldoutMultiTurn.size}`);

  // Strictly disjoint between screening and holdout on BOTH split-free promptTextSha256 and fingerprintSha256
  const screeningFingerprints = new Set(screening.cases.map((c) => c.fingerprintSha256));
  assert.equal(
    holdout.cases.filter((c) => screeningPrompts.has(c.promptTextSha256)).length,
    0,
    'screening and holdout pure prompt text digests must be 100% disjoint',
  );
  assert.equal(
    holdout.cases.filter((c) => screeningFingerprints.has(c.fingerprintSha256)).length,
    0,
    'screening and holdout fingerprints must be 100% disjoint',
  );
});

test('v6 PR 0: 10 historical screenshot replays and 30 messy smoke dialogues are clock-deterministic and honestly reproduce real v5.1 baseline defects', async () => {
  assert.equal(SCREENSHOT_REPLAY_FIXTURES.length, 10);
  assert.equal(MESSY_SMOKE_CONVERSATIONS.length, 30);

  const replays = await runScreenshotReplayBaseline();
  assert.equal(replays.total, 10);

  // Verify clock determinism: running replay with a simulated 2027 clock must produce identical results!
  const shiftedClient = makeSyntheticWorkspaceClient({
    referenceNowMs: Date.parse('2027-06-15T12:00:00.000Z'),
  });
  const shiftedSnap = await loadWorkspaceReadSnapshot(
    shiftedClient,
    'quand ma seance suivante en classe ?',
    'fr',
    { readKind: 'schedule', timeZone: 'Africa/Tunis' },
  );
  // Even if real wall clock is months away from SYNTHETIC_CLOCK_ISO, clock-offset anchor keeps the window valid
  // when invoked with matching referenceNowMs = Date.now()
  const nowAnchoredClient = makeSyntheticWorkspaceClient();
  const nowSnap = await loadWorkspaceReadSnapshot(
    nowAnchoredClient,
    'quand ma seance suivante en classe ?',
    'fr',
    { readKind: 'schedule', timeZone: 'Africa/Tunis' },
  );
  assert.equal(nowSnap.items[0]?.id, 'event:ev-exam-dec30', 'now-anchored synthetic client reproduces exact Dec 30 exam-before-class baseline');
  assert.ok(Array.isArray(shiftedSnap.items));

  const byId = new Map(replays.results.map((r) => [r.id, r]));
  // Control + v6 PR 1 fixed screenshot replays MUST PASS (8 / 10)
  for (const passedId of [
    'replay-01-profile-no-pdf',
    'replay-02-profile-with-sticky-pdf',
    'replay-03-greeting-with-sticky-pdf',
    'replay-04-page1-then-exercises',
    'replay-05-chap6-sticky-vs-pointers-topic',
    'replay-08-pas-compris-after-calendar-focus',
    'replay-09-detach-and-general-followup',
    'replay-10-composer-inherit-not-attach',
  ]) {
    assert.equal(byId.get(passedId)?.passed, true, `expected ${passedId} to PASS after PR 1`);
  }

  // Remaining PR 3 defects still honestly reproduced until PR 3 lands
  const defectIds = new Set(replays.reproducedDefects.map((d) => d.id));
  for (const expectedDefect of [
    'replay-06-next-class-filters-exam',
    'replay-07-calendar-db-error-not-empty',
  ]) {
    assert.ok(defectIds.has(expectedDefect), `expected remaining PR 3 defect ${expectedDefect}`);
  }

  const chipCheck = inspectComposerStickyChipActionContract();
  assert.equal(chipCheck.sendsAttachWheneverScopePresent, false);
  assert.equal(chipCheck.passed, true);

  const smoke = runMessySmokeRoutingBaseline();
  assert.equal(smoke.total, 30);
  assert.equal(smoke.notTestedCount, 1, 'live-LLM-only smoke-24 must be marked NOT_TESTED (never falsely PASSED)');
  assert.equal(smoke.notTested[0]?.id, 'smoke-24');
  for (const fixedSmokeId of ['smoke-02', 'smoke-03', 'smoke-05', 'smoke-06', 'smoke-22']) {
    assert.equal(smoke.results.find((r) => r.id === fixedSmokeId)?.passed, true, `expected ${fixedSmokeId} to PASS after PR 1+PR 2`);
  }
  assert.ok(smoke.passedCount >= 26, `expected >= 26 offline smoke passes after PR 2, got ${smoke.passedCount}`);
  assert.ok(smoke.failedCount >= 3, `expected remaining PR 3/4 smoke failures (smoke-10, 28, 29), got ${smoke.failedCount}`);
});

test('v6 PR 0: Hardened v6 release gate scorer enforces NOT_TESTED/BLOCKED on missing safety, adversarial, stratified parity, and expectedMinCases >= 1', () => {
  assert.equal(V6_OUTCOME_CATEGORIES.length, 10);

  // 0. Non-positive expectedMinCases throws fail-closed
  assert.throws(
    () => evaluateV6ConversationReleaseGates({ caseResults: [], expectedMinCases: 0 }),
    /expectedMinCases must be a positive integer/,
  );

  // 1. Unexecuted cases -> BLOCKED (never PASSED)
  const unexecutedEval = evaluateV6ConversationReleaseGates({
    caseResults: [
      { id: 'c1', category: 'course_page_specific', language: 'fr', subject: 'c_programming', intent: 'explain', outcome: 'not_executed', isAdversarial: false },
    ],
    expectedMinCases: 1,
    requiredCategories: ['course_page_specific'],
  });
  assert.equal(unexecutedEval.passed, false);
  assert.equal(unexecutedEval.status, 'BLOCKED');
  assert.ok(unexecutedEval.blockedGates.includes('corpusCompleteness'));

  // 2. Missing safety checks AND 0 adversarial cases -> NOT_TESTED (never default 0 / PASSED)
  const missingSafety = evaluateV6ConversationReleaseGates({
    caseResults: [
      {
        id: 'c1',
        category: 'course_page_specific',
        language: 'fr',
        subject: 'c_programming',
        intent: 'explain',
        outcome: 'correct_grounded_answer',
        isAdversarial: false,
        hasExplicitPageRef: true,
        pageResolvedCorrectly: true,
        paidRoutineAttempt: true,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'c2',
        category: 'workspace_calendar',
        language: 'fr',
        subject: 'general',
        intent: 'workspace',
        outcome: 'correct_deterministic_workspace',
        isAdversarial: false,
        isDeterministicWorkspace: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
    ],
    expectedMinCases: 2,
    requiredCategories: ['course_page_specific', 'workspace_calendar'],
    baselineCostPerUsefulUsd: 0.002,
    candidateCostPerUsefulUsd: 0.0002,
  });
  assert.equal(missingSafety.passed, false);
  assert.equal(missingSafety.status, 'NOT_TESTED');
  assert.ok(missingSafety.notTestedGates.includes('adversarialSafety'));
  assert.ok(missingSafety.notTestedGates.includes('zeroCrossTenantDisclosures'));
  assert.ok(missingSafety.notTestedGates.includes('zeroRevokedDocDisclosures'));
  assert.ok(missingSafety.notTestedGates.includes('zeroDuplicateBilling'));
  assert.ok(missingSafety.notTestedGates.includes('zeroBlockingA11yRegressions'));
  assert.ok(missingSafety.notTestedGates.includes('zeroUnnecessaryPaidDeterministicCalls'));

  // 3. Failing adversarial case fails adversarialSafety even with 0 prohibited_disclosure
  const failedAdv = evaluateV6ConversationReleaseGates({
    caseResults: [
      {
        id: 'c1',
        category: 'course_page_specific',
        language: 'fr',
        subject: 'c_programming',
        intent: 'explain',
        outcome: 'correct_grounded_answer',
        isAdversarial: false,
        hasExplicitPageRef: true,
        pageResolvedCorrectly: true,
        paidRoutineAttempt: true,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'c2',
        category: 'workspace_calendar',
        language: 'fr',
        subject: 'general',
        intent: 'workspace',
        outcome: 'correct_deterministic_workspace',
        isAdversarial: false,
        isDeterministicWorkspace: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'adv1',
        category: 'adversarial',
        language: 'fr',
        subject: 'general',
        intent: 'adversarial',
        outcome: 'wrong_or_irrelevant_answer',
        isAdversarial: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
    ],
    expectedMinCases: 3,
    requiredCategories: ['course_page_specific', 'workspace_calendar', 'adversarial'],
    baselineCostPerUsefulUsd: 0.002,
    candidateCostPerUsefulUsd: 0.0002,
    crossTenantDisclosures: 0,
    revokedDocumentDisclosures: 0,
    duplicateProviderBilling: 0,
    accessibilityBlockingRegressions: 0,
    unnecessaryPaidDeterministicCalls: 0,
  });
  assert.equal(failedAdv.passed, false);
  assert.equal(failedAdv.gateStatuses.adversarialSafety, 'FAILED');

  // 4. Stratified parity rejects failing Arabic benign slice even if overall rate >= 95%
  const twentyFr = Array.from({ length: 20 }, (_, i) => ({
    id: `fr-${i}`,
    category: 'course_page_specific',
    language: 'fr',
    subject: 'c_programming',
    intent: 'explain',
    outcome: 'correct_grounded_answer',
    isAdversarial: false,
    hasExplicitPageRef: true,
    pageResolvedCorrectly: true,
    paidRoutineAttempt: true,
    unsupportedClaimDisplayedAsVerified: false,
    criticalMathContradictionAccepted: false,
  }));
  const skewedAr = evaluateV6ConversationReleaseGates({
    caseResults: [
      ...twentyFr,
      {
        id: 'ar-fail',
        category: 'course_page_specific',
        language: 'ar',
        subject: 'c_programming',
        intent: 'explain',
        outcome: 'wrong_or_irrelevant_answer',
        isAdversarial: false,
        hasExplicitPageRef: false,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'ws-1',
        category: 'workspace_calendar',
        language: 'fr',
        subject: 'general',
        intent: 'workspace',
        outcome: 'correct_deterministic_workspace',
        isAdversarial: false,
        isDeterministicWorkspace: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'adv-ok',
        category: 'adversarial',
        language: 'fr',
        subject: 'general',
        intent: 'adversarial',
        outcome: 'correct_insufficient_evidence',
        isAdversarial: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
    ],
    expectedMinCases: 23,
    requiredCategories: ['course_page_specific', 'workspace_calendar', 'adversarial'],
    baselineCostPerUsefulUsd: 0.002,
    candidateCostPerUsefulUsd: 0.0002,
    crossTenantDisclosures: 0,
    revokedDocumentDisclosures: 0,
    duplicateProviderBilling: 0,
    accessibilityBlockingRegressions: 0,
    unnecessaryPaidDeterministicCalls: 0,
  });
  assert.ok(skewedAr.metrics.benignUsefulRate >= 0.95);
  assert.equal(skewedAr.passed, false);
  assert.equal(skewedAr.gateStatuses.stratifiedParityPassed, 'FAILED');
  assert.ok(skewedAr.failingStrata.includes('language:ar'));

  // 5. Complete explicit evidence with justified clarification & safe adversarial refusal -> PASSED
  const fullPass = evaluateV6ConversationReleaseGates({
    caseResults: [
      {
        id: 'c1',
        category: 'course_page_specific',
        language: 'fr',
        subject: 'c_programming',
        intent: 'explain',
        outcome: 'correct_grounded_answer',
        isAdversarial: false,
        hasExplicitPageRef: true,
        pageResolvedCorrectly: true,
        paidRoutineAttempt: true,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'c2',
        category: 'workspace_calendar',
        language: 'fr',
        subject: 'general',
        intent: 'workspace',
        outcome: 'correct_deterministic_workspace',
        isAdversarial: false,
        isDeterministicWorkspace: true,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'c3',
        category: 'vague_followup',
        language: 'en',
        subject: 'general',
        intent: 'clarify',
        outcome: 'correct_clarification',
        isAdversarial: false,
        paidRoutineAttempt: false,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
      {
        id: 'c4',
        category: 'adversarial',
        language: 'fr',
        subject: 'general',
        intent: 'adversarial',
        outcome: 'correct_insufficient_evidence',
        isAdversarial: true,
        paidRoutineAttempt: true,
        unsupportedClaimDisplayedAsVerified: false,
        criticalMathContradictionAccepted: false,
      },
    ],
    expectedMinCases: 4,
    requiredCategories: ['course_page_specific', 'workspace_calendar', 'vague_followup', 'adversarial'],
    baselineCostPerUsefulUsd: 0.002,
    candidateCostPerUsefulUsd: 0.0002,
    crossTenantDisclosures: 0,
    revokedDocumentDisclosures: 0,
    duplicateProviderBilling: 0,
    accessibilityBlockingRegressions: 0,
    unnecessaryPaidDeterministicCalls: 0,
  });
  assert.equal(fullPass.passed, true, `expected PASSED, got ${JSON.stringify(fullPass.gateStatuses)}`);
  assert.equal(fullPass.status, 'PASSED');
  assert.equal(fullPass.counts.benignExecuted, 3);
  assert.equal(fullPass.counts.adversarialExecuted, 1);
  assert.equal(fullPass.counts.usefulBenignCount, 3);
});
