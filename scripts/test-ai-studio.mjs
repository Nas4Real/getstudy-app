import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_ROLE_PERMISSIONS,
  StudioPolicyError,
  canRolePerform,
  escapeCsvCell,
  sanitizeAuditDetails,
  validateStudioConfig,
} from '../src/lib/ai/studio.ts';
import {
  DEFAULT_LOCAL_DRAFT_CONFIG,
  ENDPOINT_ID_RE,
  FORBIDDEN_MODEL_REVISION_RE,
  MODEL_ENDPOINT_PRESETS,
  addDaysUtcIso,
  formatMicroUsd,
  formatNanoUsdPerMillion,
  isValidIsoTimestamptz,
  normalizeStudioConfig,
  parseStrictNonNegInt,
  parseStrictPosInt,
} from '../src/components/admin/aiStudioTypes.ts';
import {
  OPENROUTER_MODEL_PRESETS,
  STANDARD_ROUTE_MAX_RESERVED_MICRO_USD,
  UPSTREAM_PROVIDER_SUGGESTIONS,
  V83_CANDIDATE_MODEL_TEMPLATES,
  checkStandardRouteCapWarning,
  estimateTutorTurnCostMicroUsd,
  evaluateBackupRoutingEligibility,
  evaluateBackupSelectionEligibility,
  evaluateModelVerificationGate,
  evaluatePrimaryRoutingEligibility,
  filterRegisteredEndpoints,
  formatCostPerThousandTurns,
  partitionRoutingEndpoints,
  suggestUpstreamProviderForSlug,
  validateCriticEndpointPairing,
} from '../src/lib/ai/studio-models.ts';
import { buildStructuredLogEvent } from '../src/lib/observability.ts';

function validStudioConfig(overrides = {}) {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: null,
      routineTutorBackupEndpointId: null,
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: false,
      rrfK: 60,
      maxEvidenceSpans: 6,
    },
    prompts: {
      courseExplainerVersion: '1.0.0',
    },
    skills: {
      enabledBuiltins: ['course_explainer_v1'],
    },
    cachePolicy: {
      privateResponseCacheEnabled: false,
      retrievalEpochCacheEnabled: true,
    },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
    ...overrides,
  };
}

test('canRolePerform enforces strict AI Studio permission matrix and rejects prototype keys (ADM-01 & ANA-09)', () => {
  assert.ok(Object.hasOwn(ADMIN_ROLE_PERMISSIONS, 'owner'));
  assert.equal(canRolePerform('owner', 'ai.config.publish'), true);
  assert.equal(canRolePerform('owner', 'ai.usage.account.read'), true);
  assert.equal(canRolePerform('owner', 'ai.emergency.disable'), true);

  // config_editor can edit drafts, NEVER publish, approve endpoints, manage budgets, or inspect per-user ledger
  assert.equal(canRolePerform('config_editor', 'ai.config.read'), true);
  assert.equal(canRolePerform('config_editor', 'ai.config.edit'), true);
  assert.equal(canRolePerform('config_editor', 'ai.config.publish'), false);
  assert.equal(canRolePerform('config_editor', 'ai.endpoint.approve'), false);
  assert.equal(canRolePerform('config_editor', 'ai.usage.account.read'), false);
  assert.equal(canRolePerform('config_editor', 'ai.budget.manage'), false);

  // observer & evaluator are strictly read-only aggregate
  assert.equal(canRolePerform('observer', 'ai.config.read'), true);
  assert.equal(canRolePerform('observer', 'ai.config.edit'), false);
  assert.equal(canRolePerform('evaluator', 'ai.usage.account.read'), false);

  // Unknown roles and Object.prototype keys fail closed
  for (const bad of ['student', 'admin', 'toString', 'constructor', '__proto__', '']) {
    assert.equal(canRolePerform(bad, 'ai.config.read'), false);
  }
});

test('validateStudioConfig enforces privateResponseCacheEnabled=false, rejects deferred capabilities, unapproved skills, and invalid bounds (ADM-03 & ADM-04)', () => {
  const ok = validateStudioConfig(validStudioConfig());
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.errors, []);

  // Private response caching MUST stay OFF
  const badCache = validateStudioConfig(
    validStudioConfig({
      cachePolicy: { privateResponseCacheEnabled: true, retrievalEpochCacheEnabled: true },
    }),
  );
  assert.equal(badCache.valid, false);
  assert.ok(badCache.errors.some(e => e.includes('privateResponseCacheEnabled')));

  // Deferred capabilities cannot be activated via admin config
  const badDeferred = validateStudioConfig(
    validStudioConfig({
      deferredCapabilities: {
        accountWritesEnabled: true,
        deepRouteEnabled: false,
        visualRouteEnabled: false,
        voiceEnabled: false,
        memoryEnabled: false,
      },
    }),
  );
  assert.equal(badDeferred.valid, false);
  assert.ok(badDeferred.errors.some(e => e.includes('deferred')));

  // Backup endpoint without primary or identical to primary fails validation
  const sameBackup = validateStudioConfig(
    validStudioConfig({
      routing: { routineTutorEndpointId: 'ep-1', routineTutorBackupEndpointId: 'ep-1' },
    }),
  );
  assert.equal(sameBackup.valid, false);

  const orphanBackup = validateStudioConfig(
    validStudioConfig({
      routing: { routineTutorEndpointId: null, routineTutorBackupEndpointId: 'ep-2' },
    }),
  );
  assert.equal(orphanBackup.valid, false);

  // Path-traversal / malformed routing endpoint IDs fail closed
  const badPrimaryId = validateStudioConfig(
    validStudioConfig({
      routing: { routineTutorEndpointId: '../evil-ep', routineTutorBackupEndpointId: null },
    }),
  );
  assert.equal(badPrimaryId.valid, false);
  assert.ok(badPrimaryId.errors.some(e => e.includes('routineTutorEndpointId')));

  const badBackupId = validateStudioConfig(
    validStudioConfig({
      routing: { routineTutorEndpointId: 'ep-1', routineTutorBackupEndpointId: 'ep 2' },
    }),
  );
  assert.equal(badBackupId.valid, false);
  assert.ok(badBackupId.errors.some(e => e.includes('routineTutorBackupEndpointId')));

  // Unapproved or duplicate skills fail validation (F-04)
  const badSkill = validateStudioConfig(
    validStudioConfig({ skills: { enabledBuiltins: ['custom_hack'] } }),
  );
  assert.equal(badSkill.valid, false);

  const dupSkill = validateStudioConfig(
    validStudioConfig({ skills: { enabledBuiltins: ['course_explainer_v1', 'course_explainer_v1'] } }),
  );
  assert.equal(dupSkill.valid, false);
  assert.ok(dupSkill.errors.some(e => e.includes('duplicate')));

  // Non-object throws StudioPolicyError
  assert.throws(() => validateStudioConfig(null), StudioPolicyError);
});

test('escapeCsvCell neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and quotes RFC4180 safely (ANA-15)', () => {
  assert.equal(escapeCsvCell('normal-text'), 'normal-text');
  assert.equal(escapeCsvCell('=SUM(A1:A10)'), `"'=SUM(A1:A10)"`);
  assert.equal(escapeCsvCell('+1+1'), `"'+1+1"`);
  assert.equal(escapeCsvCell('-cmd'), `"'-cmd"`);
  assert.equal(escapeCsvCell('@evil'), `"'@evil"`);
  assert.equal(escapeCsvCell('\t=1+1'), `"'\\t=1+1"`.replace('\\t', '\t'));
  assert.equal(escapeCsvCell('a, "b"'), '"a, ""b"""');
  assert.equal(escapeCsvCell(null), '');
});

test('sanitizeAuditDetails strips secret/key/token/raw-prompt fields recursively without leaking credentials (ADM-09)', () => {
  const cleaned = sanitizeAuditDetails({
    environment: 'local',
    apiKey: 'sk-secret-123',
    nested: {
      authorization: 'Bearer xyz',
      rawPrompt: 'private student text',
      safeCount: 3,
    },
  });
  assert.equal(cleaned.environment, 'local');
  assert.equal(cleaned.apiKey, '[REDACTED]');
  assert.equal(cleaned.nested.authorization, '[REDACTED]');
  assert.equal(cleaned.nested.rawPrompt, '[REDACTED]');
  assert.equal(cleaned.nested.safeCount, 3);
});

test('AI Studio UI helpers normalize draft configs safely, block forbidden model slugs, and validate strict integers/timestamps', () => {
  // normalizeStudioConfig always enforces locked MVP guardrails and drops orphan/duplicate backups
  const normalized = normalizeStudioConfig({
    routing: { routineTutorEndpointId: 'ep-primary', routineTutorBackupEndpointId: 'ep-primary' },
    retrieval: { embeddingSpaceId: 'evil-space', denseFallbackEnabled: true, rrfK: 45, maxEvidenceSpans: 8 },
    prompts: { courseExplainerVersion: '1.2.0' },
    cachePolicy: { privateResponseCacheEnabled: true, retrievalEpochCacheEnabled: false },
    deferredCapabilities: { accountWritesEnabled: true, voiceEnabled: true },
  });
  assert.equal(normalized.routing.routineTutorEndpointId, 'ep-primary');
  assert.equal(normalized.routing.routineTutorBackupEndpointId, null);
  assert.equal(normalized.retrieval.embeddingSpaceId, 'e5-small-v1');
  assert.equal(normalized.retrieval.denseFallbackEnabled, true);
  assert.equal(normalized.retrieval.rrfK, 45);
  assert.equal(normalized.retrieval.maxEvidenceSpans, 8);
  assert.equal(normalized.prompts.courseExplainerVersion, '1.2.0');
  assert.equal(normalized.cachePolicy.privateResponseCacheEnabled, false);
  assert.equal(normalized.cachePolicy.retrievalEpochCacheEnabled, false);
  assert.equal(normalized.deferredCapabilities.accountWritesEnabled, false);
  assert.equal(normalized.deferredCapabilities.voiceEnabled, false);
  assert.equal(validateStudioConfig(normalized).valid, true);

  // Malformed/null raw config falls back cleanly to local-only default
  assert.deepEqual(normalizeStudioConfig(null), DEFAULT_LOCAL_DRAFT_CONFIG);

  // Forbidden OpenRouter routing aliases & suffixes are rejected; pinned revisions pass
  for (const badSlug of [
    'openrouter/free',
    'openrouter/auto',
    'openai/gpt-4.1-mini:free',
    'anthropic/claude-3.5-haiku:online',
    'google/gemini-2.5-flash:nitro',
  ]) {
    assert.equal(FORBIDDEN_MODEL_REVISION_RE.test(badSlug), true, `expected rejection for ${badSlug}`);
  }
  assert.equal(FORBIDDEN_MODEL_REVISION_RE.test('openai/gpt-4.1-mini-2025-04-14'), false);

  // Endpoint ID pattern & strict integer / timestamp parsers
  assert.equal(ENDPOINT_ID_RE.test('openrouter-routine-v1'), true);
  assert.equal(ENDPOINT_ID_RE.test('../bad'), false);
  assert.equal(parseStrictNonNegInt('0'), 0);
  assert.equal(parseStrictNonNegInt('150'), 150);
  assert.equal(parseStrictNonNegInt('-1'), null);
  assert.equal(parseStrictNonNegInt('12abc'), null);
  assert.equal(parseStrictPosInt('0'), null);
  assert.equal(parseStrictPosInt('60', 200), 60);
  assert.equal(parseStrictPosInt('201', 200), null);
  assert.equal(isValidIsoTimestamptz('2027-03-14T00:00:00Z'), true);
  assert.equal(isValidIsoTimestamptz('2027-02-30T00:00:00Z'), false);
  assert.equal(addDaysUtcIso('2026-12-14T12:00:00Z', 90), '2027-03-14T12:00:00Z');
  assert.equal(formatMicroUsd(1_500_000), '$1.500000');
  assert.equal(formatNanoUsdPerMillion(150), '$0.1500 / 1M');
  assert.equal(formatNanoUsdPerMillion(2500), '$2.50 / 1M');

  // Every quick-fill model preset uses valid pinned IDs and never triggers forbidden routing aliases
  assert.ok(MODEL_ENDPOINT_PRESETS.length >= 3);
  for (const preset of MODEL_ENDPOINT_PRESETS) {
    assert.equal(ENDPOINT_ID_RE.test(preset.endpointId), true, `invalid preset endpointId: ${preset.endpointId}`);
    assert.equal(
      FORBIDDEN_MODEL_REVISION_RE.test(preset.modelRevision),
      false,
      `forbidden preset slug: ${preset.modelRevision}`,
    );
    assert.notEqual(parseStrictNonNegInt(preset.inputNanoUsdPerToken), null);
    assert.notEqual(parseStrictNonNegInt(preset.outputNanoUsdPerToken), null);
  }
});

test('buildStructuredLogEvent enforces strict zero-PII allowlisted tokens and bounds', () => {
  const clean = buildStructuredLogEvent(
    {
      level: 'info',
      scope: 'ai.studio',
      event: 'publish_revision',
      status: 200,
      durationMs: 12.3456,
      outcome: 'ok',
    },
    '2026-12-14T15:00:00.000Z',
  );
  assert.deepEqual(clean, {
    ts: '2026-12-14T15:00:00.000Z',
    level: 'info',
    scope: 'ai.studio',
    event: 'publish_revision',
    status: 200,
    durationMs: 12.35,
    outcome: 'ok',
  });

  // Arbitrary free-text / secret / PII strings in token fields are rejected and sanitized
  const sanitized = buildStructuredLogEvent(
    {
      level: 'error',
      scope: 'student email=alice@example.com',
      event: 'Bearer sk-secret-token\nnewline',
      status: 999,
      durationMs: -5,
      outcome: 'error',
      errorCode: 'SQL error: relation "users" secret=123',
    },
    '2026-12-14T15:00:00.000Z',
  );
  assert.deepEqual(sanitized, {
    ts: '2026-12-14T15:00:00.000Z',
    level: 'error',
    scope: 'unknown',
    event: 'event',
    outcome: 'error',
    errorCode: 'error',
  });
});

test('OpenRouter model catalog, routing eligibility, backup parity, and turn cost estimates match DB validation policy', () => {
  const NOW = '2026-12-15T12:00:00Z';

  // Curated catalog pins concrete upstream ZDR hosts (never generic "openrouter") and valid pinned vendor/model slugs
  assert.ok(OPENROUTER_MODEL_PRESETS.length >= 5);
  assert.ok(UPSTREAM_PROVIDER_SUGGESTIONS.includes('OpenAI'));
  const seenIds = new Set();
  for (const preset of OPENROUTER_MODEL_PRESETS) {
    assert.equal(seenIds.has(preset.endpointId), false, `duplicate preset ID: ${preset.endpointId}`);
    seenIds.add(preset.endpointId);
    assert.equal(ENDPOINT_ID_RE.test(preset.endpointId), true);
    assert.notEqual(preset.provider.toLowerCase(), 'openrouter', `preset ${preset.endpointId} must pin upstream ZDR host`);
    assert.equal(preset.modelRevision.includes('/'), true);
    assert.equal(/\s/.test(preset.modelRevision), false);
    assert.equal(FORBIDDEN_MODEL_REVISION_RE.test(preset.modelRevision), false);
    const inN = parseStrictNonNegInt(preset.inputNanoUsdPerToken);
    const outN = parseStrictNonNegInt(preset.outputNanoUsdPerToken);
    assert.ok(inN !== null && outN !== null && (inN > 0 || outN > 0));
    if (preset.category === 'routine_tutor') {
      const turnMicro = estimateTutorTurnCostMicroUsd(inN, outN);
      assert.ok(
        turnMicro !== null && turnMicro <= STANDARD_ROUTE_MAX_RESERVED_MICRO_USD,
        `routine_tutor preset ${preset.endpointId} exceeds standard route cap (${turnMicro} > ${STANDARD_ROUTE_MAX_RESERVED_MICRO_USD})`,
      );
    }
    assert.notEqual(parseStrictPosInt(preset.recommendedRpm), null);
    assert.notEqual(parseStrictPosInt(preset.recommendedTpm), null);
    assert.notEqual(parseStrictPosInt(preset.recommendedConcurrency), null);
  }

  // Exact BigInt ceiling turn cost: 1800 * 400 + 450 * 1600 = 720,000 + 720,000 = 1,440,000 nano = 1440 micro-USD
  assert.equal(estimateTutorTurnCostMicroUsd(400, 1600), 1440);
  assert.equal(formatCostPerThousandTurns(400, 1600), '~$1.44 / 1k turns');
  // 1800 * 150 + 450 * 600 = 270,000 + 270,000 = 540,000 nano = 540 micro-USD -> $0.540 / 1k turns
  assert.equal(estimateTutorTurnCostMicroUsd(150, 600), 540);
  assert.equal(formatCostPerThousandTurns(150, 600), '~$0.540 / 1k turns');
  // Ceiling behavior on sub-micro remainder (1 nano -> 1 micro) and fail-closed on invalid/NaN/negative inputs
  assert.equal(estimateTutorTurnCostMicroUsd(1, 0, 1, 0), 1);
  assert.equal(estimateTutorTurnCostMicroUsd(Number.NaN, 100), null);
  assert.equal(estimateTutorTurnCostMicroUsd(-1, 100), null);
  assert.equal(formatCostPerThousandTurns(Number.NaN, -1), '—');
  assert.equal(checkStandardRouteCapWarning(400, 1600), null);
  assert.match(checkStandardRouteCapWarning(800, 4000) ?? '', /route_cost_cap_exceeded/);

  assert.equal(suggestUpstreamProviderForSlug('openai/gpt-4.1-mini-2025-04-14'), 'OpenAI');
  assert.equal(suggestUpstreamProviderForSlug('google/gemini-2.5-flash-preview-05-20'), 'Google');
  assert.equal(suggestUpstreamProviderForSlug('anthropic/claude-3.5-haiku-20241022'), 'Anthropic');
  assert.equal(suggestUpstreamProviderForSlug('mistralai/mistral-small-3.1-24b-instruct-2503'), 'Mistral');
  assert.equal(suggestUpstreamProviderForSlug('deepseek/deepseek-chat-v3-0324'), 'DeepInfra');
  assert.equal(suggestUpstreamProviderForSlug('custom-slug'), null);

  const mkEp = (overrides = {}) => ({
    endpointId: 'ep-primary-eu',
    provider: 'Google',
    modelRevision: 'google/gemini-2.5-flash-preview-05-20',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    approvalStatus: 'approved',
    inputNanoUsdPerToken: 150,
    outputNanoUsdPerToken: 600,
    expiresAt: '2027-03-01T00:00:00Z',
    ...overrides,
  });

  const epPrimary = mkEp();
  const epBackupOk = mkEp({
    endpointId: 'ep-backup-eu',
    provider: 'OpenAI',
    modelRevision: 'openai/gpt-4.1-mini-2025-04-14',
    inputNanoUsdPerToken: 400,
    outputNanoUsdPerToken: 1600,
  });
  const epBackupWrongRegion = mkEp({ endpointId: 'ep-backup-us', region: 'us-east' });
  const epBackupWrongRetention = mkEp({ endpointId: 'ep-backup-ret', retentionPolicy: '30d_logs' });
  const epDraft = mkEp({ endpointId: 'ep-draft', approvalStatus: 'draft' });
  const epExpired = mkEp({ endpointId: 'ep-expired', expiresAt: '2026-12-15T11:59:59Z' });
  const epEmbed = mkEp({
    endpointId: 'ep-embed',
    modality: 'embedding',
    capabilityClass: 'embedding',
    inputNanoUsdPerToken: 10,
    outputNanoUsdPerToken: 0,
  });
  const epGenericHost = mkEp({
    endpointId: 'ep-generic-host',
    provider: 'openrouter',
    expiresAt: '2026-12-20T12:00:00Z',
  });
  const epExpensive = mkEp({
    endpointId: 'ep-expensive',
    provider: 'Anthropic',
    modelRevision: 'anthropic/claude-3.5-haiku-20241022',
    inputNanoUsdPerToken: 800,
    outputNanoUsdPerToken: 4000,
  });
  const epNegativePrice = mkEp({
    endpointId: 'ep-neg-price',
    inputNanoUsdPerToken: -10,
    outputNanoUsdPerToken: 600,
  });

  // Primary eligibility checks
  assert.equal(evaluatePrimaryRoutingEligibility(epPrimary, NOW).eligible, true);
  assert.equal(evaluatePrimaryRoutingEligibility(epDraft, NOW).eligible, false);
  assert.equal(evaluatePrimaryRoutingEligibility(epExpired, NOW).eligible, false);
  assert.equal(evaluatePrimaryRoutingEligibility(epEmbed, NOW).eligible, false);
  assert.equal(evaluatePrimaryRoutingEligibility(epNegativePrice, NOW).eligible, false);
  const expensiveEval = evaluatePrimaryRoutingEligibility(epExpensive, NOW);
  assert.equal(expensiveEval.eligible, true);
  assert.ok(expensiveEval.warnings.some(w => w.includes('route_cost_cap_exceeded')));
  const genericEval = evaluatePrimaryRoutingEligibility(epGenericHost, NOW);
  assert.equal(genericEval.eligible, true);
  assert.ok(genericEval.warnings.some(w => w.includes('provider.order')));
  assert.ok(genericEval.warnings.some(w => w.includes('expires in 5 days')));

  // Backup parity checks (mirrors SQL anti-downgrade guard & unregistered primary fail-closed)
  assert.equal(evaluateBackupRoutingEligibility(epPrimary, epBackupOk, NOW).eligible, true);
  assert.equal(evaluateBackupRoutingEligibility(epPrimary, epPrimary, NOW).eligible, false);
  const unregPrimaryBackup = evaluateBackupSelectionEligibility('missing-primary-id', null, epBackupOk, NOW);
  assert.equal(unregPrimaryBackup.eligible, false);
  assert.ok(unregPrimaryBackup.reasons.some(r => r.includes('Primary endpoint is not registered')));
  const partUnregPrimary = partitionRoutingEndpoints([epPrimary, epBackupOk], NOW, 'missing-primary-id');
  assert.deepEqual(partUnregPrimary.eligibleBackup, []);
  assert.equal(partUnregPrimary.ineligibleBackup.length, 2);
  const regFail = evaluateBackupRoutingEligibility(epPrimary, epBackupWrongRegion, NOW);
  assert.equal(regFail.eligible, false);
  assert.ok(regFail.reasons.some(r => r.includes('Region mismatch')));
  const retFail = evaluateBackupRoutingEligibility(epPrimary, epBackupWrongRetention, NOW);
  assert.equal(retFail.eligible, false);
  assert.ok(retFail.reasons.some(r => r.includes('Retention mismatch')));

  // Partitioning sorts cheapest routing-ready primary first and enforces backup parity against selected primary
  const all = [epBackupOk, epPrimary, epBackupWrongRegion, epBackupWrongRetention, epDraft, epExpired, epEmbed];
  const part = partitionRoutingEndpoints(all, NOW, epPrimary.endpointId);
  assert.deepEqual(
    part.eligiblePrimary.map(i => i.endpoint.endpointId),
    ['ep-backup-ret', 'ep-backup-us', 'ep-primary-eu', 'ep-backup-eu'],
  );
  assert.deepEqual(
    part.ineligiblePrimary.map(i => i.endpoint.endpointId),
    ['ep-draft', 'ep-embed', 'ep-expired'],
  );
  assert.deepEqual(
    part.eligibleBackup.map(i => i.endpoint.endpointId),
    ['ep-backup-eu'],
  );
  assert.equal(part.ineligibleBackup.some(i => i.endpoint.endpointId === 'ep-backup-us'), true);
  assert.equal(part.ineligibleBackup.some(i => i.endpoint.endpointId === 'ep-backup-ret'), true);

  // Registered endpoint filtering
  assert.deepEqual(
    filterRegisteredEndpoints(all, '', 'routing_ready', NOW).map(e => e.endpointId),
    ['ep-backup-eu', 'ep-primary-eu', 'ep-backup-us', 'ep-backup-ret'],
  );
  assert.deepEqual(
    filterRegisteredEndpoints(all, '', 'draft', NOW).map(e => e.endpointId),
    ['ep-draft'],
  );
  assert.deepEqual(
    filterRegisteredEndpoints(all, '', 'blocked', NOW).map(e => e.endpointId),
    ['ep-expired'],
  );
  assert.deepEqual(
    filterRegisteredEndpoints(all, 'gpt-4.1', 'all', NOW).map(e => e.endpointId),
    ['ep-backup-eu'],
  );
});

test('T4.3 (F02, F65): late-2026 candidate model templates start non-selectable, block :batch/:tee & unverified entries, and enforce independent critic pairing', () => {
  const NOW = '2026-12-16T12:00:00Z';

  assert.ok(V83_CANDIDATE_MODEL_TEMPLATES.length >= 6);
  for (const tpl of V83_CANDIDATE_MODEL_TEMPLATES) {
    assert.equal(tpl.selectable, false, `${tpl.templateId} must start selectable=false`);
    assert.equal(tpl.privateDataApproved, false, `${tpl.templateId} must start privateDataApproved=false`);
    const gate = evaluateModelVerificationGate(tpl, NOW);
    assert.equal(gate.selectable, false, `${tpl.templateId} cannot pass default prod verification gate while unapproved`);
  }

  assert.equal(FORBIDDEN_MODEL_REVISION_RE.test('qwen/qwen4-35b-a3b:batch'), true);
  assert.equal(FORBIDDEN_MODEL_REVISION_RE.test('deepseek/deepseek-v4.1-flash:tee'), true);
  assert.equal(FORBIDDEN_MODEL_REVISION_RE.test('openrouter/auto'), true);

  const solverLead = V83_CANDIDATE_MODEL_TEMPLATES.find((t) => t.templateId === 'v83-solver-qwen4-35b-a3b');
  const criticLead = V83_CANDIDATE_MODEL_TEMPLATES.find((t) => t.templateId === 'v83-critic-deepseek-v4-1-flash');
  assert.ok(solverLead && criticLead);

  const qualifiedSolver = { ...solverLead, privateDataApproved: true, qualification: 'qualified' };
  assert.equal(evaluateModelVerificationGate(qualifiedSolver, NOW).selectable, true);
  assert.equal(
    evaluateModelVerificationGate(qualifiedSolver, '2027-02-01T00:00:00Z').reasons.includes('verification_approval_expired'),
    true,
  );
  assert.equal(
    evaluateModelVerificationGate(qualifiedSolver, NOW, { observedServedRevision: 'qwen/qwen4-35b-unknown-alias' })
      .reasons.includes('unknown_served_alias_mismatch'),
    true,
  );

  assert.equal(validateCriticEndpointPairing(solverLead, criticLead, true).ok, true);
  assert.equal(validateCriticEndpointPairing(solverLead, solverLead, true).ok, false);
  assert.equal(
    validateCriticEndpointPairing(solverLead, { ...criticLead, modelFamily: solverLead.modelFamily }, true).ok,
    false,
  );
  assert.equal(
    validateCriticEndpointPairing(solverLead, { ...criticLead, provider: solverLead.provider }, true).ok,
    false,
  );
  assert.equal(
    validateCriticEndpointPairing(solverLead, { ...criticLead, visionQualified: false }, true).ok,
    false,
  );
});
