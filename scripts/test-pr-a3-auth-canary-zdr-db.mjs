import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

const target = resolveLocalTestTarget();

function psql(sql) {
  return execTargetPsqlSync(target, { input: sql, flags: ['-qAt'] }).trim();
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

test('PR A3 DB: default release posture keeps production=NO_GO, staging=CANARY, local=GO with RLS & RPC grants locked down', () => {
  const rows = JSON.parse(
    psql(`
      select json_object_agg(environment, posture)::text
      from course_ai.release_posture;
    `),
  );
  assert.deepEqual(rows, {
    local: 'GO',
    staging: 'CANARY',
    production: 'NO_GO',
  });

  const privs = JSON.parse(
    psql(`
      select json_build_object(
        'auth_posture_select', has_table_privilege('authenticated', 'course_ai.release_posture', 'SELECT'),
        'auth_canary_select', has_table_privilege('authenticated', 'course_ai.canary_allowlist', 'SELECT'),
        'auth_settle_v2', has_function_privilege('authenticated', 'public.course_ai_settle_attempt_v2(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer,text)', 'EXECUTE'),
        'service_settle_v2', has_function_privilege('service_role', 'public.course_ai_settle_attempt_v2(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer,text)', 'EXECUTE'),
        'anon_admin_posture', has_function_privilege('anon', 'public.course_ai_admin_set_release_posture(text,text,boolean,text)', 'EXECUTE'),
        'auth_admin_posture', has_function_privilege('authenticated', 'public.course_ai_admin_set_release_posture(text,text,boolean,text)', 'EXECUTE'),
        'service_admin_posture', has_function_privilege('service_role', 'public.course_ai_admin_set_release_posture(text,text,boolean,text)', 'EXECUTE'),
        'anon_admin_canary', has_function_privilege('anon', 'public.course_ai_admin_set_canary_account(text,uuid,boolean,boolean,text,timestamptz)', 'EXECUTE'),
        'auth_admin_canary', has_function_privilege('authenticated', 'public.course_ai_admin_set_canary_account(text,uuid,boolean,boolean,text,timestamptz)', 'EXECUTE'),
        'service_admin_canary', has_function_privilege('service_role', 'public.course_ai_admin_set_canary_account(text,uuid,boolean,boolean,text,timestamptz)', 'EXECUTE')
      )::text;
    `),
  );
  assert.deepEqual(privs, {
    auth_posture_select: false,
    auth_canary_select: false,
    auth_settle_v2: false,
    service_settle_v2: true,
    anon_admin_posture: false,
    auth_admin_posture: true,
    service_admin_posture: false,
    anon_admin_canary: false,
    auth_admin_canary: true,
    service_admin_canary: false,
  });

  // Verify hoisted timeout guards are preserved on get_active_routing_state & settle_attempt_v2
  const timeouts = JSON.parse(
    psql(`
      select json_build_object(
        'routing_state_proconfig', (
          select coalesce(proconfig, array[]::text[]) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'course_ai' and p.proname = 'get_active_routing_state' limit 1
        ),
        'settle_v2_public_proconfig', (
          select coalesce(proconfig, array[]::text[]) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'course_ai_settle_attempt_v2' limit 1
        )
      )::text;
    `),
  );
  assert.ok(timeouts.routing_state_proconfig.includes('lock_timeout=1500ms'));
  assert.ok(timeouts.settle_v2_public_proconfig.includes('statement_timeout=4000ms'));
  assert.ok(timeouts.settle_v2_public_proconfig.includes('lock_timeout=2500ms'));
});

test('PR A3 DB: CANARY/NO_GO admission, ZDR rejection (admit + workflows + admin upsert), kill-switch settlement, and MFA-gated admin RPCs', (t) => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const endpointId = `ep-a3-${suffix}`;
  const badZdrEpId = `ep-a3-badzdr-${suffix}`;
  const ownerId = randomUUID();
  const observerId = randomUUID();
  const regularUserId = randomUUID();
  const ownerSessionId = randomUUID();
  const observerSessionId = randomUUID();
  const regularSessionId = randomUUID();
  const ownerFactorId = randomUUID();
  const periodKey = new Date().toISOString().slice(0, 7);
  const runId = randomUUID();

  const savedActive = parseJson(
    psql(`select json_build_object('generation', generation, 'active_revision_id', active_revision_id)::text from course_ai.active_configs where environment = 'local';`),
  );
  const prevGlobal = psql(`select disabled from course_ai.emergency_controls where control_key = 'global_ai_disabled';`);
  const prevExt = psql(`select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`);
  const prevPolicyId = psql(`select policy_id::text from course_ai.budget_policies where period_key = '${periodKey}' and active limit 1;`);

  t.after(() => {
    const restoreRev = savedActive.active_revision_id ? `'${savedActive.active_revision_id}'::uuid` : 'null';
    psql(`
      begin;
      update course_ai.release_posture set posture = 'GO', updated_by = 'test-cleanup' where environment = 'local';
      delete from course_ai.canary_allowlist where user_id in ('${ownerId}'::uuid, '${regularUserId}'::uuid);
      delete from course_ai.workflow_envelope_leaves where envelope_id in (select envelope_id from course_ai.workflow_envelopes where user_id in ('${ownerId}'::uuid, '${regularUserId}'::uuid));
      delete from course_ai.workflow_envelopes where user_id in ('${ownerId}'::uuid, '${regularUserId}'::uuid);
      delete from course_ai.ledger_attempts where user_id in ('${ownerId}'::uuid, '${regularUserId}'::uuid);
      update course_ai.active_configs
         set generation = ${Number(savedActive.generation)},
             active_revision_id = ${restoreRev}
       where environment = 'local';
      delete from course_ai.config_revisions where config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}';
      delete from course_ai.budget_policies where approved_by = 'a3-test-${suffix}';
      ${prevPolicyId ? `update course_ai.budget_policies set active = true where policy_id = '${prevPolicyId}'::uuid;` : ''}
      delete from course_ai.endpoint_approvals where endpoint_id in ('${endpointId}', '${badZdrEpId}');
      delete from course_ai.admin_roles where user_id in ('${ownerId}'::uuid, '${observerId}'::uuid);
      delete from auth.mfa_factors where id = '${ownerFactorId}'::uuid;
      delete from auth.sessions where id in ('${ownerSessionId}'::uuid, '${observerSessionId}'::uuid, '${regularSessionId}'::uuid);
      delete from auth.users where id in ('${ownerId}'::uuid, '${observerId}'::uuid, '${regularUserId}'::uuid);
      update course_ai.emergency_controls set disabled = ${prevGlobal === 't' ? 'true' : 'false'} where control_key = 'global_ai_disabled';
      update course_ai.emergency_controls set disabled = ${prevExt === 't' ? 'true' : 'false'} where control_key = 'external_inference_disabled';
      commit;
    `);
  });

  // Seed users, sessions, MFA factor, admin roles, endpoints, reviewed ai-studio-config-v1 revision, and full budget policy
  psql(`
    begin;
    ${prevPolicyId ? `update course_ai.budget_policies set active = false where policy_id = '${prevPolicyId}'::uuid;` : ''}

    insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
      ('${ownerId}'::uuid, 'a3-owner-${suffix}@getstudy.app', now(), false, '{}'),
      ('${observerId}'::uuid, 'a3-obs-${suffix}@getstudy.app', now(), false, '{}'),
      ('${regularUserId}'::uuid, 'a3-stu-${suffix}@getstudy.app', now(), false, '{}');

    insert into auth.sessions (id, user_id, not_after) values
      ('${ownerSessionId}'::uuid, '${ownerId}'::uuid, now() + interval '1 hour'),
      ('${observerSessionId}'::uuid, '${observerId}'::uuid, now() + interval '1 hour'),
      ('${regularSessionId}'::uuid, '${regularUserId}'::uuid, now() + interval '1 hour');

    insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
      ('${ownerFactorId}'::uuid, '${ownerId}'::uuid, 'totp', 'verified', now(), now(), 'a3-totp-secret');

    insert into course_ai.admin_roles (user_id, role, active, granted_by) values
      ('${ownerId}'::uuid, 'owner', true, 'a3-test-${suffix}'),
      ('${observerId}'::uuid, 'observer', true, 'a3-test-${suffix}');

    insert into course_ai.endpoint_approvals (
      endpoint_id, provider, model_revision, modality, capability_class,
      region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
      input_nano_usd_per_token, output_nano_usd_per_token,
      max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
    ) values (
      '${endpointId}', 'DeepInfra', 'qwen/qwen-2.5-72b-instruct', 'text', 'routine_tutor',
      'eu-west', 'zero_retention', true, false, true,
      1000, 1000, 100, 1000000, 5, 'approved', 'a3-test-${suffix}', now(), now() + interval '1 day'
    ), (
      '${badZdrEpId}', 'DeepInfra', 'qwen/qwen-2.5-72b-instruct', 'text', 'routine_tutor',
      'eu-west', 'safety_retention', true, false, true,
      1000, 1000, 100, 1000000, 5, 'approved', 'a3-test-${suffix}', now(), now() + interval '1 day'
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
      '${periodKey}', 10000000, 8000000, 2000000, 5000000, true, 'a3-test-${suffix}', now(),
      'local',
      100, 1000000, 5,
      100, 1000000, 5,
      100, 1000000, 5
    );

    update course_ai.emergency_controls set disabled = false where control_key in ('global_ai_disabled', 'external_inference_disabled');
    commit;
  `);

  // 1. Strict ZDR rejection of safety_retention endpoint at DB admission & workflow envelope boundaries
  const badZdrRes = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${ownerId}'::uuid, '${runId}'::uuid, null, '${badZdrEpId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p1')}', 'idem-badzdr-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.equal(badZdrRes.error, 'zdr_retention_policy_invalid');

  const badZdrWf = parseJson(
    psql(`
      select course_ai.reserve_workflow_envelope(
        '${ownerId}'::uuid, '${runId}'::uuid, 'solve_checked', 'student_pool',
        '${periodKey}', '${sha256('wf-badzdr')}', 'wf-badzdr-${suffix}',
        jsonb_build_array(jsonb_build_object('stageName','solver','endpointId','${badZdrEpId}','capability','tutor','estInputTokens',100,'estOutputTokens',100))
      )::text;
    `),
  );
  assert.equal(badZdrWf.error, 'zdr_retention_policy_invalid');

  // 2. MFA-gated admin RPCs: student -> null (404 zero-oracle), observer -> forbidden, aal1 owner -> step_up_required,
  //    control chars -> invalid_request, aal2 owner -> succeeds & canary audit is hidden from observer admin_overview!
  const stuNull = psql(`
    begin;
    set local role authenticated;
    set local request.jwt.claims = '{"sub":"${regularUserId}","session_id":"${regularSessionId}","role":"authenticated","aal":"aal1"}';
    select coalesce(public.course_ai_admin_set_release_posture('local', 'NO_GO', false, 'stu')::text, 'NULL');
    rollback;
  `);
  assert.equal(stuNull, 'NULL');

  const obsForbidden = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${observerId}","session_id":"${observerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_release_posture('local', 'CANARY', true, 'obs')::text;
      rollback;
    `),
  );
  assert.equal(obsForbidden.error, 'forbidden');

  // Owner with verified MFA at aal1 is denied at live_account_actor() zero-oracle boundary (NULL)
  const aal1Null = psql(`
    begin;
    set local role authenticated;
    set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal1"}';
    select coalesce(public.course_ai_admin_set_release_posture('local', 'CANARY', true, 'need aal2')::text, 'NULL');
    rollback;
  `);
  assert.equal(aal1Null, 'NULL');

  // Owner at aal2 without explicit step_up_confirmed=true receives step_up_required
  const stepUpRequired = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_release_posture('local', 'CANARY', false, 'need confirm')::text;
      rollback;
    `),
  );
  assert.equal(stepUpRequired.error, 'step_up_required');

  const ctrlCharDenied = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_release_posture('local', 'NO_GO', false, E'bad\\nreason')::text;
      rollback;
    `),
  );
  assert.equal(ctrlCharDenied.error, 'invalid_request');

  // Owner with aal2 cannot approve safety_retention endpoint via admin_upsert_endpoint
  const upsertBadZdr = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_upsert_endpoint(
        'ep-a3-rej-${suffix}', 'DeepInfra', 'qwen/qwen-2.5-72b-instruct', 'text', 'routine_tutor',
        'eu-west', 'safety_retention', true, 1000, 1000, 60, 100000, 5, 'approved',
        now() + interval '1 day', true, 'reject non-zdr'
      )::text;
      rollback;
    `),
  );
  assert.equal(upsertBadZdr.error, 'validation_failed');
  assert.deepEqual(upsertBadZdr.errors, ['zdr_retention_policy_invalid']);

  // Owner flips local -> NO_GO via public wrapper -> blocks both reserve_attempt AND reserve_workflow_envelope
  const flippedNoGo = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_release_posture('local', 'NO_GO', false, 'emergency stop')::text;
      commit;
    `),
  );
  assert.equal(flippedNoGo.posture, 'NO_GO');

  const noGoRes = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${ownerId}'::uuid, '${runId}'::uuid, null, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p2')}', 'idem-nogo-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.equal(noGoRes.error, 'release_posture_no_go');

  const noGoWf = parseJson(
    psql(`
      select course_ai.reserve_workflow_envelope(
        '${ownerId}'::uuid, '${runId}'::uuid, 'solve_checked', 'student_pool',
        '${periodKey}', '${sha256('wf-nogo')}', 'wf-nogo-${suffix}',
        jsonb_build_array(jsonb_build_object('stageName','solver','endpointId','${endpointId}','capability','tutor','estInputTokens',100,'estOutputTokens',100))
      )::text;
    `),
  );
  assert.equal(noGoWf.error, 'release_posture_no_go');

  // 3. Owner sets CANARY & enrolls ownerId via public wrappers; verify observer admin_overview does NOT leak ownerId!
  const setCanary = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_release_posture('local', 'CANARY', true, 'start canary')::text;
      commit;
    `),
  );
  assert.equal(setCanary.posture, 'CANARY');

  const enrollOwner = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${ownerId}","session_id":"${ownerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_set_canary_account('local', '${ownerId}'::uuid, true, true, 'owner canary', now() + interval '1 hour')::text;
      commit;
    `),
  );
  assert.equal(enrollOwner.enabled, true);

  const observerOverview = parseJson(
    psql(`
      begin;
      set local role authenticated;
      set local request.jwt.claims = '{"sub":"${observerId}","session_id":"${observerSessionId}","role":"authenticated","aal":"aal2"}';
      select public.course_ai_admin_overview('local')::text;
      rollback;
    `),
  );
  assert.equal(
    JSON.stringify(observerOverview.recentAudit).includes(ownerId),
    false,
    'non-owner observer MUST NOT see per-user canary UUIDs in admin_overview.recentAudit',
  );

  // Regular user blocked under CANARY (both standard & workflow envelope)
  const regularBlocked = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${regularUserId}'::uuid, '${runId}'::uuid, null, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p3')}', 'idem-reg-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.equal(regularBlocked.error, 'canary_account_not_eligible');

  const regularWfBlocked = parseJson(
    psql(`
      select course_ai.reserve_workflow_envelope(
        '${regularUserId}'::uuid, '${runId}'::uuid, 'solve_checked', 'student_pool',
        '${periodKey}', '${sha256('wf-reg')}', 'wf-reg-${suffix}',
        jsonb_build_array(jsonb_build_object('stageName','solver','endpointId','${endpointId}','capability','tutor','estInputTokens',100,'estOutputTokens',100))
      )::text;
    `),
  );
  assert.equal(regularWfBlocked.error, 'canary_account_not_eligible');

  const routingStateRegular = parseJson(
    psql(`select public.course_ai_get_active_routing_state('local', '${regularUserId}'::uuid, '${periodKey}')::text;`),
  );
  assert.equal(routingStateRegular.releasePosture, 'CANARY');
  assert.equal(routingStateRegular.canaryEligible, false);

  const routingStateOwner = parseJson(
    psql(`select public.course_ai_get_active_routing_state('local', '${ownerId}'::uuid, '${periodKey}')::text;`),
  );
  assert.equal(routingStateOwner.releasePosture, 'CANARY');
  assert.equal(routingStateOwner.canaryEligible, true);

  // Reserve for owner, then roll back CANARY -> NO_GO before claim_dispatch -> claim fails & releases!
  const ownerResv = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${ownerId}'::uuid, '${runId}'::uuid, null, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p4')}', 'idem-roll-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.ok(ownerResv.attemptId);
  psql(`update course_ai.release_posture set posture = 'NO_GO' where environment = 'local';`);
  const claimAfterRollback = parseJson(
    psql(`select course_ai.claim_dispatch('${ownerResv.attemptId}'::uuid, '${ownerId}'::uuid)::text;`),
  );
  assert.equal(claimAfterRollback.error, 'release_posture_no_go');

  // 4. Kill-switch semantics: claim attempt under CANARY, then activate BOTH global_ai_disabled &
  //    external_inference_disabled -> new reserves fail, YET already-dispatched attempt STILL settles cleanly
  //    with exact served_provider & provider_drift detection via course_ai_settle_attempt_v2!
  psql(`update course_ai.release_posture set posture = 'CANARY' where environment = 'local';`);
  const inFlight = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${ownerId}'::uuid, '${runId}'::uuid, null, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p5')}', 'idem-ks-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.ok(inFlight.attemptId);
  const claimed = parseJson(
    psql(`select course_ai.claim_dispatch('${inFlight.attemptId}'::uuid, '${ownerId}'::uuid)::text;`),
  );
  assert.equal(claimed.state, 'sending');

  psql(`update course_ai.emergency_controls set disabled = true where control_key = 'external_inference_disabled';`);
  const blockedExt = parseJson(
    psql(`
      select course_ai.reserve_attempt(
        '${ownerId}'::uuid, '${runId}'::uuid, null, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${sha256('p6')}', 'idem-ext-${suffix}', 100, 100
      )::text;
    `),
  );
  assert.equal(blockedExt.error, 'inference_disabled');

  psql(`update course_ai.emergency_controls set disabled = true where control_key = 'global_ai_disabled';`);
  const settledDuringShutdown = parseJson(
    psql(`
      select public.course_ai_settle_attempt_v2(
        '${inFlight.attemptId}'::uuid,
        'gen-shutdown-${suffix}',
        110,
        60,
        'settled',
        200,
        null,
        170,
        'qwen/qwen-2.5-72b-instruct',
        0,
        0,
        'UnexpectedProvider'
      )::text;
    `),
  );
  assert.equal(settledDuringShutdown.state, 'settled');
  assert.equal(settledDuringShutdown.servedProvider, 'UnexpectedProvider');
  assert.equal(settledDuringShutdown.providerDrift, true);
});
