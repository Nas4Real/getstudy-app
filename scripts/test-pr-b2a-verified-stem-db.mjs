import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  execTargetPsqlAsync,
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
}

async function psqlAsync(sql) {
  return (await execTargetPsqlAsync(target, sql, { flags: ['-qAt'] })).trim();
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseJson(raw) {
  const lines = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['));
  const line = lines.at(-1);
  assert.ok(line, `expected JSON output, got: ${raw}`);
  return JSON.parse(line);
}

function authClaimsSql(userId, sessionId) {
  const jwt = JSON.stringify({
    sub: userId,
    role: 'authenticated',
    session_id: sessionId,
    aal: 'aal1',
    is_anonymous: false,
  });
  return `
    set local role authenticated;
    select set_config('request.jwt.claims', '${jwt.replace(/'/g, "''")}', true);
    select set_config('request.jwt.claim.sub', '${userId}', true);
    select set_config('request.jwt.claim.role', 'authenticated', true);
  `;
}

function seedUser(userId, sessionId, { fixture = false } = {}) {
  const appMeta = fixture ? '{"getstudy_ai_fixture":true}' : '{}';
  psql(`
    begin;
    insert into auth.users (id, email, created_at, is_anonymous, raw_app_meta_data)
    values ('${userId}'::uuid, 'v83-${userId.slice(0, 8)}@example.test', now(), false, '${appMeta}'::jsonb);
    insert into auth.sessions (id, user_id, created_at, updated_at, aal, not_after)
    values ('${sessionId}'::uuid, '${userId}'::uuid, now(), now(), 'aal1'::auth.aal_level, now() + interval '2 hours');
    insert into public.profiles (id, time_zone) values ('${userId}'::uuid, 'Africa/Tunis') on conflict (id) do nothing;
    commit;
  `);
}

function cleanupUsers(userIds) {
  const list = userIds.map((id) => `'${id}'::uuid`).join(',');
  const storageFilter = userIds.map((id) => `name like '${id}/%'`).join(' or ');
  psql(`
    begin;
    set local storage.allow_delete_query = 'true';
    delete from course_ai.v83_workflow_outbox where owner_id in (${list});
    delete from storage.objects where bucket_id = 'study-documents' and (${storageFilter});
    delete from public.documents where owner_id in (${list});
    delete from auth.users where id in (${list});
    commit;
  `);
}

test('PR B2a DB Security: 7 RLS-forced tables, SECURITY INVOKER public wrappers, least-privilege RPC grants', () => {
  const rls = JSON.parse(
    psql(`
      select json_agg(json_build_object(
        'table', c.relname,
        'rls', c.relrowsecurity,
        'force', c.relforcerowsecurity,
        'authSel', has_table_privilege('authenticated', format('course_ai.%I', c.relname), 'SELECT')
      ) order by c.relname)::text
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'course_ai'
        and c.relname in (
          'v83_runs', 'v83_input_manifests', 'v83_workflow_bindings',
          'v83_stage_checkpoints', 'v83_answer_revisions', 'v83_check_receipts', 'v83_run_events'
        );
    `),
  );
  assert.equal(rls.length, 7);
  for (const row of rls) {
    assert.equal(row.rls, true, `${row.table} must enable RLS`);
    assert.equal(row.force, true, `${row.table} must FORCE RLS`);
    assert.equal(row.authSel, false, `${row.table} must deny direct SELECT to authenticated`);
  }

  // Confirm ZERO public.course_ai_* functions are SECURITY DEFINER (matches course_ai.test.sql pgTAP!)
  const definerCount = Number(
    psql(`
      select count(*)
      from pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname like 'course_ai_%'
        and (p.prosecdef or has_function_privilege('anon', p.oid, 'EXECUTE'));
    `),
  );
  assert.equal(definerCount, 0, 'all public.course_ai_* wrappers must be SECURITY INVOKER with zero anon access');

  const grants = JSON.parse(
    psql(`
      select json_build_object(
        'auth_create', has_function_privilege('authenticated', 'public.course_ai_v83_create_or_recover_run(uuid,text,text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text,text,text,text,integer,integer,integer)', 'EXECUTE'),
        'svc_create', has_function_privilege('service_role', 'public.course_ai_v83_create_or_recover_run(uuid,text,text,text,text,text,text,jsonb,jsonb,jsonb,text,text,text,text,text,text,integer,integer,integer)', 'EXECUTE'),
        'auth_publish', has_function_privilege('authenticated', 'public.course_ai_v83_publish_run(uuid,uuid,uuid,text,integer,text)', 'EXECUTE'),
        'svc_publish', has_function_privilege('service_role', 'public.course_ai_v83_publish_run(uuid,uuid,uuid,text,integer,text)', 'EXECUTE'),
        'auth_get', has_function_privilege('authenticated', 'public.course_ai_v83_get_run(uuid)', 'EXECUTE'),
        'anon_get', has_function_privilege('anon', 'public.course_ai_v83_get_run(uuid)', 'EXECUTE'),
        'auth_list', has_function_privilege('authenticated', 'public.course_ai_v83_list_conversation_runs(text,integer)', 'EXECUTE'),
        'auth_cancel', has_function_privilege('authenticated', 'public.course_ai_v83_cancel_student_run(uuid,text)', 'EXECUTE')
      )::text;
    `),
  );
  assert.equal(grants.auth_create, false);
  assert.equal(grants.svc_create, true);
  assert.equal(grants.auth_publish, false);
  assert.equal(grants.svc_publish, true);
  assert.equal(grants.auth_get, true);
  assert.equal(grants.anon_get, false);
  assert.equal(grants.auth_list, true);
  assert.equal(grants.auth_cancel, true);
});

test('PR B2a DB Lifecycle: real non-fixture student reads/cancels, concurrent idempotent recovery, payload mismatch, atomic cancel vs publish, live source revocation, GDPR export & 30d pruner', async (t) => {
  // Save & temporarily enable emergency_controls for local test execution, restoring on exit!
  const savedControls = JSON.parse(
    psql(`select json_object_agg(control_key, disabled)::text from course_ai.emergency_controls;`),
  );
  psql(`
    update course_ai.emergency_controls
       set disabled = false
     where control_key in ('global_ai_disabled', 'external_inference_disabled');
  `);

  const userReal = randomUUID();
  const sessReal = randomUUID();
  const userFixture = randomUUID();
  const sessFixture = randomUUID();
  const userB = randomUUID();
  const sessB = randomUUID();
  const docId = randomUUID();
  const objId = randomUUID();
  const objVersion = 'ver-1';
  const sourceVersion = `${objId}:${objVersion}`;

  // userReal is a REAL non-fixture student account (proves live_account_actor works for real students!)
  seedUser(userReal, sessReal, { fixture: false });
  // userFixture is used to verify course_ai_account_export (which gates on course_ai.actor())
  seedUser(userFixture, sessFixture, { fixture: true });
  seedUser(userB, sessB, { fixture: false });

  t.after(() => {
    cleanupUsers([userReal, userFixture, userB]);
    for (const [key, disabled] of Object.entries(savedControls)) {
      psql(`update course_ai.emergency_controls set disabled = ${disabled ? 'true' : 'false'} where control_key = '${key}';`);
    }
  });

  // Seed public.documents FIRST (omitting generated storage_path, valid category='course_notes'),
  // THEN storage.objects under service_role with name = '${userReal}/${docId}'!
  psql(`
    begin;
    insert into public.documents (id, owner_id, title, file_name, category)
    values ('${docId}'::uuid, '${userReal}'::uuid, 'Bac Maths Analyse', 'bac-maths.pdf', 'course_notes');
    set local role service_role;
    insert into storage.objects (id, bucket_id, name, owner, version, metadata)
    values ('${objId}'::uuid, 'study-documents', '${userReal}/${docId}', '${userReal}'::uuid, '${objVersion}', '{"size":1234,"mimetype":"application/pdf"}'::jsonb);
    commit;
  `);

  const qText = 'Étudier la limite de (x^2 - 4)/(x - 2) en 2.';
  const qDigest = sha256(qText);
  const pHash = sha256('payload-v1');
  const srcJson = JSON.stringify([{ documentId: docId, sourceVersion }]);

  // 1. Production environment MUST fail closed (`v83_disabled`)
  const prodDenied = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userReal}'::uuid, 'conv-1', 'production', 'idem-prod-1234', '${pHash}',
        '${qText}', '${qDigest}', '${srcJson}'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
      )::text;
      commit;
    `),
  );
  assert.equal(prodDenied.error, 'v83_disabled');

  // 2. Concurrent multi-tab POST with identical idempotencyKey -> ZERO 23505 error; 1 created + 1 recovered with same runId!
  const createSql = `
    begin; set local role service_role;
    select public.course_ai_v83_create_or_recover_run(
      '${userReal}'::uuid, 'conv-laptop-phone', 'local', 'idem-device-sync-1', '${pHash}',
      '${qText}', '${qDigest}', '${srcJson}'::jsonb, '[]'::jsonb, '["extrait 1"]'::jsonb,
      'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
    )::text;
    commit;
  `;
  const [rConcA, rConcB] = (await Promise.all([psqlAsync(createSql), psqlAsync(createSql)])).map(parseJson);
  assert.equal(rConcA.runId, rConcB.runId, 'Concurrent tabs must converge on exact same runId');
  assert.deepEqual([rConcA.recovered, rConcB.recovered].sort(), [false, true]);
  const created = rConcA.recovered ? rConcB : rConcA;

  // Payload mismatch rejected cleanly
  const mismatch = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userReal}'::uuid, 'conv-laptop-phone', 'local', 'idem-device-sync-1', '${sha256('DIFFERENT')}',
        '${qText}', '${qDigest}', '${srcJson}'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
      )::text;
      commit;
    `),
  );
  assert.equal(mismatch.error, 'idempotency_payload_mismatch');

  // 3. Save revision + receipts + publish Run 1 -> verify REAL non-fixture student read, cross-account isolation & post-publish cancel preservation
  const blkDigest = sha256('blk-1');
  const ansDigest = sha256('ans-1');
  const savedRev = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_save_answer_revision(
        '${created.runId}'::uuid, '${userReal}'::uuid, 1, 'ep-solver', 'qwen3', '${ansDigest}',
        '[{"blockId":"blk-1","type":"text_block","provenance":"derived","content":"La limite vaut 4."}]'::jsonb,
        '{"blk-1":"${blkDigest}"}'::jsonb, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(savedRev.ok, true);

  // Malformed receipt rejected cleanly with invalid_request (no unhandled SQL exception)
  const badRcpt = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_record_check_receipts(
        '${created.runId}'::uuid, '${savedRev.revisionId}'::uuid, '${userReal}'::uuid, 'critic',
        '[{"receiptId":"bad","role":"V2","scope":"semantic_coverage_v2","blockDigest":"not-hex"}]'::jsonb,
        'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(badRcpt.error, 'invalid_request');

  const recRcpt = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_record_check_receipts(
        '${created.runId}'::uuid, '${savedRev.revisionId}'::uuid, '${userReal}'::uuid, 'critic',
        '[{"receiptId":"rcpt-1","role":"V2","scope":"semantic_coverage_v2","checkerEndpointId":"ep-critic","checkerModelFamily":"deepseek","checkerRevision":"rev1","obligationId":"ob1","blockId":"blk-1","blockDigest":"${blkDigest}","outcome":"pass","receiptDigest":"${sha256('r1')}","residualSummary":"ok"}]'::jsonb,
        'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(recRcpt.ok, true);
  assert.equal(recRcpt.recorded, 1);

  const pub1 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_publish_run(
        '${created.runId}'::uuid, '${userReal}'::uuid, '${savedRev.revisionId}'::uuid, 'independently_checked', 1, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(pub1.published, true);

  // Authenticated REAL non-fixture student reads published run -> sourceAuthorized=true, blocks visible!
  const readOk = parseJson(
    psql(`
      begin; ${authClaimsSql(userReal, sessReal)}
      select public.course_ai_v83_get_run('${created.runId}'::uuid)::text;
      commit;
    `),
  );
  assert.equal(readOk.sourceAuthorized, true);
  assert.equal(readOk.verificationLabel, 'independently_checked');
  assert.equal(readOk.blocks.length, 1);

  const listOk = parseJson(
    psql(`
      begin; ${authClaimsSql(userReal, sessReal)}
      select public.course_ai_v83_list_conversation_runs('conv-laptop-phone', 10)::text;
      commit;
    `),
  );
  assert.equal(listOk.length, 1);
  assert.equal(listOk[0].runId, created.runId);

  // Cross-account User B gets null / empty list
  const crossGetRaw = psql(`
    begin; ${authClaimsSql(userB, sessB)}
    select coalesce(public.course_ai_v83_get_run('${created.runId}'::uuid)::text, 'NULL_RUN');
    commit;
  `);
  const crossGet = crossGetRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  assert.equal(crossGet, 'NULL_RUN');

  const crossList = parseJson(
    psql(`
      begin; ${authClaimsSql(userB, sessB)}
      select public.course_ai_v83_list_conversation_runs('conv-laptop-phone', 10)::text;
      commit;
    `),
  );
  assert.deepEqual(crossList, []);

  // Cancelling an already-published run returns alreadyPublished=true and preserves published state
  const cancelAfterPub = parseJson(
    psql(`
      begin; ${authClaimsSql(userReal, sessReal)}
      select public.course_ai_v83_cancel_student_run('${created.runId}'::uuid, 'too_late')::text;
      commit;
    `),
  );
  assert.equal(cancelAfterPub.cancelled, false);
  assert.equal(cancelAfterPub.alreadyPublished, true);

  // 4. Atomic cancel BEFORE publish blocks publication while keeping financial_state='settled'
  const run2 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userReal}'::uuid, 'conv-cancel-race', 'local', 'idem-cancel-race-2', '${sha256('p2')}',
        '${qText}', '${qDigest}', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
      )::text;
      commit;
    `),
  );
  const rev2 = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_save_answer_revision(
        '${run2.runId}'::uuid, '${userReal}'::uuid, 1, 'ep-solver', 'qwen3', '${ansDigest}',
        '[{"blockId":"blk-1","type":"text_block","provenance":"derived","content":"draft"}]'::jsonb,
        '{"blk-1":"${blkDigest}"}'::jsonb, 'settled'
      )::text;
      commit;
    `),
  );
  const cancel2 = parseJson(
    psql(`
      begin; ${authClaimsSql(userReal, sessReal)}
      select public.course_ai_v83_cancel_student_run('${run2.runId}'::uuid, 'user_stopped')::text;
      commit;
    `),
  );
  assert.equal(cancel2.cancelled, true);
  assert.equal(cancel2.financialState, 'settled');

  const blockedPub = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_publish_run(
        '${run2.runId}'::uuid, '${userReal}'::uuid, '${rev2.revisionId}'::uuid, 'independently_checked', 1, 'settled'
      )::text;
      commit;
    `),
  );
  assert.equal(blockedPub.published, false);
  assert.equal(blockedPub.reason, 'run_cancelled');

  // 5. MANDATORY LIVE SOURCE REVALIDATION ON EVERY READ: delete storage object then document -> Run 1 blocks immediately redacted!
  psql(`
    begin;
    set local storage.allow_delete_query = 'true';
    delete from storage.objects where bucket_id = 'study-documents' and name = '${userReal}/${docId}';
    delete from public.documents where id = '${docId}'::uuid;
    commit;
  `);

  const readAfterRevoke = parseJson(
    psql(`
      begin; ${authClaimsSql(userReal, sessReal)}
      select public.course_ai_v83_get_run('${created.runId}'::uuid)::text;
      commit;
    `),
  );
  assert.equal(readAfterRevoke.sourceAuthorized, false);
  assert.equal(readAfterRevoke.redactedReason, 'source_revoked_or_changed');
  assert.equal(readAfterRevoke.blocks, null);
  assert.equal(readAfterRevoke.verificationLabel, 'verification_inconclusive');

  // 6. GDPR course_ai_account_export includes v83_runs (tested on fixture account per course_ai.actor())
  const fixRun = parseJson(
    psql(`
      begin; set local role service_role;
      select public.course_ai_v83_create_or_recover_run(
        '${userFixture}'::uuid, 'conv-gdpr-1', 'local', 'idem-gdpr-run-1', '${sha256('gdpr1')}',
        '${qText}', '${qDigest}', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        'rep1', 'assump1', '0', '0', '0', '0', 0, 1, 180
      )::text;
      commit;
    `),
  );
  const gdpr = parseJson(
    psql(`
      begin; ${authClaimsSql(userFixture, sessFixture)}
      select public.course_ai_account_export(null)::text;
      commit;
    `),
  );
  assert.ok(Array.isArray(gdpr.records?.v83_runs), `expected v83_runs in GDPR export: ${JSON.stringify(gdpr.records)}`);
  assert.ok(gdpr.records.v83_runs.some((r) => r.runId === fixRun.runId));

  // 7. Scheduled 30-day retention pruner deletes aged terminal v83_runs + matching outbox while keeping recent ones
  psql(`
    update course_ai.v83_runs
       set completed_at = now() - interval '35 days'
     where run_id = '${run2.runId}'::uuid;
  `);
  const pruneOut = parseJson(
    psql(`
      begin; set local role service_role;
      select public.prune_expired_telemetry_step('v83_runs', 500)::text;
      commit;
    `),
  );
  assert.equal(pruneOut.table, 'v83_runs');
  assert.ok(pruneOut.deleted >= 1, `expected aged terminal run2 deleted: ${JSON.stringify(pruneOut)}`);

  const remaining = psql(`select count(*) from course_ai.v83_runs where owner_id = '${userReal}'::uuid;`);
  assert.equal(remaining, '1', 'recent Run 1 must remain while aged Run 2 was pruned');
});
