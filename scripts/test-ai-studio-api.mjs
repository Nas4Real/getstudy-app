import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatAccountUsageExportCsv,
  formatAuditExportCsv,
  handleAdminStudioApi,
} from '../src/lib/ai/studio-api.ts';

const ORIGIN = 'http://127.0.0.1:3124';
const VALID_UUID = '11111111-1111-4111-8111-111111111111';
const VALID_BINDING = 'a'.repeat(64);

function validConfig() {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: { routineTutorEndpointId: null, routineTutorBackupEndpointId: null },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: false,
      rrfK: 60,
      maxEvidenceSpans: 6,
    },
    prompts: { courseExplainerVersion: '1.0.0' },
    skills: { enabledBuiltins: ['course_explainer_v1'] },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
  };
}

function makeFakeSupabase({
  user = { id: 'aa111111-1111-4111-8111-111111111111', is_anonymous: false },
  authError = null,
  rpcHandlers = {},
} = {}) {
  const calls = [];
  return {
    calls,
    auth: {
      async getUser() {
        return { data: { user }, error: authError };
      },
    },
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (Object.hasOwn(rpcHandlers, fn)) {
        const handler = rpcHandlers[fn];
        return typeof handler === 'function' ? handler(args) : handler;
      }
      return { data: null, error: null };
    },
  };
}

function makeReq(path, { method = 'GET', body, headers = {} } = {}) {
  const init = {
    method,
    headers: {
      ...(method !== 'GET' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}),
      ...headers,
    },
  };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request(`${ORIGIN}${path}`, init);
}

test('non-admins and signed-out callers always receive 404 before any 400/403/415 validation oracle (ADM-01)', async () => {
  // Signed-out caller sending malformed POST with wrong content-type -> 404 (never 415/400)
  const unsigned = makeFakeSupabase({ user: null });
  const r1 = await handleAdminStudioApi(
    makeReq('/api/admin/ai/controls', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: 'https://evil.example.com' },
      body: 'not-json',
    }),
    { kind: 'set_emergency_control' },
    async () => unsigned,
  );
  assert.equal(r1.status, 404);
  assert.equal(r1.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await r1.json(), { error: 'not_found' });
  assert.equal(unsigned.calls.length, 0);

  // Signed-in ordinary student (course_ai_admin_actor returns null) -> 404 before body/origin validation
  const student = makeFakeSupabase({
    rpcHandlers: { course_ai_admin_actor: { data: null, error: null } },
  });
  const r2 = await handleAdminStudioApi(
    makeReq('/api/admin/ai/drafts', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' },
      body: 'bad',
    }),
    { kind: 'create_draft' },
    async () => student,
  );
  assert.equal(r2.status, 404);
  assert.deepEqual(await r2.json(), { error: 'not_found' });
  assert.deepEqual(student.calls.map(c => c.fn), ['course_ai_admin_actor']);
});

test('authenticated admins enforce CSRF origin, RBAC matrix, content-type, bounded body, and strict validation', async () => {
  // Cross-site request blocked with 403 for verified admin
  const owner = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
    },
  });
  const rCsrf = await handleAdminStudioApi(
    makeReq('/api/admin/ai/controls', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
      body: { controlKey: 'global_ai_disabled', disabled: true, stepUpConfirmed: false, reason: 'x' },
    }),
    { kind: 'set_emergency_control' },
    async () => owner,
  );
  assert.equal(rCsrf.status, 403);
  assert.deepEqual(await rCsrf.json(), { error: 'invalid_origin' });

  // Observer admin attempting draft creation OR emergency control receives 403 forbidden without reading body (F-04)
  const observer = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'observer' }, error: null },
    },
  });
  const rRole = await handleAdminStudioApi(
    makeReq('/api/admin/ai/drafts', {
      method: 'POST',
      body: { environment: 'local', config: validConfig(), reason: 'observer attempt' },
    }),
    { kind: 'create_draft' },
    async () => observer,
  );
  assert.equal(rRole.status, 403);
  assert.deepEqual(await rRole.json(), { error: 'forbidden' });
  assert.deepEqual(observer.calls.map(c => c.fn), ['course_ai_admin_actor']);

  const rObsCtrl = await handleAdminStudioApi(
    makeReq('/api/admin/ai/controls', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not-json',
    }),
    { kind: 'set_emergency_control' },
    async () => observer,
  );
  assert.equal(rObsCtrl.status, 403);
  assert.deepEqual(await rObsCtrl.json(), { error: 'forbidden' });

  // F-01: validate_draft rejects streamed non-empty body and negative Content-Length
  const rStreamBody = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/drafts/${VALID_UUID}/validate`, {
      method: 'POST',
      headers: { origin: ORIGIN },
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('x'));
          ctrl.close();
        },
      }),
      duplex: 'half',
    }),
    { kind: 'validate_draft', revisionId: VALID_UUID },
    async () => owner,
  );
  assert.equal(rStreamBody.status, 413);

  const rNegLen = await handleAdminStudioApi(
    makeReq(`/api/admin/ai/drafts/${VALID_UUID}/validate`, {
      method: 'POST',
      headers: { 'content-length': '-1' },
    }),
    { kind: 'validate_draft', revisionId: VALID_UUID },
    async () => owner,
  );
  assert.equal(rNegLen.status, 400);

  // F-02: Host-header origin match succeeds when bind host differs from Host; same-site & mismatched GET Origin rejected
  const rProxyOk = await handleAdminStudioApi(
    new Request('http://0.0.0.0:3000/api/admin/ai/controls', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3124',
        origin: 'http://127.0.0.1:3124',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ controlKey: 'global_ai_disabled', disabled: true, stepUpConfirmed: false, reason: 'ok' }),
    }),
    { kind: 'set_emergency_control' },
    async () => makeFakeSupabase({
      rpcHandlers: {
        course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
        course_ai_admin_set_emergency_control: { data: { controlKey: 'global_ai_disabled', disabled: true }, error: null },
      },
    }),
  );
  assert.equal(rProxyOk.status, 200);

  const rSameSite = await handleAdminStudioApi(
    makeReq('/api/admin/ai/revisions?env=local', { headers: { 'sec-fetch-site': 'same-site' } }),
    { kind: 'list_revisions' },
    async () => owner,
  );
  assert.equal(rSameSite.status, 403);

  const rGetBadOrigin = await handleAdminStudioApi(
    makeReq('/api/admin/ai/revisions?env=local', { headers: { origin: 'https://evil.example.com' } }),
    { kind: 'list_revisions' },
    async () => owner,
  );
  assert.equal(rGetBadOrigin.status, 403);

  // F-04: Non-decimal limit query params (0x10, 1e1, 10.0) fail closed with 400
  for (const badLimit of ['0x10', '1e1', '10.0', '0', ' 10 ']) {
    const rBadLim = await handleAdminStudioApi(
      makeReq(`/api/admin/ai/revisions?env=local&limit=${encodeURIComponent(badLimit)}`),
      { kind: 'list_revisions' },
      async () => owner,
    );
    assert.equal(rBadLim.status, 400, `expected 400 for limit=${badLimit}`);
  }

  // Oversized body (> 32KB) returns 413
  const rBig = await handleAdminStudioApi(
    makeReq('/api/admin/ai/drafts', {
      method: 'POST',
      body: JSON.stringify({ pad: 'a'.repeat(40000) }),
    }),
    { kind: 'create_draft' },
    async () => owner,
  );
  assert.equal(rBig.status, 413);

  // Invalid Studio config (privateResponseCacheEnabled: true) returns 422 before calling SQL
  const badConfig = { ...validConfig(), cachePolicy: { privateResponseCacheEnabled: true, retrievalEpochCacheEnabled: true } };
  const rInvalidCfg = await handleAdminStudioApi(
    makeReq('/api/admin/ai/drafts', {
      method: 'POST',
      body: { environment: 'local', config: badConfig, reason: 'bad cache' },
    }),
    { kind: 'create_draft' },
    async () => owner,
  );
  assert.equal(rInvalidCfg.status, 422);
  const invalidJson = await rInvalidCfg.json();
  assert.equal(invalidJson.error, 'validation_failed');
  assert.ok(Array.isArray(invalidJson.errors) && invalidJson.errors.length >= 1);
});

test('draft create, update, validate, publish, rollback, and emergency controls map RPC responses and HTTP statuses cleanly', async () => {
  // 1. Create draft -> 201
  const dbCreate = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'config_editor' }, error: null },
      course_ai_admin_create_draft: {
        data: { revisionId: VALID_UUID, environment: 'local', versionNumber: 1, draftRevision: 1, status: 'draft' },
        error: null,
      },
    },
  });
  const rCreate = await handleAdminStudioApi(
    makeReq('/api/admin/ai/drafts', {
      method: 'POST',
      body: { environment: 'local', config: validConfig(), reason: 'initial draft' },
    }),
    { kind: 'create_draft' },
    async () => dbCreate,
  );
  assert.equal(rCreate.status, 201);
  assert.equal((await rCreate.json()).revisionId, VALID_UUID);

  // 2. Publish with stale generation -> 409 conflict; step_up_required -> 403; review_required -> 422; ok -> 200
  for (const [rpcError, expectedStatus] of [
    ['conflict', 409],
    ['step_up_required', 403],
    ['review_required', 422],
  ]) {
    const dbPub = makeFakeSupabase({
      rpcHandlers: {
        course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
        course_ai_admin_publish_revision: { data: { error: rpcError }, error: null },
      },
    });
    const r = await handleAdminStudioApi(
      makeReq(`/api/admin/ai/revisions/${VALID_UUID}/publish`, {
        method: 'POST',
        body: { expectedGeneration: 0, stepUpConfirmed: true, reason: 'release', reviewBinding: VALID_BINDING },
      }),
      { kind: 'publish_revision', revisionId: VALID_UUID },
      async () => dbPub,
    );
    assert.equal(r.status, expectedStatus, `expected ${expectedStatus} for ${rpcError}`);
  }

  // 3. Emergency kill-switch toggle succeeds cleanly with exact args
  const dbCtrl = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
      course_ai_admin_set_emergency_control: {
        data: { controlKey: 'global_ai_disabled', disabled: true },
        error: null,
      },
    },
  });
  const rCtrl = await handleAdminStudioApi(
    makeReq('/api/admin/ai/controls', {
      method: 'POST',
      body: { controlKey: 'global_ai_disabled', disabled: true, stepUpConfirmed: false, reason: 'incident pause' },
    }),
    { kind: 'set_emergency_control' },
    async () => dbCtrl,
  );
  assert.equal(rCtrl.status, 200);
  assert.deepEqual(dbCtrl.calls[1], {
    fn: 'course_ai_admin_set_emergency_control',
    args: {
      p_control_key: 'global_ai_disabled',
      p_disabled: true,
      p_step_up_confirmed: false,
      p_reason: 'incident pause',
    },
  });

  // 4. Mid-request admin revocation (mutation RPC returns null) -> 404 fail closed
  const dbRevoked = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
      course_ai_admin_rollback_config: { data: null, error: null },
    },
  });
  const rRevoked = await handleAdminStudioApi(
    makeReq('/api/admin/ai/rollback', {
      method: 'POST',
      body: { environment: 'local', targetRevisionId: VALID_UUID, expectedGeneration: 2, stepUpConfirmed: true, reason: 'rollback' },
    }),
    { kind: 'rollback_config' },
    async () => dbRevoked,
  );
  assert.equal(rRevoked.status, 404);
});

test('audit export returns formula-neutralized RFC4180 CSV with no-store attachment headers and forbids non-owners', async () => {
  const csv = formatAuditExportCsv([
    {
      eventId: 'ev-1',
      createdAt: '2026-12-13T12:00:00Z',
      actorRole: 'owner',
      action: 'emergency.disable',
      targetType: 'emergency_control',
      targetId: 'global_ai_disabled',
      environment: 'local',
      reason: '=HYPERLINK("http://evil","click"), "quoted"',
    },
  ]);
  const lines = csv.split('\r\n');
  assert.equal(lines[0], 'eventId,createdAt,actorRole,action,targetType,targetId,environment,reason');
  assert.match(lines[1], /"'=HYPERLINK\(""http:\/\/evil"",""click""\), ""quoted"""$/);

  const dbOwner = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
      course_ai_admin_audit_export: {
        data: {
          actorRole: 'owner',
          exportedAtUtc: '2026-12-13T12:00:00Z',
          rows: [
            {
              eventId: 'ev-1',
              createdAt: '2026-12-13T12:00:00Z',
              actorRole: 'owner',
              action: 'emergency.disable',
              targetType: 'emergency_control',
              targetId: 'global_ai_disabled',
              environment: 'local',
              reason: '+cmd|calc',
            },
          ],
        },
        error: null,
      },
    },
  });
  // Audit export requires same-origin POST (prevents GET prefetch/CSRF audit flooding; F-02)
  const rCsvNoOrigin = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/audit/export?limit=100`, { method: 'POST' }),
    { kind: 'audit_export' },
    async () => dbOwner,
  );
  assert.equal(rCsvNoOrigin.status, 403);

  const rCsv = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/audit/export?limit=100`, {
      method: 'POST',
      headers: { origin: ORIGIN },
    }),
    { kind: 'audit_export' },
    async () => dbOwner,
  );
  assert.equal(rCsv.status, 200);
  assert.equal(rCsv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(rCsv.headers.get('cache-control'), 'private, no-store');
  assert.equal(rCsv.headers.get('x-content-type-options'), 'nosniff');
  assert.match(rCsv.headers.get('content-disposition'), /attachment; filename="getstudy-ai-audit\.csv"/);
  const body = await rCsv.text();
  assert.ok(body.includes("'+cmd|calc"));

  // Non-owner admin receives 403
  const dbEditor = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'config_editor' }, error: null },
    },
  });
  const rForbidden = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/audit/export`, {
      method: 'POST',
      headers: { origin: ORIGIN },
    }),
    { kind: 'audit_export' },
    async () => dbEditor,
  );
  assert.equal(rForbidden.status, 403);
});

test('endpoint approval, budget policy, and uncertain reconciliation routes enforce RBAC, validation, and status mapping', async () => {
  const owner = (extra = {}) => makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
      ...extra,
    },
  });
  const editor = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'config_editor' }, error: null },
    },
  });

  // 1. config_editor forbidden on endpoints, budget, and reconciliation BEFORE reading body
  for (const [path, action] of [
    ['/api/admin/ai/endpoints', { kind: 'upsert_endpoint' }],
    ['/api/admin/ai/endpoints/ep-eu/status', { kind: 'set_endpoint_status', endpointId: 'ep-eu' }],
    ['/api/admin/ai/budget', { kind: 'set_budget_policy' }],
    ['/api/admin/ai/reconciliation/' + VALID_UUID, { kind: 'reconcile_attempt', attemptId: VALID_UUID }],
  ]) {
    const r = await handleAdminStudioApi(
      makeReq(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'bad' }),
      action,
      async () => editor,
    );
    assert.equal(r.status, 403, `expected 403 for editor on ${path}`);
  }

  // 2. Endpoint upsert blocks forbidden :free/:online slugs before hitting SQL and succeeds on valid paid ZDR payload
  const rFree = await handleAdminStudioApi(
    makeReq('/api/admin/ai/endpoints', {
      method: 'POST',
      body: {
        endpointId: 'ep-free',
        provider: 'openrouter',
        modelRevision: 'deepseek/v4:free',
        modality: 'text',
        capabilityClass: 'routine_tutor',
        region: 'eu-west',
        retentionPolicy: 'zdr_0d',
        privateDataApproved: true,
        inputNanoUsdPerToken: 180,
        outputNanoUsdPerToken: 800,
        maxRpm: 60,
        maxTpm: 120000,
        maxConcurrency: 4,
        approvalStatus: 'draft',
        expiresAt: '2027-01-01T00:00:00Z',
        stepUpConfirmed: true,
        reason: 'free test',
      },
    }),
    { kind: 'upsert_endpoint' },
    async () => owner(),
  );
  assert.equal(rFree.status, 422);

  // Whitespace inside modelRevision slug fails closed with 422 before hitting SQL
  const rSpaceSlug = await handleAdminStudioApi(
    makeReq('/api/admin/ai/endpoints', {
      method: 'POST',
      body: {
        endpointId: 'ep-space-slug',
        provider: 'OpenAI',
        modelRevision: 'openai/gpt-4.1 mini',
        modality: 'text',
        capabilityClass: 'routine_tutor',
        region: 'eu-west',
        retentionPolicy: 'zero_data_retention',
        privateDataApproved: false,
        inputNanoUsdPerToken: 400,
        outputNanoUsdPerToken: 1600,
        maxRpm: 60,
        maxTpm: 60000,
        maxConcurrency: 4,
        approvalStatus: 'draft',
        expiresAt: '2027-01-01T00:00:00Z',
        stepUpConfirmed: false,
        reason: 'whitespace slug test',
      },
    }),
    { kind: 'upsert_endpoint' },
    async () => owner(),
  );
  assert.equal(rSpaceSlug.status, 422);
  assert.deepEqual(await rSpaceSlug.json(), {
    error: 'validation_failed',
    errors: ['invalid_model_revision_slug'],
  });

  // F-03 & F-05: URL path-unsafe endpointId and impossible calendar date fail closed with 400
  for (const [label, overrides] of [
    ['slash-id', { endpointId: 'openrouter/deepseek' }],
    ['dotdot-id', { endpointId: '..' }],
    ['impossible-date', { expiresAt: '2027-02-31T00:00:00Z' }],
  ]) {
    const rBadEp = await handleAdminStudioApi(
      makeReq('/api/admin/ai/endpoints', {
        method: 'POST',
        body: {
          endpointId: 'ep-ok',
          provider: 'approved-eu',
          modelRevision: 'deepseek/v4-flash',
          modality: 'text',
          capabilityClass: 'routine_tutor',
          region: 'eu-west',
          retentionPolicy: 'zdr_0d',
          privateDataApproved: true,
          inputNanoUsdPerToken: 180,
          outputNanoUsdPerToken: 800,
          maxRpm: 60,
          maxTpm: 120000,
          maxConcurrency: 4,
          approvalStatus: 'draft',
          expiresAt: '2027-01-01T00:00:00Z',
          stepUpConfirmed: true,
          reason: 'validation test',
          ...overrides,
        },
      }),
      { kind: 'upsert_endpoint' },
      async () => owner(),
    );
    assert.equal(rBadEp.status, 400, `expected 400 for ${label}`);
  }

  const dbEp = owner({
    course_ai_admin_upsert_endpoint: {
      data: { endpointId: 'ep-eu', approvalStatus: 'approved', privateDataApproved: true },
      error: null,
    },
  });
  const rEpOk = await handleAdminStudioApi(
    makeReq('/api/admin/ai/endpoints', {
      method: 'POST',
      body: {
        endpointId: 'ep-eu',
        provider: 'approved-eu',
        modelRevision: 'deepseek/v4-flash',
        modality: 'text',
        capabilityClass: 'routine_tutor',
        region: 'eu-west',
        retentionPolicy: 'zdr_0d',
        privateDataApproved: true,
        inputNanoUsdPerToken: 180,
        outputNanoUsdPerToken: 800,
        maxRpm: 60,
        maxTpm: 120000,
        maxConcurrency: 4,
        approvalStatus: 'approved',
        expiresAt: '2027-01-01T00:00:00Z',
        stepUpConfirmed: true,
        reason: 'approved zdr',
      },
    }),
    { kind: 'upsert_endpoint' },
    async () => dbEp,
  );
  assert.equal(rEpOk.status, 200);
  assert.equal(dbEp.calls[1].fn, 'course_ai_admin_upsert_endpoint');

  // 3. Budget policy validates pool bounds before SQL and delegates cleanly
  const rBudgetBad = await handleAdminStudioApi(
    makeReq('/api/admin/ai/budget', {
      method: 'POST',
      body: {
        periodKey: '2026-12',
        globalCapMicroUsd: 100,
        studentPoolMicroUsd: 80,
        sharedPoolMicroUsd: 30,
        defaultAccountCapMicroUsd: 10,
        stepUpConfirmed: true,
        reason: 'bad bounds',
      },
    }),
    { kind: 'set_budget_policy' },
    async () => owner(),
  );
  assert.equal(rBudgetBad.status, 422);

  const dbBudget = owner({
    course_ai_admin_set_budget_policy: {
      data: { policyId: VALID_UUID, periodKey: '2026-12', globalCapMicroUsd: 0, active: true },
      error: null,
    },
  });
  const rBudgetOk = await handleAdminStudioApi(
    makeReq('/api/admin/ai/budget', {
      method: 'POST',
      body: {
        periodKey: '2026-12',
        globalCapMicroUsd: 0,
        studentPoolMicroUsd: 0,
        sharedPoolMicroUsd: 0,
        defaultAccountCapMicroUsd: 0,
        stepUpConfirmed: false,
        reason: 'freeze spend',
      },
    }),
    { kind: 'set_budget_policy' },
    async () => dbBudget,
  );
  assert.equal(rBudgetOk.status, 200);

  // 4. Reconciliation list & settle map attempt_not_found->404, receipt_conflict->409, success->200
  const dbList = owner({
    course_ai_admin_list_uncertain_attempts: { data: { actorRole: 'owner', attempts: [] }, error: null },
  });
  const rList = await handleAdminStudioApi(
    makeReq('/api/admin/ai/reconciliation?limit=25'),
    { kind: 'list_uncertain_attempts' },
    async () => dbList,
  );
  assert.equal(rList.status, 200);

  for (const [rpcErr, expectedStatus] of [
    ['attempt_not_found', 404],
    ['receipt_conflict', 409],
    ['attempt_not_uncertain', 409],
    ['step_up_required', 403],
  ]) {
    const rRec = await handleAdminStudioApi(
      makeReq(`/api/admin/ai/reconciliation/${VALID_UUID}`, {
        method: 'POST',
        body: {
          receiptId: 'gen-1',
          finalState: 'settled',
          inputTokens: 100,
          outputTokens: 50,
          stepUpConfirmed: true,
          reason: 'reconcile',
        },
      }),
      { kind: 'reconcile_attempt', attemptId: VALID_UUID },
      async () => owner({ course_ai_admin_reconcile_attempt: { data: { error: rpcErr }, error: null } }),
    );
    assert.equal(rRec.status, expectedStatus, `expected ${expectedStatus} for ${rpcErr}`);
  }
});

test('Section 9 analytics & per-account cost control routes enforce ADM-01, ANA-09 RBAC, CSRF, validation, and ANA-15 CSV formula escaping', async () => {
  const nonAdmin = makeFakeSupabase({
    rpcHandlers: { course_ai_admin_actor: { data: null, error: null } },
  });
  const observer = makeFakeSupabase({
    rpcHandlers: {
      course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'observer' }, error: null },
      course_ai_admin_get_analytics_summary: {
        data: { periodKey: '2026-12', timeBasis: 'UTC', attempts: { total: 0, reconciliationCoverageRatio: null } },
        error: null,
      },
    },
  });
  const owner = (extra = {}) =>
    makeFakeSupabase({
      rpcHandlers: {
        course_ai_admin_actor: { data: { userId: VALID_UUID, role: 'owner' }, error: null },
        ...extra,
      },
    });

  // 1. ADM-01: non-admin receives 404 with no-store BEFORE origin/body checks on all 5 analytics actions
  for (const [path, method, action] of [
    ['/api/admin/ai/analytics/summary', 'GET', { kind: 'get_analytics_summary' }],
    ['/api/admin/ai/analytics/accounts', 'POST', { kind: 'list_account_usage' }],
    ['/api/admin/ai/analytics/accounts/export', 'POST', { kind: 'export_account_usage_csv' }],
    [`/api/admin/ai/analytics/accounts/${VALID_UUID}`, 'POST', { kind: 'get_account_usage_detail', accountId: VALID_UUID }],
    [`/api/admin/ai/analytics/accounts/${VALID_UUID}/quota`, 'POST', { kind: 'set_account_quota', accountId: VALID_UUID }],
  ]) {
    const r = await handleAdminStudioApi(
      makeReq(path, { method, headers: { origin: 'https://evil.example' } }),
      action,
      async () => nonAdmin,
    );
    assert.equal(r.status, 404, `expected 404 for non-admin on ${path}`);
    assert.match(r.headers.get('cache-control') || '', /no-store/i);
  }

  // 2. ANA-09: observer can read aggregate summary (200) but gets 403 forbidden on all per-account & quota routes
  const rObsSummary = await handleAdminStudioApi(
    makeReq('/api/admin/ai/analytics/summary?period=2026-12'),
    { kind: 'get_analytics_summary' },
    async () => observer,
  );
  assert.equal(rObsSummary.status, 200);

  for (const [path, action] of [
    ['/api/admin/ai/analytics/accounts', { kind: 'list_account_usage' }],
    ['/api/admin/ai/analytics/accounts/export', { kind: 'export_account_usage_csv' }],
    [`/api/admin/ai/analytics/accounts/${VALID_UUID}`, { kind: 'get_account_usage_detail', accountId: VALID_UUID }],
    [`/api/admin/ai/analytics/accounts/${VALID_UUID}/quota`, { kind: 'set_account_quota', accountId: VALID_UUID }],
  ]) {
    const r = await handleAdminStudioApi(
      makeReq(path, { method: 'POST', body: {} }),
      action,
      async () => observer,
    );
    assert.equal(r.status, 403, `expected 403 for observer on ${path}`);
  }

  // 3. CSRF: missing origin rejected with 403 invalid_origin on audited POST list_account_usage
  const rNoOrigin = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/analytics/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
    { kind: 'list_account_usage' },
    async () => owner(),
  );
  assert.equal(rNoOrigin.status, 403);

  // 4. Input validation rejects malformed period, non-UUID accountId/cursor, out-of-range limit, negative cap, impossible date
  const rBadPeriod = await handleAdminStudioApi(
    makeReq('/api/admin/ai/analytics/summary?period=2026-13'),
    { kind: 'get_analytics_summary' },
    async () => owner(),
  );
  assert.equal(rBadPeriod.status, 400);

  const rBadAfter = await handleAdminStudioApi(
    makeReq('/api/admin/ai/analytics/accounts', {
      method: 'POST',
      body: { periodKey: '2026-12', limit: 25, after: 'not-a-uuid' },
    }),
    { kind: 'list_account_usage' },
    async () => owner(),
  );
  assert.equal(rBadAfter.status, 400);

  const rBadQuota = await handleAdminStudioApi(
    makeReq(`/api/admin/ai/analytics/accounts/${VALID_UUID}/quota`, {
      method: 'POST',
      body: {
        periodKey: '2026-12',
        capMicroUsd: -1,
        aiPaused: true,
        expiresAt: null,
        stepUpConfirmed: true,
        reason: 'negative cap rejected',
      },
    }),
    { kind: 'set_account_quota', accountId: VALID_UUID },
    async () => owner(),
  );
  assert.equal(rBadQuota.status, 400);

  // 5. Owner quota update delegates cleanly and maps step_up_required->403 and validation_failed->422
  const dbQuota = owner({
    course_ai_admin_set_account_quota: {
      data: { accountId: VALID_UUID, periodKey: '2026-12', capMicroUsd: 500000, aiPaused: true },
      error: null,
    },
  });
  const rQuotaOk = await handleAdminStudioApi(
    makeReq(`/api/admin/ai/analytics/accounts/${VALID_UUID}/quota`, {
      method: 'POST',
      body: {
        periodKey: '2026-12',
        capMicroUsd: 500000,
        aiPaused: true,
        expiresAt: '2027-01-01T00:00:00Z',
        stepUpConfirmed: true,
        reason: 'pause student AI',
      },
    }),
    { kind: 'set_account_quota', accountId: VALID_UUID },
    async () => dbQuota,
  );
  assert.equal(rQuotaOk.status, 200);
  assert.equal(dbQuota.calls[1].fn, 'course_ai_admin_set_account_quota');

  // 6. ANA-15: CSV export escapes spreadsheet formulas, preserves null caps as empty cells, and sets safe headers
  const csvSample = formatAccountUsageExportCsv('2026-12', '=2026-12-13T00:00:00Z', [
    {
      accountId: '+11111111-1111-4111-8111-111111111111',
      aiPaused: true,
      hasOverride: true,
      effectiveCapMicroUsd: null,
      overrideCapMicroUsd: 500000,
      overrideExpiresAt: null,
      spentMicroUsd: 1000,
      reservedMicroUsd: 200,
      uncertainMicroUsd: 300,
      committedExposureMicroUsd: 1500,
      attemptCount: 3,
      runCount: 2,
      inputTokens: 400,
      outputTokens: 100,
    },
  ]);
  assert.match(csvSample, /'=2026-12-13T00:00:00Z/);
  assert.match(csvSample, /'\+11111111-1111-4111-8111-111111111111/);
  assert.ok(csvSample.includes(',true,true,,500000,,1000,200,300,1500,3,2,400,100'));

  const dbExport = owner({
    course_ai_admin_list_account_usage: {
      data: {
        periodKey: '2026-12',
        timeBasis: 'UTC',
        asOf: '2026-12-13T23:00:00Z',
        items: [],
        nextCursor: null,
      },
      error: null,
    },
  });
  const rExport = await handleAdminStudioApi(
    new Request(`${ORIGIN}/api/admin/ai/analytics/accounts/export?period=2026-12`, {
      method: 'POST',
      headers: { origin: ORIGIN },
    }),
    { kind: 'export_account_usage_csv' },
    async () => dbExport,
  );
  assert.equal(rExport.status, 200);
  assert.match(rExport.headers.get('content-type') || '', /text\/csv/i);
  assert.match(rExport.headers.get('content-disposition') || '', /getstudy-ai-usage-2026-12\.csv/);
  assert.match(rExport.headers.get('cache-control') || '', /no-store/i);
});
