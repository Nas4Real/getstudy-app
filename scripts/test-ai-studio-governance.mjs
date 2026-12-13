import test from 'node:test';
import assert from 'node:assert/strict';
import { canRolePerform } from '../src/lib/ai/studio.ts';
import { handleAdminStudioApi } from '../src/lib/ai/studio-api.ts';

const REV_ID = '11111111-1111-4111-8111-111111111111';
const EVAL_ID = '22222222-2222-4222-8222-222222222222';
const BINDING = 'a'.repeat(64);
const CORPUS_HASH = 'b'.repeat(64);
const REPORT_HASH = 'c'.repeat(64);

function fakeClient({ userId = '33333333-3333-4333-8333-333333333333', role = 'evaluator', rpcMap = {} } = {}) {
  const calls = [];
  return {
    calls,
    auth: {
      async getUser() {
        return { data: { user: userId ? { id: userId, is_anonymous: false } : null }, error: null };
      },
    },
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (fn === 'course_ai_admin_actor') {
        return { data: role ? { userId, role } : null, error: null };
      }
      if (Object.hasOwn(rpcMap, fn)) {
        return typeof rpcMap[fn] === 'function' ? rpcMap[fn](args) : rpcMap[fn];
      }
      return { data: null, error: null };
    },
  };
}

function makeReq(url, { method = 'GET', origin = 'http://127.0.0.1:3000', body, fetchSite = 'same-origin' } = {}) {
  const headers = new Headers();
  if (origin !== null) headers.set('origin', origin);
  if (fetchSite !== null) headers.set('sec-fetch-site', fetchSite);
  if (body !== undefined) headers.set('content-type', 'application/json');
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test('RBAC separates evaluator evaluation/approval rights from owner, editor, and observer', () => {
  assert.equal(canRolePerform('evaluator', 'ai.eval.record'), true);
  assert.equal(canRolePerform('evaluator', 'ai.release.approve'), true);
  assert.equal(canRolePerform('evaluator', 'ai.config.edit'), false);
  assert.equal(canRolePerform('evaluator', 'ai.config.publish'), false);
  assert.equal(canRolePerform('evaluator', 'ai.usage.account.read'), false);

  for (const role of ['owner', 'config_editor', 'observer']) {
    assert.equal(canRolePerform(role, 'ai.eval.record'), false);
    assert.equal(canRolePerform(role, 'ai.release.approve'), false);
  }
});

test('non-admin callers receive fail-closed 404 on all governance routes', async () => {
  const client = fakeClient({ role: null });
  for (const [action, req] of [
    [{ kind: 'list_release_governance', revisionId: REV_ID }, makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/governance`)],
    [{ kind: 'record_evaluation_run', revisionId: REV_ID }, makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, { method: 'POST', body: {} })],
    [{ kind: 'record_release_approval', revisionId: REV_ID }, makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, { method: 'POST', body: {} })],
  ]) {
    const res = await handleAdminStudioApi(req, action, async () => client);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  }
});

test('owner, config_editor, and observer receive 403 on evaluation and approval mutations', async () => {
  for (const role of ['owner', 'config_editor', 'observer']) {
    const client = fakeClient({ role });
    const evalRes = await handleAdminStudioApi(
      makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, { method: 'POST', body: {} }),
      { kind: 'record_evaluation_run', revisionId: REV_ID },
      async () => client,
    );
    assert.equal(evalRes.status, 403);
    const apprRes = await handleAdminStudioApi(
      makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, { method: 'POST', body: {} }),
      { kind: 'record_release_approval', revisionId: REV_ID },
      async () => client,
    );
    assert.equal(apprRes.status, 403);
  }
});

test('CSRF rejects missing or cross-origin Origin on governance mutations', async () => {
  const client = fakeClient({ role: 'evaluator' });
  const noOrigin = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, { method: 'POST', origin: null, body: {} }),
    { kind: 'record_evaluation_run', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(noOrigin.status, 403);

  const crossOrigin = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, { method: 'POST', origin: 'https://evil.example', body: {} }),
    { kind: 'record_release_approval', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(crossOrigin.status, 403);
});

test('record_evaluation_run enforces strict metrics pass-gate before calling SQL RPC', async () => {
  const client = fakeClient({ role: 'evaluator' });
  const badPass = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        corpusId: 'fr-dev-30',
        corpusDigest: CORPUS_HASH,
        scorerVersion: 'strict-pages-v2',
        metrics: { totalCases: 30, passedCases: 29, wrongTopPages: 1, extraPages: 0, falseRefusals: 0 },
        reportDigest: REPORT_HASH,
        passed: true,
        stepUpConfirmed: true,
        reason: 'should be blocked',
      },
    }),
    { kind: 'record_evaluation_run', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(badPass.status, 422);
  const badBody = await badPass.json();
  assert.equal(badBody.error, 'validation_failed');
  assert.ok(badBody.errors.includes('metrics_do_not_satisfy_pass_gate'));
  assert.equal(client.calls.filter(c => c.fn === 'course_ai_admin_record_evaluation_run').length, 0);

  const extraKey = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        corpusId: 'fr-dev-30',
        corpusDigest: CORPUS_HASH,
        scorerVersion: 'strict-pages-v2',
        metrics: { totalCases: 30, passedCases: 30, wrongTopPages: 0, extraPages: 0, falseRefusals: 0, promptText: 'nope' },
        reportDigest: REPORT_HASH,
        passed: true,
        stepUpConfirmed: true,
        reason: 'extra key',
      },
    }),
    { kind: 'record_evaluation_run', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(extraKey.status, 422);

  const partialNeg = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        corpusId: 'fr-dev-30',
        corpusDigest: CORPUS_HASH,
        scorerVersion: 'strict-pages-v2',
        metrics: { totalCases: 30, passedCases: 30, wrongTopPages: 0, extraPages: 0, falseRefusals: 0, negativeTotal: 6 },
        reportDigest: REPORT_HASH,
        passed: true,
        stepUpConfirmed: true,
        reason: 'partial negative slice',
      },
    }),
    { kind: 'record_evaluation_run', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(partialNeg.status, 422);
  const partialNegBody = await partialNeg.json();
  assert.ok(partialNegBody.errors.includes('negativeTotal_and_negativeRejected_must_be_paired'));
});

test('evaluator happy paths and SQL error status mappings work cleanly', async () => {
  const client = fakeClient({
    role: 'evaluator',
    rpcMap: {
      course_ai_admin_list_release_governance: {
        data: { actorRole: 'evaluator', revisionId: REV_ID, evaluationRuns: [], releaseApprovals: [] },
        error: null,
      },
      course_ai_admin_record_evaluation_run: {
        data: { evaluationRunId: EVAL_ID, revisionId: REV_ID, passed: true, reviewBinding: BINDING },
        error: null,
      },
      course_ai_admin_record_release_approval: (args) => {
        if (args.p_rationale === 'self-authored') {
          return { data: { error: 'separation_of_duties_violation' }, error: null };
        }
        if (args.p_rationale === 'stale-binding') {
          return { data: { error: 'binding_mismatch', currentReviewBinding: 'f'.repeat(64) }, error: null };
        }
        return { data: { approvalId: '44444444-4444-4444-8444-444444444444', decision: args.p_decision }, error: null };
      },
    },
  });

  const govRes = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/governance?limit=10`),
    { kind: 'list_release_governance', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(govRes.status, 200);

  const evalRes = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/evaluations`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        corpusId: 'fr-dev-30',
        corpusDigest: CORPUS_HASH,
        scorerVersion: 'strict-pages-v2',
        metrics: { totalCases: 30, passedCases: 30, wrongTopPages: 0, extraPages: 0, falseRefusals: 0 },
        reportDigest: REPORT_HASH,
        passed: true,
        stepUpConfirmed: true,
        reason: 'strict-pages-v2 verified',
      },
    }),
    { kind: 'record_evaluation_run', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(evalRes.status, 201);

  const apprOk = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        evaluationRunId: EVAL_ID,
        decision: 'approved',
        stepUpConfirmed: true,
        rationale: 'four-eyes sign-off verified',
      },
    }),
    { kind: 'record_release_approval', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(apprOk.status, 201);

  const sod = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        evaluationRunId: EVAL_ID,
        decision: 'approved',
        stepUpConfirmed: true,
        rationale: 'self-authored',
      },
    }),
    { kind: 'record_release_approval', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(sod.status, 403);

  const mismatch = await handleAdminStudioApi(
    makeReq(`http://127.0.0.1:3000/api/admin/ai/revisions/${REV_ID}/approvals`, {
      method: 'POST',
      body: {
        expectedGeneration: 0,
        expectedBinding: BINDING,
        evaluationRunId: null,
        decision: 'rejected',
        stepUpConfirmed: true,
        rationale: 'stale-binding',
      },
    }),
    { kind: 'record_release_approval', revisionId: REV_ID },
    async () => client,
  );
  assert.equal(mismatch.status, 409);
});
