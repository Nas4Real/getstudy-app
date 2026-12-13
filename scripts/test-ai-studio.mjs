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
