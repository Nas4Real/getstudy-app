import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  execTargetPsqlAsync,
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psqlSync(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

async function psqlAsync(sql) {
  return execTargetPsqlAsync(target, sql, { flags: ['-qAt'] });
}

function parseJsonLine(raw) {
  const line = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('{') || l.startsWith('['));
  assert.ok(line, `expected JSON line in output, got: ${raw}`);
  return JSON.parse(line);
}

function claimsSql(userId, sessionId) {
  return `set local role authenticated; set local request.jwt.claims = '${JSON.stringify({
    sub: userId,
    session_id: sessionId,
    is_anonymous: false,
  })}';`;
}

function resolveServiceRoleKey() {
  if (process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY.trim()) {
    return process.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  }
  const cli = process.env.SUPABASE_CLI || 'supabase';
  const workdir = process.env.GETSTUDY_TEST_WORKDIR || process.cwd();
  const out = execFileSync(cli, ['status', '-o', 'json'], {
    cwd: workdir,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32' && !cli.endsWith('.exe'),
  });
  const parsed = JSON.parse(out);
  return parsed.SECRET_KEY || parsed.SERVICE_ROLE_KEY || '';
}

function provisionLedgerFixture(t) {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const endpointId = `ep-fi-${suffix}`;
  const userId = randomUUID();
  const periodKey = new Date().toISOString().slice(0, 7);
  const runId = randomUUID();
  const prevExternalDisabled = psqlSync(
    `select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`,
  );
  const savedActive = JSON.parse(
    psqlSync(
      `select json_build_object('generation', generation, 'active_revision_id', active_revision_id) from course_ai.active_configs where environment = 'local';`,
    ),
  );
  const prevActivePolicyId = psqlSync(
    `select policy_id::text from course_ai.budget_policies where period_key = '${periodKey}' and active limit 1;`,
  );

  t.after(() => {
    const restoreActiveRev = savedActive.active_revision_id
      ? `'${savedActive.active_revision_id}'::uuid`
      : 'null';
    psqlSync(`
      begin;
      delete from course_ai.ledger_attempts where user_id = '${userId}'::uuid or endpoint_id = '${endpointId}';
      delete from course_ai.account_quotas where user_id = '${userId}'::uuid;
      update course_ai.active_configs
         set generation = ${Number(savedActive.generation)},
             active_revision_id = ${restoreActiveRev},
             updated_at = statement_timestamp()
       where environment = 'local';
      delete from course_ai.config_revisions
       where config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}';
      delete from course_ai.budget_policies where approved_by = 'fault-injection-test-${suffix}';
      ${prevActivePolicyId ? `update course_ai.budget_policies set active = true where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
      delete from course_ai.endpoint_approvals where endpoint_id = '${endpointId}';
      update course_ai.emergency_controls
         set disabled = ${prevExternalDisabled === 't' ? 'true' : 'false'},
             updated_at = statement_timestamp()
       where control_key = 'external_inference_disabled';
      commit;
    `);
  });

  const setup = parseJsonLine(
    psqlSync(`
      begin;
      ${prevActivePolicyId ? `update course_ai.budget_policies set active = false where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
      insert into course_ai.endpoint_approvals (
        endpoint_id, provider, model_revision, modality, capability_class,
        region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
        input_nano_usd_per_token, output_nano_usd_per_token,
        max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
      ) values (
        '${endpointId}', 'openrouter-test', 'test/model-fi', 'text', 'routine_tutor',
        'eu-west', 'zero_retention', true, false, true,
        1000, 1000, 100, 1000000, 5, 'approved', 'fault-injection-test-${suffix}', now(), now() + interval '1 day'
      );

      insert into course_ai.config_revisions (
        environment, version_number, draft_revision, status, config_json, config_sha256,
        validation_passed, created_by, updated_by, published_by, published_at
      )
      select
        'local',
        coalesce((select max(version_number) from course_ai.config_revisions where environment = 'local'), 0) + 1,
        1,
        'published',
        cfg,
        encode(sha256(convert_to(cfg::text, 'UTF8')), 'hex'),
        true,
        '${userId}'::uuid, '${userId}'::uuid, '${userId}'::uuid, now()
      from (
        select jsonb_build_object(
          'schemaVersion', 'ai-studio-config-v1',
          'routing', jsonb_build_object('routineTutorEndpointId', '${endpointId}', 'routineTutorBackupEndpointId', null),
          'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
          'prompts', jsonb_build_object('courseExplainerVersion', 'v1.0.0'),
          'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
          'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', false),
          'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
        ) as cfg
      ) s;

      update course_ai.config_revisions r
         set evaluated_generation = a.generation,
             evaluated_binding = course_ai.review_binding(r, a.generation),
             passing_report_sha256 = repeat('c', 64)
        from course_ai.active_configs a
       where r.environment = 'local'
         and r.config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}'
         and a.environment = 'local';

      update course_ai.active_configs
         set generation = generation + 1,
             active_revision_id = (
               select revision_id from course_ai.config_revisions
               where environment = 'local'
                 and config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}'
               order by version_number desc limit 1
             ),
             updated_at = statement_timestamp()
       where environment = 'local';

      insert into course_ai.budget_policies (
        period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
        default_account_cap_micro_usd, active, approved_by, approved_at,
        runtime_environment,
        account_rpm, account_tpm, account_concurrency,
        provider_rpm, provider_tpm, provider_concurrency,
        global_rpm, global_tpm, global_concurrency
      ) values (
        '${periodKey}', 100000, 50000, 50000, 10000, true, 'fault-injection-test-${suffix}', now(),
        'local',
        100, 1000000, 5,
        100, 1000000, 5,
        100, 1000000, 5
      );

      update course_ai.emergency_controls
         set disabled = false, updated_at = statement_timestamp()
       where control_key = 'external_inference_disabled';

      select json_build_object(
        'revisionId', (select active_revision_id from course_ai.active_configs where environment = 'local'),
        'policyId', (select policy_id from course_ai.budget_policies where approved_by = 'fault-injection-test-${suffix}' and active limit 1)
      );
      commit;
    `),
  );

  return { suffix, endpointId, userId, periodKey, runId, ...setup };
}

function reserveAttempt(fx, { key, hash }) {
  return parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_reserve_attempt(
        '${fx.userId}'::uuid, '${fx.runId}'::uuid, null::uuid,
        '${fx.endpointId}', 'tutor', 'student_pool',
        '${fx.periodKey}', '${hash}', '${key}',
        1000, 500
      )::text;
      commit;
    `),
  );
}

test('Fault #5 (C41): abandoned reserved attempt is swept to terminal released, freeing budget hold and blocking subsequent claim/settle', async (t) => {
  const fx = provisionLedgerFixture(t);

  const reserved = reserveAttempt(fx, { key: `fi5-${fx.suffix}`, hash: 'a'.repeat(64) });
  assert.equal(reserved.state, 'reserved', JSON.stringify(reserved));
  assert.ok(reserved.attemptId, JSON.stringify(reserved));

  const heldBefore = Number(
    psqlSync(
      `select coalesce(sum(reserved_attempts_micro_usd), 0)::bigint from course_ai.account_active_holds where user_id = '${fx.userId}'::uuid;`,
    ),
  );
  assert.equal(heldBefore, 1500);

  // Simulate process crash after reservation, before dispatch claim
  psqlSync(`
    update course_ai.ledger_attempts
       set updated_at = clock_timestamp() - interval '120 seconds'
     where attempt_id = '${reserved.attemptId}'::uuid;
  `);

  const swept = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_sweep_stale_ledger_attempts(45, 90, 50)::text;
      commit;
    `),
  );
  assert.equal(swept.releasedReservedCount, 1, JSON.stringify(swept));
  assert.equal(swept.quarantinedSendingCount, 0, JSON.stringify(swept));

  const heldAfter = Number(
    psqlSync(
      `select coalesce(sum(reserved_attempts_micro_usd), 0)::bigint from course_ai.account_active_holds where user_id = '${fx.userId}'::uuid;`,
    ),
  );
  assert.equal(heldAfter, 0, 'releasing an abandoned reserved attempt must free its budget hold');

  const lateClaim = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_claim_dispatch('${reserved.attemptId}'::uuid, '${fx.userId}'::uuid)::text;
      commit;
    `),
  );
  assert.equal(lateClaim.error, 'already_dispatched', JSON.stringify(lateClaim));
  assert.equal(lateClaim.state, 'released', JSON.stringify(lateClaim));

  const lateSettle = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_settle_attempt(
        '${reserved.attemptId}'::uuid, 'rcpt-late-${fx.suffix}', 100, 50, 'settled', 200, null
      )::text;
      commit;
    `),
  );
  assert.equal(lateSettle.error, 'already_released', JSON.stringify(lateSettle));
});

test('Fault #6 (H22): stale sending attempt quarantines without poisoning shared endpoint and accepts authoritative late settlement', async (t) => {
  const fx = provisionLedgerFixture(t);

  // Attempt 1: stale sending swept -> uncertain_quarantined (stale_sweep) -> late authoritative settle succeeds
  const res1 = reserveAttempt(fx, { key: `fi6-a-${fx.suffix}`, hash: 'b'.repeat(64) });
  assert.equal(res1.state, 'reserved', JSON.stringify(res1));

  const claim1 = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_claim_dispatch('${res1.attemptId}'::uuid, '${fx.userId}'::uuid)::text;
      commit;
    `),
  );
  assert.equal(claim1.state, 'sending', JSON.stringify(claim1));

  psqlSync(`
    update course_ai.ledger_attempts
       set updated_at = clock_timestamp() - interval '90 seconds'
     where attempt_id = '${res1.attemptId}'::uuid;
  `);

  const swept = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_sweep_stale_ledger_attempts(45, 90, 50)::text;
      commit;
    `),
  );
  assert.equal(swept.quarantinedSendingCount, 1, JSON.stringify(swept));

  const rowAfterSweep = parseJsonLine(
    psqlSync(`
      select json_build_object(
        'state', a.dispatch_state,
        'reason', a.quarantine_reason,
        'remoteOccupied', a.remote_occupied,
        'reconcileAttempts', a.reconciliation_attempts,
        'hasDeadline', a.reconciliation_deadline_at is not null,
        'endpointStatus', e.approval_status,
        'held', coalesce((select sum(reserved_attempts_micro_usd) from course_ai.account_active_holds where user_id = '${fx.userId}'::uuid), 0)
      )
      from course_ai.ledger_attempts a
      join course_ai.endpoint_approvals e on e.endpoint_id = a.endpoint_id
      where a.attempt_id = '${res1.attemptId}'::uuid;
    `),
  );
  assert.equal(rowAfterSweep.state, 'uncertain_quarantined');
  assert.equal(rowAfterSweep.reason, 'stale_sweep');
  assert.equal(rowAfterSweep.remoteOccupied, true);
  assert.equal(rowAfterSweep.reconcileAttempts, 1);
  assert.equal(rowAfterSweep.hasDeadline, true);
  assert.equal(rowAfterSweep.endpointStatus, 'approved', 'stale sweep must NOT quarantine shared endpoint_approvals');
  assert.equal(Number(rowAfterSweep.held), 1500, 'stale sweep must preserve budget hold until reconciled');

  // Late authoritative provider receipt arrives after sweep
  const lateSettle = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_settle_attempt(
        '${res1.attemptId}'::uuid, 'gen-late-auth-${fx.suffix}', 400, 100, 'settled', 200, null
      )::text;
      commit;
    `),
  );
  assert.equal(lateSettle.state, 'settled', JSON.stringify(lateSettle));
  assert.equal(lateSettle.lateSettlement, true, JSON.stringify(lateSettle));
  assert.equal(Number(lateSettle.settledMicroUsd), 500);

  const balancesAfterLate = parseJsonLine(
    psqlSync(`
      select json_build_object(
        'held', coalesce((select sum(reserved_attempts_micro_usd) from course_ai.account_active_holds where user_id = '${fx.userId}'::uuid), 0),
        'settled', coalesce((select sum(settled_micro_usd) from course_ai.account_period_settled where period_key = '${fx.periodKey}' and user_id = '${fx.userId}'::uuid), 0)
      );
    `),
  );
  assert.equal(Number(balancesAfterLate.held), 0);
  assert.equal(Number(balancesAfterLate.settled), 500);

  // Attempt 2: explicit provider 'uncertain' still requires manual reconciliation (never auto-settled)
  const res2 = reserveAttempt(fx, { key: `fi6-b-${fx.suffix}`, hash: 'c'.repeat(64) });
  assert.equal(res2.state, 'reserved', JSON.stringify(res2));
  psqlSync(`
    begin;
    set local role service_role;
    select public.course_ai_claim_dispatch('${res2.attemptId}'::uuid, '${fx.userId}'::uuid);
    select public.course_ai_settle_attempt('${res2.attemptId}'::uuid, null, 0, 0, 'uncertain', 502, null);
    commit;
  `);
  const blockedSettle = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_settle_attempt(
        '${res2.attemptId}'::uuid, 'gen-should-block-${fx.suffix}', 400, 100, 'settled', 200, null
      )::text;
      commit;
    `),
  );
  assert.equal(blockedSettle.error, 'requires_reconciliation', JSON.stringify(blockedSettle));
});

test('Fault #7 (C42): sweeper overlap lock skips busy safely and subsequent invocation completes bounded recovery (plus HTTP route check when app server runs)', async (t) => {
  const fx = provisionLedgerFixture(t);

  // Create 3 stale reserved attempts
  for (let i = 0; i < 3; i += 1) {
    const r = reserveAttempt(fx, {
      key: `fi7-${i}-${fx.suffix}`,
      hash: String(i + 1).padStart(64, 'd'),
    });
    assert.equal(r.state, 'reserved', JSON.stringify(r));
    psqlSync(`
      update course_ai.ledger_attempts
         set updated_at = clock_timestamp() - interval '120 seconds'
       where attempt_id = '${r.attemptId}'::uuid;
    `);
  }

  // Hold overlap lock (7151221, 2) on Connection A -> verify lock is acquired, then concurrent sweep skips cleanly with 'busy'
  const blocker = psqlAsync(`
    begin;
    select pg_advisory_xact_lock(7151221, 2);
    select pg_sleep(1.5);
    commit;
  `);
  for (let i = 0; i < 30; i += 1) {
    const held = Number(
      psqlSync(`select count(*)::int from pg_locks where locktype = 'advisory' and classid = 7151221 and objid = 2 and granted;`),
    );
    if (held >= 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const busyRes = parseJsonLine(
    await psqlAsync(`
      begin;
      set local role service_role;
      select public.course_ai_sweep_stale_ledger_attempts(45, 90, 2)::text;
      commit;
    `),
  );
  assert.equal(busyRes.skipped, 'busy', JSON.stringify(busyRes));
  await blocker;

  // Verify bounded batch continuation directly (batch limit 2 -> releases 2 with hasMore=true)
  const b1 = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select public.course_ai_sweep_stale_ledger_attempts(45, 90, 2)::text;
      commit;
    `),
  );
  assert.equal(b1.releasedReservedCount, 2, JSON.stringify(b1));
  assert.equal(b1.hasMore, true, JSON.stringify(b1));

  // Subsequent invocation finishes remaining 1 row (via live HTTP route when app server runs, or SQL fallback in DB-only CI)
  const appUrl = process.env.GETSTUDY_APP_URL;
  const cronSecret = process.env.CRON_SECRET;
  if (appUrl && cronSecret) {
    const unauth = await fetch(`${appUrl}/api/ops/reconcile-ai-ledger`, { method: 'POST' });
    assert.equal(unauth.status, 404, 'unauthenticated reconcile call must fail closed with 404');

    const badToken = await fetch(`${appUrl}/api/ops/reconcile-ai-ledger`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badToken.status, 404);

    const okRes = await fetch(`${appUrl}/api/ops/reconcile-ai-ledger`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cronSecret}` },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.releasedReservedCount, 1, JSON.stringify(body));
    assert.equal(body.batchesExecuted, 1, JSON.stringify(body));
    assert.equal(body.hasMore, false, JSON.stringify(body));
  } else {
    const b2 = parseJsonLine(
      psqlSync(`
        begin;
        set local role service_role;
        select public.course_ai_sweep_stale_ledger_attempts(45, 90, 2)::text;
        commit;
      `),
    );
    assert.equal(b2.releasedReservedCount, 1, JSON.stringify(b2));
    assert.equal(b2.hasMore, false, JSON.stringify(b2));
  }
});

test('Fault #8 (C43): PostgREST-hoisted lock_timeout cancels lock-blocked course_ai_reserve_attempt over real Supabase HTTP', async (t) => {
  const fx = provisionLedgerFixture(t);
  const serviceRoleKey = resolveServiceRoleKey();
  assert.ok(target.apiUrl && serviceRoleKey, 'local disposable PostgREST API URL and service key are required');

  // Hold canonical global ledger advisory lock (7151221, 1) on Connection A for 5s and wait until pg_locks proves it is held
  const blocker = psqlAsync(`
    begin;
    select pg_advisory_xact_lock(7151221, 1);
    select pg_sleep(5.0);
    commit;
  `);
  let lockObserved = false;
  for (let i = 0; i < 30; i += 1) {
    const held = Number(
      psqlSync(`select count(*)::int from pg_locks where locktype = 'advisory' and classid = 7151221 and objid = 1 and granted;`),
    );
    if (held >= 1) {
      lockObserved = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(lockObserved, true, 'blocker connection must hold advisory lock (7151221, 1) before HTTP RPC call');

  const startedAt = Date.now();
  const res = await fetch(`${target.apiUrl}/rest/v1/rpc/course_ai_reserve_attempt`, {
    method: 'POST',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      p_user_id: fx.userId,
      p_run_id: fx.runId,
      p_job_id: null,
      p_endpoint_id: fx.endpointId,
      p_capability: 'tutor',
      p_quota_group: 'student_pool',
      p_period_key: fx.periodKey,
      p_payload_sha256: 'e'.repeat(64),
      p_idempotency_key: `fi8-${fx.suffix}`,
      p_est_input_tokens: 1000,
      p_est_output_tokens: 500,
    }),
  });
  const elapsedMs = Date.now() - startedAt;
  const errBody = await res.json();
  await blocker;

  assert.notEqual(res.status, 200, `expected lock timeout error, got HTTP 200: ${JSON.stringify(errBody)}`);
  assert.equal(
    errBody.code,
    '55P03',
    `expected Postgres lock_not_available (55P03) via PostgREST-hoisted lock_timeout, got: ${JSON.stringify(errBody)}`,
  );
  assert.ok(
    elapsedMs >= 1500 && elapsedMs < 4200,
    `expected cancellation around 2000ms hoisted lock_timeout (before 4500ms blocker release), got ${elapsedMs}ms`,
  );
});

test('Fault #11 (C08, C46): durable token-fenced PDF leases reject stale/legacy publishers, cap max lease lifetime, and release atomically', async (t) => {
  const userId = randomUUID();
  const docId = randomUUID();
  const objId = randomUUID();
  const sha = 'f'.repeat(64);
  const pagesJson = JSON.stringify([{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }]);
  const passagesA = JSON.stringify([{ page_number: 1, passage_number: 1, passage: 'Stale worker A passage' }]);
  const passagesB = JSON.stringify([{ page_number: 1, passage_number: 1, passage: 'Authoritative worker B passage' }]);

  t.after(() => {
    psqlSync(`
      begin;
      set local storage.allow_delete_query = 'true';
      delete from storage.objects where id = '${objId}'::uuid;
      delete from public.documents where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
  });

  psqlSync(`
    begin;
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
    insert into public.documents (id, owner_id, title, file_name, category)
    values ('${docId}'::uuid, '${userId}'::uuid, 'Lease Test PDF', 'lease.pdf', 'course_notes');
    set local role authenticated;
    set local "request.jwt.claim.sub" = '${userId}';
    insert into storage.objects (id, bucket_id, name, version, metadata)
    values (
      '${objId}'::uuid,
      'study-documents',
      '${userId}/${docId}',
      'lease-v1',
      '{"mimetype":"application/pdf"}'::jsonb
    );
    commit;
  `);

  // Worker A claims v3 token lease
  const claimA = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v3('worker-a', 30, 60) j
      where j.document_id = '${docId}'::uuid;
      commit;
    `),
  );
  assert.equal(claimA.attempt, 1);
  assert.ok(claimA.lease_token);
  assert.equal(claimA.owner_id, userId);

  // Legacy un-tokenized worker MUST be fenced out while require_token=true lease is active
  const legacyRenew = psqlSync(`
    begin;
    set local role service_role;
    select public.renew_pdf_index_job(${claimA.job_id}, 1);
    commit;
  `);
  assert.equal(legacyRenew, 'f');

  const legacyPublish = psqlSync(`
    begin;
    set local role service_role;
    select coalesce(public.publish_pdf_evidence_job(
      ${claimA.job_id}, 1, '${passagesA}'::jsonb, null, '${sha}', '${pagesJson}'::jsonb
    )::text, 'NULL');
    commit;
  `);
  assert.equal(legacyPublish, 'NULL', 'legacy publish_pdf_evidence_job must be fenced out of v3 token leases');

  const legacyFinish = psqlSync(`
    begin;
    set local role service_role;
    select public.finish_pdf_index_job(${claimA.job_id}, 1, 'done');
    commit;
  `);
  assert.equal(legacyFinish, 'f', 'legacy finish_pdf_index_job must be fenced out of v3 token leases');

  // Direct service_role call to document_internal.commit_staged_pdf_evidence_job must be denied
  await assert.rejects(
    psqlAsync(`
      begin;
      set local role service_role;
      select document_internal.commit_staged_pdf_evidence_job(${claimA.job_id}, 1, '${sha}', '${pagesJson}'::jsonb);
      commit;
    `),
    /permission denied|42501/i,
  );

  // Simulate OCR overrun past lease expiry -> Worker B reclaims job (attempt=2, tokenB)
  psqlSync(`
    update pgmq.q_getstudy_pdf_index
       set vt = clock_timestamp() - interval '2 seconds'
     where msg_id = ${claimA.job_id};
    update document_internal.active_index_leases
       set expires_at = clock_timestamp() - interval '2 seconds'
     where job_id = ${claimA.job_id};
  `);

  const claimB = parseJsonLine(
    psqlSync(`
      begin;
      set local role service_role;
      select to_jsonb(j)::text from public.claim_pdf_index_job_v3('worker-b', 30, 60) j
      where j.document_id = '${docId}'::uuid;
      commit;
    `),
  );
  assert.equal(claimB.job_id, claimA.job_id);
  assert.equal(claimB.attempt, 2);
  assert.notEqual(claimB.lease_token, claimA.lease_token);

  // Worker A's stale token MUST fail renew, publish, and finish
  assert.equal(
    psqlSync(`
      begin;
      set local role service_role;
      select public.renew_pdf_index_lease(${claimA.job_id}, 1, '${claimA.lease_token}'::uuid, 60);
      commit;
    `),
    'f',
  );
  assert.equal(
    psqlSync(`
      begin;
      set local role service_role;
      select coalesce(public.publish_pdf_evidence_lease(
        ${claimA.job_id}, 1, '${claimA.lease_token}'::uuid,
        '${passagesA}'::jsonb, null, '${sha}', '${pagesJson}'::jsonb
      )::text, 'NULL');
      commit;
    `),
    'NULL',
  );
  assert.equal(
    psqlSync(`
      begin;
      set local role service_role;
      select public.finish_pdf_index_lease(${claimA.job_id}, 1, '${claimA.lease_token}'::uuid, 'done');
      commit;
    `),
    'f',
  );

  // max_lease_expires_at cap prevents infinite renewal
  psqlSync(`
    update document_internal.active_index_leases
       set max_lease_expires_at = clock_timestamp() - interval '1 second',
           expires_at = clock_timestamp() - interval '1 second'
     where job_id = ${claimB.job_id};
  `);
  assert.equal(
    psqlSync(`
      begin;
      set local role service_role;
      select public.renew_pdf_index_lease(${claimB.job_id}, 2, '${claimB.lease_token}'::uuid, 60);
      commit;
    `),
    'f',
    'renewal must fail once max_lease_expires_at is exhausted',
  );

  // Restore Worker B active lease window -> Worker B publishes cleanly and releases lease atomically
  psqlSync(`
    update document_internal.active_index_leases
       set max_lease_expires_at = clock_timestamp() + interval '10 minutes',
           expires_at = clock_timestamp() + interval '3 minutes'
     where job_id = ${claimB.job_id};
  `);
  const publishedCount = Number(
    psqlSync(`
      begin;
      set local role service_role;
      select public.publish_pdf_evidence_lease(
        ${claimB.job_id}, 2, '${claimB.lease_token}'::uuid,
        '${passagesB}'::jsonb, null, '${sha}', '${pagesJson}'::jsonb
      );
      commit;
    `),
  );
  assert.equal(publishedCount, 1);

  const remainingLeases = Number(
    psqlSync(`select count(*)::int from document_internal.active_index_leases where job_id = ${claimB.job_id};`),
  );
  assert.equal(remainingLeases, 0, 'publication must release active_index_leases row atomically');

  const storedText = psqlSync(`select passage from public.document_pdf_passages where document_id = '${docId}'::uuid;`);
  assert.equal(storedText, 'Authoritative worker B passage');
});

test('Fault #14 (C07, C44): verify_assistant_input_manifest revokes answer when ANY supplied evidence document (even uncited), privacy epoch, memory state, or session changes', async (t) => {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const doc1 = randomUUID();
  const doc2 = randomUUID();
  const obj1 = randomUUID();
  const obj2 = randomUUID();
  const sha1 = '1'.repeat(64);
  const sha2 = '2'.repeat(64);
  const pagesJson = JSON.stringify([{ page: 1, width: 612, height: 792, rotation: 0, regions: [] }]);

  t.after(() => {
    psqlSync(`
      begin;
      set local storage.allow_delete_query = 'true';
      delete from storage.objects where id in ('${obj1}'::uuid, '${obj2}'::uuid);
      delete from public.documents where owner_id = '${userId}'::uuid;
      delete from auth.users where id = '${userId}'::uuid;
      commit;
    `);
  });

  psqlSync(`
    begin;
    insert into auth.users (id, created_at, is_anonymous) values ('${userId}'::uuid, now(), false);
    insert into auth.sessions (id, user_id, not_after) values ('${sessionId}'::uuid, '${userId}'::uuid, now() + interval '1 hour');
    insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
    values ('${userId}'::uuid, 5, true, clock_timestamp())
    on conflict (owner_id) do update set privacy_epoch = 5, memory_enabled = true;

    insert into public.documents (id, owner_id, title, file_name, category) values
      ('${doc1}'::uuid, '${userId}'::uuid, 'Cited Doc', 'cited.pdf', 'course_notes'),
      ('${doc2}'::uuid, '${userId}'::uuid, 'Uncited Context Doc', 'uncited.pdf', 'course_notes');

    set local role authenticated;
    set local "request.jwt.claim.sub" = '${userId}';
    insert into storage.objects (id, bucket_id, name, version, metadata) values
      ('${obj1}'::uuid, 'study-documents', '${userId}/${doc1}', 'ver-1', '{"mimetype":"application/pdf"}'::jsonb),
      ('${obj2}'::uuid, 'study-documents', '${userId}/${doc2}', 'ver-2', '{"mimetype":"application/pdf"}'::jsonb);
    reset role;

    insert into document_internal.page_evidence (document_id, owner_id, storage_object_id, storage_version, source_sha256, pages) values
      ('${doc1}'::uuid, '${userId}'::uuid, '${obj1}'::uuid, 'ver-1', '${sha1}', '${pagesJson}'::jsonb),
      ('${doc2}'::uuid, '${userId}'::uuid, '${obj2}'::uuid, 'ver-2', '${sha2}', '${pagesJson}'::jsonb);
    commit;
  `);

  // 1. Both supplied documents valid + epoch matches + memory enabled -> authorized
  const okRes = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid, '${doc2}'::uuid],
        array['ver-1', 'ver-2'],
        array['${sha1}', '${sha2}'],
        5,
        true
      )::text;
      commit;
    `),
  );
  assert.equal(okRes.authorized, true, JSON.stringify(okRes));
  assert.equal(okRes.checkedDocuments, 2);

  // 2. Revoke doc2 (supplied to model, even if model only cites doc1!) -> evidence_revoked
  psqlSync(`
    begin;
    set local storage.allow_delete_query = 'true';
    delete from storage.objects where id = '${obj2}'::uuid;
    delete from public.documents where id = '${doc2}'::uuid;
    commit;
  `);
  const afterDoc2Delete = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid, '${doc2}'::uuid],
        array['ver-1', 'ver-2'],
        array['${sha1}', '${sha2}'],
        5,
        true
      )::text;
      commit;
    `),
  );
  assert.equal(afterDoc2Delete.authorized, false);
  assert.equal(afterDoc2Delete.reason, 'evidence_revoked');

  // 3. Version mismatch on doc1 -> evidence_revoked
  const versionMismatch = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid],
        array['ver-stale'],
        array['${sha1}'],
        5,
        true
      )::text;
      commit;
    `),
  );
  assert.equal(versionMismatch.authorized, false);
  assert.equal(versionMismatch.reason, 'evidence_revoked');

  // 4. Privacy epoch bump (clear_ai_tutor_preferences) -> privacy_epoch_changed
  psqlSync(`
    begin;
    ${claimsSql(userId, sessionId)}
    select public.clear_ai_tutor_preferences();
    commit;
  `);
  const afterClear = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid],
        array['ver-1'],
        array['${sha1}'],
        5,
        false
      )::text;
      commit;
    `),
  );
  assert.equal(afterClear.authorized, false);
  assert.equal(afterClear.reason, 'privacy_epoch_changed');
  assert.ok(Number(afterClear.livePrivacyEpoch) > 5);

  // 5. Disable memory -> memory_disabled when require_memory_enabled = true
  psqlSync(`
    begin;
    ${claimsSql(userId, sessionId)}
    select public.disable_ai_memory_privacy();
    commit;
  `);
  const liveEpoch = Number(
    psqlSync(`select privacy_epoch from course_ai.owner_privacy_state where owner_id = '${userId}'::uuid;`),
  );
  const afterDisable = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid],
        array['ver-1'],
        array['${sha1}'],
        ${liveEpoch},
        true
      )::text;
      commit;
    `),
  );
  assert.equal(afterDisable.authorized, false);
  assert.equal(afterDisable.reason, 'memory_disabled');

  // 6. Revoke auth.sessions -> session_revoked
  psqlSync(`delete from auth.sessions where id = '${sessionId}'::uuid;`);
  const afterLogout = parseJsonLine(
    psqlSync(`
      begin;
      ${claimsSql(userId, sessionId)}
      select public.verify_assistant_input_manifest(
        array['${doc1}'::uuid],
        array['ver-1'],
        array['${sha1}'],
        ${liveEpoch},
        false
      )::text;
      commit;
    `),
  );
  assert.equal(afterLogout.authorized, false);
  assert.equal(afterLogout.reason, 'session_revoked');
});
