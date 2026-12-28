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
  return (await execTargetPsqlAsync(target, { input: sql, flags: ['-qAt'] })).trim();
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseJson(raw) {
  const line = String(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('{') || l.startsWith('['));
  assert.ok(line, `expected JSON output, got: ${raw}`);
  return JSON.parse(line);
}

test('PR B0 DB Security: default v83_deployment_controls (prod=false, staging=false, local=true), RLS lockdown & least-privilege RPC grants', () => {
  const defaults = JSON.parse(
    psql(`
      select json_object_agg(environment, json_build_object('enabled', v83_enabled, 'minEpoch', min_deployment_epoch))::text
      from course_ai.v83_deployment_controls;
    `),
  );
  assert.deepEqual(defaults, {
    local: { enabled: true, minEpoch: 1 },
    staging: { enabled: false, minEpoch: 1 },
    production: { enabled: false, minEpoch: 1 },
  });

  const privs = JSON.parse(
    psql(`
      select json_build_object(
        'auth_controls', has_table_privilege('authenticated', 'course_ai.v83_deployment_controls', 'SELECT'),
        'auth_outbox', has_table_privilege('authenticated', 'course_ai.v83_workflow_outbox', 'SELECT'),
        'auth_claims', has_table_privilege('authenticated', 'course_ai.v83_stage_claims', 'SELECT'),
        'auth_enqueue', has_function_privilege('authenticated', 'public.course_ai_v83_enqueue_workflow_outbox(uuid,text,text,text,integer,integer)', 'EXECUTE'),
        'svc_enqueue', has_function_privilege('service_role', 'public.course_ai_v83_enqueue_workflow_outbox(uuid,text,text,text,integer,integer)', 'EXECUTE'),
        'auth_claim_stage', has_function_privilege('authenticated', 'public.course_ai_v83_claim_stage_dispatch(uuid,uuid,text,integer,text,text,text,text,integer,integer,integer)', 'EXECUTE'),
        'svc_claim_stage', has_function_privilege('service_role', 'public.course_ai_v83_claim_stage_dispatch(uuid,uuid,text,integer,text,text,text,text,integer,integer,integer)', 'EXECUTE'),
        'anon_admin_ctrl', has_function_privilege('anon', 'public.course_ai_admin_set_v83_deployment_control(text,boolean,integer,boolean,text)', 'EXECUTE'),
        'auth_admin_ctrl', has_function_privilege('authenticated', 'public.course_ai_admin_set_v83_deployment_control(text,boolean,integer,boolean,text)', 'EXECUTE'),
        'svc_admin_ctrl', has_function_privilege('service_role', 'public.course_ai_admin_set_v83_deployment_control(text,boolean,integer,boolean,text)', 'EXECUTE')
      )::text;
    `),
  );
  assert.deepEqual(privs, {
    auth_controls: false,
    auth_outbox: false,
    auth_claims: false,
    auth_enqueue: false,
    svc_enqueue: true,
    auth_claim_stage: false,
    svc_claim_stage: true,
    anon_admin_ctrl: false,
    auth_admin_ctrl: true,
    svc_admin_ctrl: false,
  });
});

test('PR B0 DB 10-Point Financial Crash-Recovery, Concurrency, Persisted UTC Deadlines & Rollback Suite', async (t) => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const endpointId = `ep-b0-${suffix}`;
  const ownerId = randomUUID();
  const observerId = randomUUID();
  const studentId = randomUUID();
  const ownerSessionId = randomUUID();
  const observerSessionId = randomUUID();
  const studentSessionId = randomUUID();
  const ownerFactorId = randomUUID();
  const periodKey = new Date().toISOString().slice(0, 7);

  const savedActive = parseJson(
    psql(`select json_build_object('generation', generation, 'active_revision_id', active_revision_id)::text from course_ai.active_configs where environment = 'local';`),
  );
  const prevGlobal = psql(`select disabled from course_ai.emergency_controls where control_key = 'global_ai_disabled';`);
  const prevExt = psql(`select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`);
  const prevPolicyId = psql(`select policy_id::text from course_ai.budget_policies where period_key = '${periodKey}' and active limit 1;`);
  const prevCtrl = parseJson(
    psql(`select json_build_object('enabled', v83_enabled, 'minEpoch', min_deployment_epoch)::text from course_ai.v83_deployment_controls where environment = 'local';`),
  );

  t.after(() => {
    const restoreRev = savedActive.active_revision_id ? `'${savedActive.active_revision_id}'::uuid` : 'null';
    psql(`
      begin;
      update course_ai.v83_deployment_controls
         set v83_enabled = ${prevCtrl.enabled ? 'true' : 'false'},
             min_deployment_epoch = ${Number(prevCtrl.minEpoch)},
             updated_by = 'test-cleanup'
       where environment = 'local';
      update course_ai.release_posture set posture = 'GO', updated_by = 'test-cleanup' where environment = 'local';
      delete from course_ai.v83_stage_claims where owner_id in ('${ownerId}'::uuid, '${studentId}'::uuid);
      delete from course_ai.v83_workflow_outbox where owner_id in ('${ownerId}'::uuid, '${studentId}'::uuid);
      delete from course_ai.ledger_attempts where user_id in ('${ownerId}'::uuid, '${studentId}'::uuid);
      update course_ai.active_configs
         set generation = ${Number(savedActive.generation)},
             active_revision_id = ${restoreRev}
       where environment = 'local';
      delete from course_ai.config_revisions where config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}';
      delete from course_ai.budget_policies where approved_by = 'b0-test-${suffix}';
      ${prevPolicyId ? `update course_ai.budget_policies set active = true where policy_id = '${prevPolicyId}'::uuid;` : ''}
      delete from course_ai.endpoint_approvals where endpoint_id = '${endpointId}';
      delete from course_ai.admin_roles where user_id in ('${ownerId}'::uuid, '${observerId}'::uuid);
      delete from auth.mfa_factors where id = '${ownerFactorId}'::uuid;
      delete from auth.sessions where id in ('${ownerSessionId}'::uuid, '${observerSessionId}'::uuid, '${studentSessionId}'::uuid);
      delete from auth.users where id in ('${ownerId}'::uuid, '${observerId}'::uuid, '${studentId}'::uuid);
      update course_ai.emergency_controls set disabled = ${prevGlobal === 't' ? 'true' : 'false'} where control_key = 'global_ai_disabled';
      update course_ai.emergency_controls set disabled = ${prevExt === 't' ? 'true' : 'false'} where control_key = 'external_inference_disabled';
      commit;
    `);
  });

  // Seed users, sessions, MFA, admin roles, strict-ZDR endpoint, reviewed Studio config, and budget policy
  psql(`
    begin;
    ${prevPolicyId ? `update course_ai.budget_policies set active = false where policy_id = '${prevPolicyId}'::uuid;` : ''}

    insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
      ('${ownerId}'::uuid, 'b0-owner-${suffix}@getstudy.app', now(), false, '{}'),
      ('${observerId}'::uuid, 'b0-obs-${suffix}@getstudy.app', now(), false, '{}'),
      ('${studentId}'::uuid, 'b0-stu-${suffix}@getstudy.app', now(), false, '{}');

    insert into auth.sessions (id, user_id, not_after) values
      ('${ownerSessionId}'::uuid, '${ownerId}'::uuid, now() + interval '1 hour'),
      ('${observerSessionId}'::uuid, '${observerId}'::uuid, now() + interval '1 hour'),
      ('${studentSessionId}'::uuid, '${studentId}'::uuid, now() + interval '1 hour');

    insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
      ('${ownerFactorId}'::uuid, '${ownerId}'::uuid, 'totp', 'verified', now(), now(), 'b0-totp-secret');

    insert into course_ai.admin_roles (user_id, role, active, granted_by) values
      ('${ownerId}'::uuid, 'owner', true, 'b0-test-${suffix}'),
      ('${observerId}'::uuid, 'observer', true, 'b0-test-${suffix}');

    insert into course_ai.endpoint_approvals (
      endpoint_id, provider, model_revision, modality, capability_class,
      region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
      input_nano_usd_per_token, output_nano_usd_per_token,
      max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
    ) values (
      '${endpointId}', 'DeepInfra', 'qwen/qwen-2.5-72b-instruct', 'text', 'routine_tutor',
      'eu-west', 'zero_retention', true, false, true,
      1000, 1000, 200, 5000000, 20, 'approved', 'b0-test-${suffix}', now(), now() + interval '1 day'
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
      '${ownerId}'::uuid, '${ownerId}'::uuid, '${ownerId}'::uuid, now()
    from (
      select jsonb_build_object(
        'schemaVersion', 'ai-studio-config-v1',
        'routing', jsonb_build_object('routineTutorEndpointId', '${endpointId}', 'routineTutorBackupEndpointId', null),
        'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
        'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
        'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
        'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', false),
        'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
      ) as cfg
    ) s;

    update course_ai.config_revisions r
       set evaluated_generation = a.generation,
           evaluated_binding = course_ai.review_binding(r, a.generation),
           passing_report_sha256 = repeat('d', 64)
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
      '${periodKey}', 50000000, 40000000, 10000000, 20000000, true, 'b0-test-${suffix}', now(),
      'local',
      200, 5000000, 20,
      200, 5000000, 20,
      200, 5000000, 20
    );

    update course_ai.release_posture set posture = 'GO' where environment = 'local';
    update course_ai.v83_deployment_controls set v83_enabled = true, min_deployment_epoch = 1 where environment = 'local';
    update course_ai.emergency_controls set disabled = false where control_key in ('global_ai_disabled', 'external_inference_disabled');
    commit;
  `);

  const enqueue = (key, payloadText, epoch = 1, deadlineSec = 180) =>
    parseJson(
      psql(`
        select public.course_ai_v83_enqueue_workflow_outbox(
          '${studentId}'::uuid, 'local', '${key}-${suffix}', '${sha256(payloadText)}', ${epoch}, ${deadlineSec}
        )::text;
      `),
    );

  // =========================================================================
  // FAULT #1: Kill after reservation -> recover exact attempt OR release unused hold (0 leaked exposure)
  // =========================================================================
  const f1a = enqueue('f1-recover', 'fault-1a');
  const f1aResv = parseJson(
    psql(`
      select public.course_ai_v83_reserve_stage_claim(
        '${f1a.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f1a-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f1aResv.status, 'reserved');
  // Worker crashes & recovers -> claim promotes exact reserved attempt_id (zero duplicate reserve)
  const f1aClaim = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f1a.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f1a-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f1aClaim.status, 'claimed');
  assert.equal(f1aClaim.attemptId, f1aResv.attemptId);

  // Release unused hold when absolute persisted UTC deadline expires across restart!
  const f1b = enqueue('f1-deadline', 'fault-1b');
  const f1bResv = parseJson(
    psql(`
      select public.course_ai_v83_reserve_stage_claim(
        '${f1b.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f1b-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f1bResv.status, 'reserved');
  // Simulate persisted deadline passing across worker restart
  psql(`update course_ai.v83_workflow_outbox set deadline_utc = clock_timestamp() - interval '5 seconds' where run_id = '${f1b.runId}'::uuid;`);
  const f1bExpired = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f1b.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f1b-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f1bExpired.status, 'blocked_released_reserve');
  assert.equal(f1bExpired.error, 'deadline_exceeded');
  assert.equal(
    psql(`select dispatch_state from course_ai.ledger_attempts where attempt_id = '${f1bResv.attemptId}'::uuid;`),
    'released',
  );

  // =========================================================================
  // FAULT #2: Kill after dispatch claim -> NEVER blindly re-dispatch
  // =========================================================================
  const f2 = enqueue('f2-claim-crash', 'fault-2');
  const f2Claim1 = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f2.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f2-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f2Claim1.status, 'claimed');
  assert.equal(f2Claim1.dispatchAllowed, true);

  const f2Retry = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f2.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f2-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f2Retry.status, 'already_claimed_uncertain');
  assert.equal(f2Retry.dispatchAllowed, false);
  assert.equal(f2Retry.attemptId, f2Claim1.attemptId);

  // =========================================================================
  // FAULT #3: Kill after provider receives request -> quarantine uncertainty for reconciliation
  // =========================================================================
  const f3SettleUncertain = parseJson(
    psql(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f2.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, null, 0, 0, 'uncertain',
        null, null, null, null, null, null, null, null, 1
      )::text;
    `),
  );
  assert.equal(f3SettleUncertain.claimState, 'uncertain_quarantined');
  assert.equal(f3SettleUncertain.disclosureAllowed, false);
  assert.equal(
    psql(`select dispatch_state from course_ai.ledger_attempts where attempt_id = '${f2Claim1.attemptId}'::uuid;`),
    'uncertain_quarantined',
  );

  // =========================================================================
  // FAULT #4: Kill after provider response, before settlement -> recover authoritative receipt
  //           (even if stale_sweep already quarantined the sending attempt!)
  // =========================================================================
  const f4 = enqueue('f4-late-receipt', 'fault-4');
  const f4Claim = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f4.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f4-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f4Claim.dispatchAllowed, true);
  // Age sending attempt and run sweep_stale_ledger_attempts so it moves to uncertain_quarantined(stale_sweep)
  psql(`update course_ai.ledger_attempts set updated_at = clock_timestamp() - interval '600 seconds' where attempt_id = '${f4Claim.attemptId}'::uuid;`);
  psql(`select public.course_ai_sweep_stale_ledger_attempts(60, 60, 50);`);
  assert.equal(
    psql(`select quarantine_reason from course_ai.ledger_attempts where attempt_id = '${f4Claim.attemptId}'::uuid;`),
    'stale_sweep',
  );
  // Now late authoritative receipt recovers settlement + checkpoint atomically!
  const f4Recovered = parseJson(
    psql(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f4.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f4-${suffix}', 120, 80, 'settled',
        200, null, 200, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"answerRevisionId":"rev-f4"}'::jsonb, 1
      )::text;
    `),
  );
  assert.equal(f4Recovered.state, 'settled');
  assert.equal(f4Recovered.claimState, 'settled_checkpointed');
  assert.equal(f4Recovered.disclosureAllowed, true);

  // =========================================================================
  // FAULT #5: Kill after settlement, before Workflow ack -> replay persisted outcome, zero double charge
  // =========================================================================
  const f5Replay = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f4.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f4-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f5Replay.status, 'replay_checkpoint');
  assert.equal(f5Replay.dispatchAllowed, false);
  assert.equal(f5Replay.disclosureAllowed, true);
  assert.deepEqual(f5Replay.checkpoint, { answerRevisionId: 'rev-f4' });
  assert.equal(
    Number(psql(`select count(*) from course_ai.ledger_attempts where run_id = '${f4.runId}'::uuid;`)),
    1,
    'replay must create ZERO additional ledger attempts',
  );

  // =========================================================================
  // FAULT #6: Cancel mid-flight -> settles claimed call accurately, suppresses disclosure & blocks next stage
  // =========================================================================
  const f6 = enqueue('f6-cancel-mid', 'fault-6');
  const f6Claim = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f6.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f6-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f6Claim.dispatchAllowed, true);
  const f6Cancel = parseJson(
    psql(`select public.course_ai_v83_cancel_workflow_run('${f6.runId}'::uuid, '${studentId}'::uuid, 'student_cancelled')::text;`),
  );
  assert.equal(f6Cancel.cancelled, true);
  assert.equal(f6Cancel.inFlightAwaitingSettlement, 1);

  // In-flight provider finishes -> exact billing still settles, disclosureAllowed=false, checkpoint suppressed!
  const f6Settled = parseJson(
    psql(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f6.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f6-${suffix}', 90, 40, 'settled',
        200, null, 130, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"draft":"must_not_disclose"}'::jsonb, 1
      )::text;
    `),
  );
  assert.equal(f6Settled.state, 'settled');
  assert.equal(f6Settled.disclosureAllowed, false);
  assert.equal(f6Settled.gateBlockedReason, 'run_cancelled');
  assert.equal(f6Settled.checkpointPersisted, false);

  // Subsequent critic stage is blocked immediately
  const f6NextBlocked = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f6.runId}'::uuid, '${studentId}'::uuid, 'critic', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f6-critic')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f6NextBlocked.dispatchAllowed, false);
  assert.equal(f6NextBlocked.error, 'run_cancelled');

  // =========================================================================
  // FAULT #7: Concurrent reconciliation sweep racing settlement -> zero deadlock, zero double settlement
  // =========================================================================
  const f7 = enqueue('f7-concurrent-sweep', 'fault-7');
  const f7Claim = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f7.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f7-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f7Claim.dispatchAllowed, true);

  const [f7SweepRaw, f7Settle1Raw, f7Settle2Raw] = await Promise.all([
    psqlAsync(`select public.course_ai_sweep_stale_ledger_attempts(60, 60, 50)::text;`),
    psqlAsync(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f7.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f7-${suffix}', 80, 50, 'settled',
        200, null, 130, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"ok":true}'::jsonb, 1
      )::text;
    `),
    psqlAsync(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f7.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f7-${suffix}', 80, 50, 'settled',
        200, null, 130, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"ok":true}'::jsonb, 1
      )::text;
    `),
  ]);
  const f7Settle1 = parseJson(f7Settle1Raw);
  const f7Settle2 = parseJson(f7Settle2Raw);
  assert.ok(f7SweepRaw.length > 0);
  assert.equal(f7Settle1.state, 'settled');
  assert.equal(f7Settle2.state, 'settled');
  assert.equal(
    Number(psql(`select count(*) from course_ai.ledger_attempts where run_id = '${f7.runId}'::uuid and dispatch_state = 'settled';`)),
    1,
  );

  // =========================================================================
  // FAULT #8: Workflow starts, ID not persisted in Supabase -> recovery never duplicates provider dispatch
  // =========================================================================
  const f8 = enqueue('f8-lost-wf-id', 'fault-8');
  const w1Token = randomUUID();
  const f8Win1 = parseJson(
    psql(`select public.course_ai_v83_claim_outbox_start('${f8.runId}'::uuid, '${w1Token}'::uuid, 10, 1)::text;`),
  );
  assert.equal(f8Win1.claimed, true);
  // Worker 1 calls start() -> workflow starts and claims solver stage, THEN worker 1 dies BEFORE bind_workflow_run_id!
  const f8Stage1 = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f8.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f8-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f8Stage1.dispatchAllowed, true);
  // Lease expires, Worker 2 reclaims outbox & starts duplicate workflow -> DB stage claim blocks duplicate provider dispatch!
  psql(`update course_ai.v83_workflow_outbox set worker_claim_expires_at = clock_timestamp() - interval '1 second' where run_id = '${f8.runId}'::uuid;`);
  const w2Token = randomUUID();
  const f8Win2 = parseJson(
    psql(`select public.course_ai_v83_claim_outbox_start('${f8.runId}'::uuid, '${w2Token}'::uuid, 30, 1)::text;`),
  );
  assert.equal(f8Win2.claimed, true);
  const f8Bind = parseJson(
    psql(`select public.course_ai_v83_bind_workflow_run_id('${f8.runId}'::uuid, '${w2Token}'::uuid, 'wrun_rec_${suffix}')::text;`),
  );
  assert.equal(f8Bind.bound, true);
  const f8DupDispatch = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f8.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f8-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f8DupDispatch.dispatchAllowed, false);
  assert.equal(f8DupDispatch.status, 'already_claimed_uncertain');

  // =========================================================================
  // FAULT #9: 8 concurrent workers race the same outbox record & stage claim -> strictly 1 winner!
  // =========================================================================
  const f9 = enqueue('f9-outbox-race', 'fault-9');
  const outboxRace = await Promise.all(
    Array.from({ length: 8 }, () =>
      psqlAsync(
        `select public.course_ai_v83_claim_outbox_start('${f9.runId}'::uuid, '${randomUUID()}'::uuid, 30, 1)::text;`,
      ).then(parseJson),
    ),
  );
  const outboxWinners = outboxRace.filter((r) => r.claimed === true);
  assert.equal(outboxWinners.length, 1, `expected strictly 1 outbox winner, got ${outboxWinners.length}`);

  const stageRace = await Promise.all(
    Array.from({ length: 6 }, () =>
      psqlAsync(`
        select public.course_ai_v83_claim_stage_dispatch(
          '${f9.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
          '${periodKey}', '${sha256('f9-stage')}', 100, 100, 1
        )::text;
      `).then(parseJson),
    ),
  );
  const stageWinners = stageRace.filter((r) => r.dispatchAllowed === true);
  assert.equal(stageWinners.length, 1, `expected strictly 1 stage dispatch winner, got ${stageWinners.length}`);

  // =========================================================================
  // FAULT #10: Old deployment resumes pinned run after security rollback -> DB controls block disclosure & publication
  // =========================================================================
  const f10 = enqueue('f10-rollback', 'fault-10', 1);
  // First verify MFA-gated admin RPC RBAC (student -> NULL, observer -> forbidden, owner aal2 -> bumps min_deployment_epoch=2)
  const stuCtrlNull = psql(`
    begin;
    set local role authenticated;
    set local request.jwt.claims = '{"sub":"${studentId}","session_id":"${studentSessionId}","role":"authenticated","aal":"aal1"}';
    select coalesce(public.course_ai_admin_set_v83_deployment_control('local', false, 2, false, 'stu')::text, 'NULL');
    rollback;
  `);
  assert.equal(stuCtrlNull, 'NULL');

  const obsCtrlForbidden = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${observerId}","session_id":"${observerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_v83_deployment_control('local', true, 2, true, 'obs')::text;
      rollback;
    `),
  );
  assert.equal(obsCtrlForbidden.error, 'forbidden');

  // Claim stage at epoch=1, THEN owner rolls security floor forward to min_deployment_epoch=2!
  const f10Claim = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f10.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f10-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f10Claim.dispatchAllowed, true);

  const bumpedEpoch = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_v83_deployment_control('local', true, 2, true, 'security rollback epoch 1 -> 2')::text;
      commit;
    `),
  );
  assert.equal(bumpedEpoch.minDeploymentEpoch, 2);

  // Decreasing min_deployment_epoch must fail closed
  const decreaseBlocked = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_v83_deployment_control('local', true, 1, true, 'downgrade')::text;
      rollback;
    `),
  );
  assert.equal(decreaseBlocked.error, 'min_epoch_cannot_decrease');

  // Old pinned deployment (epoch=1) finishing in-flight call settles spend accurately, but disclosure is BLOCKED!
  const f10SettledOld = parseJson(
    psql(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f10.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f10-${suffix}', 100, 60, 'settled',
        200, null, 160, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"draft":"old_deploy_blocked"}'::jsonb, 1
      )::text;
    `),
  );
  assert.equal(f10SettledOld.state, 'settled');
  assert.equal(f10SettledOld.disclosureAllowed, false);
  assert.equal(f10SettledOld.gateBlockedReason, 'deployment_rolled_back');

  // Old pinned deployment attempting next stage (critic at epoch=1) is blocked immediately!
  const f10CriticOldBlocked = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f10.runId}'::uuid, '${studentId}'::uuid, 'critic', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f10-critic')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f10CriticOldBlocked.dispatchAllowed, false);
  assert.equal(f10CriticOldBlocked.error, 'deployment_rolled_back');

  // Finding #4a: Caller passing newer p_deployment_epoch=2 CANNOT override invalidated epoch-1 outbox run!
  const f10EpochOverrideBlocked = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f10.runId}'::uuid, '${studentId}'::uuid, 'critic', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f10-critic')}', 100, 100, 2
      )::text;
    `),
  );
  assert.equal(f10EpochOverrideBlocked.dispatchAllowed, false);
  assert.equal(f10EpochOverrideBlocked.error, 'deployment_rolled_back');

  // Finding #4b: Cross-environment mismatch rejected when enqueueing 'production' while active budget policy is 'local'
  const envMismatch = parseJson(
    psql(`
      select public.course_ai_v83_enqueue_workflow_outbox(
        '${studentId}'::uuid, 'production', 'env-mismatch-${suffix}', '${sha256('env-mismatch')}', 2, 180
      )::text;
    `),
  );
  assert.equal(envMismatch.error, 'environment_mismatch');

  // Finding #2: After rollback (min_deployment_epoch=2), replaying previously settled epoch-1 stage (f4) via
  // claim_stage_dispatch, reserve_stage_claim, OR idempotent settle_and_checkpoint_stage MUST redact checkpoint & block disclosure!
  const f4ReplayAfterRollback = parseJson(
    psql(`
      select public.course_ai_v83_claim_stage_dispatch(
        '${f4.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, '${endpointId}', 'tutor',
        '${periodKey}', '${sha256('f4-stage')}', 100, 100, 1
      )::text;
    `),
  );
  assert.equal(f4ReplayAfterRollback.status, 'replay_checkpoint');
  assert.equal(f4ReplayAfterRollback.disclosureAllowed, false);
  assert.equal(f4ReplayAfterRollback.checkpoint, null);
  assert.equal(f4ReplayAfterRollback.gateBlockedReason, 'deployment_rolled_back');

  const f4IdemSettleAfterRollback = parseJson(
    psql(`
      select public.course_ai_v83_settle_and_checkpoint_stage(
        '${f4.runId}'::uuid, '${studentId}'::uuid, 'solver', 0, 'gen-f4-${suffix}', 120, 80, 'settled',
        200, null, 200, 'qwen/qwen-2.5-72b-instruct', 0, 0, 'DeepInfra',
        '{"answerRevisionId":"rev-f4"}'::jsonb, 1
      )::text;
    `),
  );
  assert.equal(f4IdemSettleAfterRollback.idempotent, true);
  assert.equal(f4IdemSettleAfterRollback.disclosureAllowed, false);
  assert.equal(f4IdemSettleAfterRollback.checkpoint, null);
  assert.equal(f4IdemSettleAfterRollback.gateBlockedReason, 'deployment_rolled_back');
});
