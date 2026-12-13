import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GatewayPolicyError,
  MVP_ROUTE_ENVELOPES,
  computeReserveMicroUsd,
  evaluateBackupEligibility,
  validateEndpointApproval,
  validateRouteEnvelope,
} from '../src/lib/ai/gateway-policy.ts';

function approvedEndpoint(overrides = {}) {
  return {
    endpointId: 'ep-eu-tutor-v1',
    provider: 'approved-eu-host',
    modelRevision: 'tutor-text-2026-12',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zdr_0d',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 150,   // 150 nano-USD/token = $0.15 / 1M tokens
    outputNanoUsdPerToken: 600,  // 600 nano-USD/token = $0.60 / 1M tokens
    maxRpm: 60,
    maxTpm: 120000,
    maxConcurrency: 4,
    approvalStatus: 'approved',
    expiresAt: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

const NOW = new Date('2026-12-13T00:00:00Z');

test('computeReserveMicroUsd uses exact BigInt integer ceiling arithmetic and rejects invalid inputs', () => {
  // 0 tokens -> 0 micro-USD
  assert.equal(computeReserveMicroUsd(0, 0, { inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 200 }), 0n);
  // 1 token * 1 nano-USD = 1 nano-USD -> rounds UP to 1 micro-USD
  assert.equal(computeReserveMicroUsd(1, 0, { inputNanoUsdPerToken: 1, outputNanoUsdPerToken: 0 }), 1n);
  // Exact 1000 nano-USD -> 1 micro-USD
  assert.equal(computeReserveMicroUsd(10, 0, { inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 0 }), 1n);
  // 1001 nano-USD -> rounds UP to 2 micro-USD
  assert.equal(computeReserveMicroUsd(10, 1, { inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 1 }), 2n);
  // Realistic tutor call: 3000 in * 150 nano + 600 out * 600 nano = 450,000 + 360,000 = 810,000 nano = 810 micro-USD
  assert.equal(computeReserveMicroUsd(3000, 600, { inputNanoUsdPerToken: 150, outputNanoUsdPerToken: 600 }), 810n);

  // Reject negative, non-integer, NaN
  assert.throws(() => computeReserveMicroUsd(-1, 0, { inputNanoUsdPerToken: 1, outputNanoUsdPerToken: 1 }), GatewayPolicyError);
  assert.throws(() => computeReserveMicroUsd(1.5, 0, { inputNanoUsdPerToken: 1, outputNanoUsdPerToken: 1 }), GatewayPolicyError);
  assert.throws(() => computeReserveMicroUsd(10, 10, { inputNanoUsdPerToken: -1, outputNanoUsdPerToken: 1 }), GatewayPolicyError);
  assert.throws(() => computeReserveMicroUsd(Number.NaN, 0, { inputNanoUsdPerToken: 1, outputNanoUsdPerToken: 1 }), GatewayPolicyError);
});

test('validateEndpointApproval fails closed on unapproved, expired, quarantined, non-ZDR, or data-collecting endpoints', () => {
  assert.deepEqual(validateEndpointApproval(approvedEndpoint(), NOW), { ok: true });

  assert.equal(validateEndpointApproval(approvedEndpoint({ approvalStatus: 'draft' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ approvalStatus: 'revoked' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ approvalStatus: 'quarantined' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ expiresAt: '2026-12-12T23:59:59Z' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ expiresAt: 'not-a-date' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ zdrEnforced: false }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ allowDataCollection: true }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ privateDataApproved: false }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ region: '   ' }), NOW).ok, false);
  assert.equal(validateEndpointApproval(approvedEndpoint({ maxConcurrency: 0 }), NOW).ok, false);
});

test('evaluateBackupEligibility forbids backup on 429, Retry-After, timeout, cancel, uncertain, or downgrade', () => {
  const primary = approvedEndpoint({ endpointId: 'ep-primary' });
  const backup = approvedEndpoint({ endpointId: 'ep-backup' });

  // Designated 503 without Retry-After -> allowed once within budget
  const ok503 = evaluateBackupEligibility(
    { kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 },
    primary,
    backup,
    { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
  );
  assert.equal(ok503.allowed, true);

  // 429 NEVER authorizes backup
  const denied429 = evaluateBackupEligibility(
    { kind: 'http_error', httpStatus: 429, retryAfterSec: null, priorBackupsUsed: 0 },
    primary,
    backup,
    { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
  );
  assert.equal(denied429.allowed, false);
  assert.equal(denied429.reason, 'rate_limited_no_backup');

  // Any positive or negative Retry-After on 503 NEVER authorizes backup (F-05)
  const deniedRetryAfter = evaluateBackupEligibility(
    { kind: 'http_error', httpStatus: 503, retryAfterSec: 15, priorBackupsUsed: 0 },
    primary,
    backup,
    { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
  );
  assert.equal(deniedRetryAfter.allowed, false);
  assert.equal(deniedRetryAfter.reason, 'retry_after_no_backup');

  const deniedNegRetryAfter = evaluateBackupEligibility(
    { kind: 'http_error', httpStatus: 503, retryAfterSec: -1, priorBackupsUsed: 0 },
    primary,
    backup,
    { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
  );
  assert.equal(deniedNegRetryAfter.allowed, false);
  assert.equal(deniedNegRetryAfter.reason, 'retry_after_no_backup');

  assert.throws(
    () => evaluateBackupEligibility({ kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 }, primary, backup, null),
    GatewayPolicyError,
  );

  // Timeout / uncertain / cancelled NEVER authorize backup
  for (const kind of ['timeout', 'cancelled', 'uncertain']) {
    const denied = evaluateBackupEligibility(
      { kind, httpStatus: null, retryAfterSec: null, priorBackupsUsed: 0 },
      primary,
      backup,
      { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
    );
    assert.equal(denied.allowed, false);
  }

  // Max 1 backup total
  const deniedSecond = evaluateBackupEligibility(
    { kind: 'http_error', httpStatus: 502, retryAfterSec: null, priorBackupsUsed: 1 },
    primary,
    backup,
    { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
  );
  assert.equal(deniedSecond.allowed, false);

  // Region or retention or class mismatch/downgrade rejected
  assert.equal(
    evaluateBackupEligibility(
      { kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 },
      primary,
      approvedEndpoint({ endpointId: 'ep-us', region: 'us-east' }),
      { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
    ).allowed,
    false,
  );
  assert.equal(
    evaluateBackupEligibility(
      { kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 },
      primary,
      approvedEndpoint({ endpointId: 'ep-ret', retentionPolicy: '30d' }),
      { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
    ).allowed,
    false,
  );
  // Same endpoint as primary rejected
  assert.equal(
    evaluateBackupEligibility(
      { kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 },
      primary,
      primary,
      { requiredReserveMicroUsd: 500n, remainingBudgetMicroUsd: 1000n, now: NOW },
    ).allowed,
    false,
  );
  // Remaining budget insufficient -> rejected
  assert.equal(
    evaluateBackupEligibility(
      { kind: 'http_error', httpStatus: 503, retryAfterSec: null, priorBackupsUsed: 0 },
      primary,
      backup,
      { requiredReserveMicroUsd: 1500n, remainingBudgetMicroUsd: 1000n, now: NOW },
    ).allowed,
    false,
  );
});

test('validateRouteEnvelope enforces V3.1.1 Section G MVP route limits (3+1/2+2 vs 3+3) and gates deferred routes', () => {
  assert.deepEqual(Object.keys(MVP_ROUTE_ENVELOPES).sort(), ['direct', 'discovery', 'standard']);

  // Standard: 3+1 and 2+2 fit; 3+3 exceeds global 4-plan cap; [4] exceeds per-round cap of 3
  assert.equal(
    validateRouteEnvelope('standard', {
      elapsedSeconds: 8,
      plansPerRound: [3, 1],
      newSubquestions: 2,
      remoteAttempts: 5,
      reservedMicroUsd: 3000n,
    }).ok,
    true,
  );
  assert.equal(
    validateRouteEnvelope('standard', {
      elapsedSeconds: 8,
      plansPerRound: [2, 2],
      newSubquestions: 1,
      remoteAttempts: 4,
      reservedMicroUsd: 2500n,
    }).ok,
    true,
  );
  assert.equal(
    validateRouteEnvelope('standard', {
      elapsedSeconds: 8,
      plansPerRound: [3, 3],
      newSubquestions: 1,
      remoteAttempts: 4,
      reservedMicroUsd: 2500n,
    }).ok,
    false,
  );
  assert.equal(
    validateRouteEnvelope('standard', {
      elapsedSeconds: 8,
      plansPerRound: [4],
      newSubquestions: 0,
      remoteAttempts: 1,
      reservedMicroUsd: 1000n,
    }).ok,
    false,
  );

  // Direct route allows zero remote attempts and zero cost
  assert.equal(
    validateRouteEnvelope('direct', {
      elapsedSeconds: 1,
      plansPerRound: [],
      newSubquestions: 0,
      remoteAttempts: 0,
      reservedMicroUsd: 0n,
    }).ok,
    true,
  );
  assert.equal(
    validateRouteEnvelope('direct', {
      elapsedSeconds: 1,
      plansPerRound: [],
      newSubquestions: 0,
      remoteAttempts: 1,
      reservedMicroUsd: 1n,
    }).ok,
    false,
  );

  // Deferred routes (deep, visual, single_action, compound) fail closed at MVP
  for (const deferred of ['deep', 'visual', 'single_action', 'compound']) {
    const res = validateRouteEnvelope(deferred, {
      elapsedSeconds: 1,
      plansPerRound: [1],
      newSubquestions: 0,
      remoteAttempts: 1,
      reservedMicroUsd: 100n,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'route_deferred');
  }

  // Object.prototype keys must fail closed as unknown_route (F-01)
  for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__']) {
    const res = validateRouteEnvelope(protoKey, {
      elapsedSeconds: 999,
      plansPerRound: [99],
      newSubquestions: 99,
      remoteAttempts: 99,
      reservedMicroUsd: 999999n,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'unknown_route');
  }
});
