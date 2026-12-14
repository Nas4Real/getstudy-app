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
