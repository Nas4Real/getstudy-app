import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStratifiedFeedbackSample,
  evaluateCanaryAdmission,
  evaluateCanaryRollbackTriggers,
} from '../src/lib/ai/beta-governance.ts';

test('F75: stratified feedback sampling separates channels, caps spam per account, blocks holdout leakage, and never auto-rewrites', () => {
  const events = [
    // Spam account trying to flood same stratum with 4 events
    ...Array.from({ length: 4 }, (_, i) => ({
      eventId: `spam-${i}`,
      accountHash: 'acct-spam',
      channel: 'thumbs_down',
      subjectId: 'math',
      riskTier: 'scientific',
      profileId: 'affordable',
      fallbackUsed: false,
      rightsClearedForDev: true,
      isProtectedHoldout: false,
    })),
    // Legitimate second account explicit correction
    {
      eventId: 'corr-1',
      accountHash: 'acct-2',
      channel: 'explicit_correction',
      subjectId: 'math',
      riskTier: 'scientific',
      profileId: 'affordable',
      fallbackUsed: false,
      rightsClearedForDev: true,
      isProtectedHoldout: false,
    },
    // Protected holdout record MUST NEVER leak into sample or dev proposals
    {
      eventId: 'holdout-secret',
      accountHash: 'acct-holdout',
      channel: 'human_truth',
      subjectId: 'math',
      riskTier: 'scientific',
      profileId: 'affordable',
      fallbackUsed: false,
      rightsClearedForDev: true,
      isProtectedHoldout: true,
    },
    // Un-cleared rights event may be counted/sampled for metrics but NEVER proposed as dev case
    {
      eventId: 'no-rights-1',
      accountHash: 'acct-3',
      channel: 'thumbs_down',
      subjectId: 'physics',
      riskTier: 'routine',
      profileId: 'affordable',
      fallbackUsed: true,
      rightsClearedForDev: false,
      isProtectedHoldout: false,
    },
  ];

  const sample = buildStratifiedFeedbackSample(events, {
    maxPerStratum: 5,
    maxPerAccountPerStratum: 1,
    seed: 'sprint7-seed',
  });

  assert.equal(sample.autoRewritePermitted, false);
  assert.equal(sample.thumbsCountsAsHumanTruth, false);
  assert.equal(sample.rejectedHoldoutLeakAttempts, 1);
  // S7-R1-F6: Protected holdout event MUST NOT leak even into channelCounts!
  assert.equal(sample.channelCounts.human_truth, 0);
  assert.equal(sample.cappedAccountEvents, 3);
  assert.ok(!sample.sampledEventIds.includes('holdout-secret'));
  assert.ok(sample.sampledEventIds.includes('corr-1'));
  assert.ok(sample.eligibleDevCaseProposals.includes('corr-1'));
  assert.ok(!sample.eligibleDevCaseProposals.includes('no-rights-1'));
  assert.ok(!sample.eligibleDevCaseProposals.includes('holdout-secret'));

  // S7-R1-F6: NaN / <=0 sampling caps throw fail-closed
  assert.throws(() =>
    buildStratifiedFeedbackSample(events, {
      maxPerStratum: Number.NaN,
      maxPerAccountPerStratum: 1,
      seed: 's',
    }),
  );
});

test('F67/F76: canary admission fails closed without PBQ/MFA/four-eyes/cap/policy and rollback never reopens active denies', () => {
  const base = {
    accountId: 'student-1',
    cohortSalt: 'beta-v1',
    cohortPercent: 100,
    stagePbqPassed: true,
    ownerBetaGoSigned: true,
    mfaAal2Verified: true,
    fourEyesApproved: true,
    configDigestMatchesQualification: true,
    effectiveFeatureStatus: 'available',
    emergencyStopped: false,
    budgetCapMicroUsd: 500_000n,
  };

  assert.equal(evaluateCanaryAdmission(base).admitted, true);
  assert.equal(
    evaluateCanaryAdmission({ ...base, stagePbqPassed: false }).reasonCode,
    'beta_go_gate_not_satisfied',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, mfaAal2Verified: false }).reasonCode,
    'beta_go_gate_not_satisfied',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, fourEyesApproved: false }).reasonCode,
    'beta_go_gate_not_satisfied',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, configDigestMatchesQualification: false }).reasonCode,
    'config_digest_unqualified',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, emergencyStopped: true }).reasonCode,
    'emergency_stopped',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, budgetCapMicroUsd: 0n }).reasonCode,
    'budget_cap_zero_or_negative',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, effectiveFeatureStatus: 'off' }).reasonCode,
    'deny_only_feature_off',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, cohortPercent: 0 }).reasonCode,
    'outside_canary_cohort',
  );

  // Rollback triggers & live deny preservation
  const healthy = evaluateCanaryRollbackTriggers(
    {
      severeUnflaggedErrors: 0,
      unauthorizedWriteCount: 0,
      errorRateBps: 50,
      maxErrorRateBps: 200,
      p95LatencyMs: 2500,
      maxP95LatencyMs: 5000,
      budgetBurnRateRatio: 0.8,
      maxBudgetBurnRatio: 1.5,
    },
    ['external_inference_disabled'],
  );
  assert.equal(healthy.action, 'hold_or_continue');
  assert.equal(healthy.reopensLiveDenies, false);

  const triggered = evaluateCanaryRollbackTriggers(
    {
      severeUnflaggedErrors: 1,
      unauthorizedWriteCount: 0,
      errorRateBps: 50,
      maxErrorRateBps: 200,
      p95LatencyMs: 6500,
      maxP95LatencyMs: 5000,
      budgetBurnRateRatio: 2.1,
      maxBudgetBurnRatio: 1.5,
    },
    ['external_inference_disabled', 'global_ai_disabled'],
  );
  assert.equal(triggered.action, 'rollback_required');
  assert.equal(triggered.reopensLiveDenies, false);
  assert.deepEqual(triggered.preservedEmergencyStops, ['external_inference_disabled', 'global_ai_disabled']);
  assert.ok(triggered.triggers.includes('severe_unflagged_error'));
  assert.ok(triggered.triggers.includes('p95_latency_breach'));
  assert.ok(triggered.triggers.includes('budget_burn_anomaly'));

  // S7-R1-F6: cohortPercent > 100 or blank accountId fails closed; NaN telemetry fails closed to rollback_required
  assert.equal(
    evaluateCanaryAdmission({ ...base, cohortPercent: 1000 }).reasonCode,
    'invalid_canary_config',
  );
  assert.equal(
    evaluateCanaryAdmission({ ...base, accountId: '   ' }).reasonCode,
    'invalid_canary_config',
  );
  const nanRollback = evaluateCanaryRollbackTriggers(
    {
      severeUnflaggedErrors: Number.NaN,
      unauthorizedWriteCount: 0,
      errorRateBps: 0,
      maxErrorRateBps: 200,
      p95LatencyMs: 100,
      maxP95LatencyMs: 5000,
      budgetBurnRateRatio: 0.5,
      maxBudgetBurnRatio: 1.5,
    },
    ['external_inference_disabled'],
  );
  assert.equal(nanRollback.action, 'rollback_required');
  assert.ok(nanRollback.triggers.includes('invalid_telemetry_metric:severeUnflaggedErrors'));
});
