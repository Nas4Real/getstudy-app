begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

-- 1. Privileges: admit_for_run is private; get_active_routing_state is service_role-only
select ok(
  not has_function_privilege('public', 'course_ai.admit_for_run(uuid,text,text,text,text,integer,integer,uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'course_ai.admit_for_run(uuid,text,text,text,text,integer,integer,uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai.admit_for_run(uuid,text,text,text,text,integer,integer,uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('service_role', 'course_ai.admit_for_run(uuid,text,text,text,text,integer,integer,uuid,uuid)', 'EXECUTE'),
  'admit_for_run is strictly internal with zero role execute grants'
);

select ok(
  not has_function_privilege('public', 'course_ai.get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'course_ai.get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai.get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'course_ai.get_active_routing_state(text,uuid,text)', 'EXECUTE'),
  'get_active_routing_state is granted exclusively to service_role'
);

-- 2. Default posture snapshot fails closed (external_inference_disabled=true, no primary/backup, $0 remaining)
select ok(
  (course_ai.get_active_routing_state('local')->'emergencyControls'->>'externalInferenceDisabled')::boolean = true
  and course_ai.get_active_routing_state('local')->'primaryEndpoint' = 'null'::jsonb
  and course_ai.get_active_routing_state('local')->'backupEndpoint' = 'null'::jsonb
  and (course_ai.get_active_routing_state('local')->'budget'->>'remainingBudgetMicroUsd')::bigint = 0,
  'default get_active_routing_state reports zero-spend disabled posture'
);

select is(
  course_ai.get_active_routing_state('invalid_env')->>'error',
  'invalid_request',
  'get_active_routing_state rejects unknown environments'
);

-- Seed isolated rolled-back routing fixture with primary + matching ZDR backup + budget + published revision
create temp table _r_state (k text primary key, val jsonb);

do $$
declare
  u1 uuid := '11111111-1111-4111-8111-111111111111';
  v_period text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
  v_cfg jsonb;
  v_rev_id uuid;
  v_gen bigint;
begin
  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, model_revision, modality, capability_class,
    region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
  ) values
  (
    'ep-primary-rf', 'Google', 'google/gemini-2.5-flash-preview-05-20', 'text', 'routine_tutor',
    'eu-west', 'zero_data_retention', true, false, true,
    150, 600, 60, 80000, 4, 'approved', 'pgtap-rf', now(), now() + interval '30 days'
  ),
  (
    'ep-backup-rf', 'OpenAI', 'openai/gpt-4.1-mini-2025-04-14', 'text', 'routine_tutor',
    'eu-west', 'zero_data_retention', true, false, true,
    400, 1600, 60, 60000, 4, 'approved', 'pgtap-rf', now(), now() + interval '30 days'
  ),
  (
    'ep-unlisted-rf', 'Mistral', 'mistralai/mistral-small-3.1-24b-instruct-2503', 'text', 'routine_tutor',
    'eu-west', 'zero_data_retention', true, false, true,
    100, 300, 60, 80000, 4, 'approved', 'pgtap-rf', now(), now() + interval '30 days'
  );

  v_cfg := jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object(
      'routineTutorEndpointId', 'ep-primary-rf',
      'routineTutorBackupEndpointId', 'ep-backup-rf'
    ),
    'retrieval', jsonb_build_object(
      'embeddingSpaceId', 'e5-small-v1',
      'denseFallbackEnabled', true,
      'rrfK', 60,
      'maxEvidenceSpans', 6
    ),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object(
      'accountWritesEnabled', false, 'deepRouteEnabled', false,
      'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false
    )
  );

  select generation into v_gen from course_ai.active_configs where environment = 'local';

  insert into course_ai.config_revisions (
    environment, version_number, draft_revision, status, config_json, config_sha256,
    validation_passed, created_by, updated_by, published_by, published_at
  ) values (
    'local',
    coalesce((select max(version_number) from course_ai.config_revisions where environment = 'local'), 0) + 1,
    1, 'published', v_cfg, encode(sha256(convert_to(v_cfg::text, 'UTF8')), 'hex'),
    true, u1, u1, u1, now()
  ) returning revision_id into v_rev_id;

  update course_ai.config_revisions r
     set evaluated_generation = v_gen,
         evaluated_binding = course_ai.review_binding(r, v_gen),
         passing_report_sha256 = repeat('a', 64)
   where r.revision_id = v_rev_id;

  update course_ai.active_configs
     set generation = generation + 1,
         active_revision_id = v_rev_id,
         updated_at = statement_timestamp()
   where environment = 'local';

  update course_ai.budget_policies set active = false where period_key = v_period and active;
  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, active, approved_by, approved_at, runtime_environment,
    account_rpm, account_tpm, account_concurrency,
    provider_rpm, provider_tpm, provider_concurrency,
    global_rpm, global_tpm, global_concurrency
  ) values (
    v_period, 100000, 50000, 50000, 10000, true, 'pgtap-rf', now(), 'local',
    60, 200000, 4, 60, 200000, 4, 60, 200000, 4
  );

  update course_ai.emergency_controls
     set disabled = false
   where control_key in ('global_ai_disabled', 'external_inference_disabled');
end $$;

-- 3. Active routing state snapshot returns both primary and backup records + exact remaining budget
select ok(
  (course_ai.get_active_routing_state('local', '11111111-1111-4111-8111-111111111111')->'configValid')::boolean = true
  and (course_ai.get_active_routing_state('local', '11111111-1111-4111-8111-111111111111')->'reviewCurrent')::boolean = true
  and course_ai.get_active_routing_state('local', '11111111-1111-4111-8111-111111111111')->'primaryEndpoint'->>'endpointId' = 'ep-primary-rf'
  and course_ai.get_active_routing_state('local', '11111111-1111-4111-8111-111111111111')->'backupEndpoint'->>'endpointId' = 'ep-backup-rf'
  and (course_ai.get_active_routing_state('local', '11111111-1111-4111-8111-111111111111')->'budget'->>'remainingBudgetMicroUsd')::bigint = 10000,
  'get_active_routing_state returns valid published primary, backup, and per-account remaining budget'
);

-- 4. Unlisted endpoint fails closed with inactive_route
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', null,
    'ep-unlisted-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('1', 64), 'rf-unlisted', 1000, 400
  )->>'error',
  'inactive_route',
  'approved endpoint not in active primary/backup route is denied with inactive_route'
);

-- 5. Direct reservation on backup BEFORE primary failure is blocked (backup_not_authorized)
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('2', 64), 'rf-backup-no-primary', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'backup cannot be reserved before an eligible primary failure on the same run'
);

-- 6. Backup with NULL run_id is blocked (backup_not_authorized)
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', null, null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('2', 64), 'rf-backup-null-run', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'backup cannot be reserved without a run_id'
);

-- 7. Primary 503 (no Retry-After) authorizes EXACTLY ONE backup reservation & claim on that run
insert into _r_state values ('p1', course_ai.reserve_attempt(
  '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', null,
  'ep-primary-rf', 'tutor', 'student_pool',
  to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
  repeat('3', 64), 'rf-run2-primary', 1000, 400
));

select is(
  course_ai.claim_dispatch(((select val->>'attemptId' from _r_state where k = 'p1'))::uuid, '11111111-1111-4111-8111-111111111111')->>'state',
  'sending',
  'run2 primary enters sending'
);

select is(
  course_ai.settle_attempt(
    ((select val->>'attemptId' from _r_state where k = 'p1'))::uuid,
    null, 0, 0, 'failed_unbilled', 503, null
  )->>'backupAuthorized',
  'true',
  'run2 primary 503 without Retry-After returns backupAuthorized=true'
);

insert into _r_state values ('b1', course_ai.reserve_attempt(
  '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', null,
  'ep-backup-rf', 'tutor', 'student_pool',
  to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
  repeat('4', 64), 'rf-run2-backup', 1000, 400
));

select is(
  (select val->>'state' from _r_state where k = 'b1'),
  'reserved',
  'run2 designated backup is admitted after eligible primary 503'
);

select is(
  course_ai.claim_dispatch(((select val->>'attemptId' from _r_state where k = 'b1'))::uuid, '11111111-1111-4111-8111-111111111111')->>'state',
  'sending',
  'run2 backup claim_dispatch succeeds and transitions to sending'
);

-- 8. Second backup attempt on the same run is strictly blocked (single-backup ceiling)
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('5', 64), 'rf-run2-backup-second', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'second backup attempt on the same run is strictly rejected'
);

select is(
  course_ai.settle_attempt(
    ((select val->>'attemptId' from _r_state where k = 'b1'))::uuid,
    'gen-backup-ok-1', 1000, 350, 'settled', 200, null
  )->>'state',
  'settled',
  'run2 backup settles cleanly with billed receipt'
);

-- 9. Primary 429 or Retry-After NEVER authorizes backup on a run
insert into _r_state values ('p3', course_ai.reserve_attempt(
  '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', null,
  'ep-primary-rf', 'tutor', 'student_pool',
  to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
  repeat('6', 64), 'rf-run3-primary', 1000, 400
));
select is(
  course_ai.claim_dispatch(((select val->>'attemptId' from _r_state where k = 'p3'))::uuid, '11111111-1111-4111-8111-111111111111')->>'state',
  'sending',
  'run3 primary enters sending'
);
select is(
  course_ai.settle_attempt(
    ((select val->>'attemptId' from _r_state where k = 'p3'))::uuid,
    null, 0, 0, 'failed_unbilled', 429, 10
  )->>'backupAuthorized',
  'false',
  'run3 primary 429 with Retry-After sets backupAuthorized=false'
);
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('7', 64), 'rf-run3-backup', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'run3 backup is denied after primary 429 / Retry-After'
);

-- 10. Different user cannot piggyback on another user's run_id primary failure
select is(
  course_ai.reserve_attempt(
    '22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('8', 64), 'rf-other-user-backup', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'cross-user backup piggybacking on another user run_id is blocked'
);

-- 11. Primary settled (HTTP 200) on a run never authorizes backup even if an earlier primary attempt failed 503
insert into _r_state values ('p4', course_ai.reserve_attempt(
  '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', null,
  'ep-primary-rf', 'tutor', 'student_pool',
  to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
  repeat('9', 64), 'rf-run4-primary', 1000, 400
));
select ok(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _r_state where k = 'p4'))::uuid, '11111111-1111-4111-8111-111111111111')->>'state') = 'sending'
  and (course_ai.settle_attempt(((select val->>'attemptId' from _r_state where k = 'p4'))::uuid, 'gen-p4-ok', 900, 200, 'settled', 200, null)->>'state') = 'settled',
  'run4 primary settles billed HTTP 200'
);
select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', null,
    'ep-backup-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('a', 64), 'rf-run4-backup', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'billed settled primary on a run never authorizes backup'
);

-- 12. Rotating backup endpoint after a prior backup fails on the same run STILL blocks a 2nd backup (v2 P1)
do $$
declare
  u1 uuid := '11111111-1111-4111-8111-111111111111';
  v_period text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
  v_run uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
  v_p jsonb;
  v_b1 jsonb;
  v_cfg2 jsonb;
  v_rev2 uuid;
  v_gen bigint;
begin
  v_p := course_ai.reserve_attempt(u1, v_run, null, 'ep-primary-rf', 'tutor', 'student_pool', v_period, repeat('b', 64), 'rf-run5-p', 1000, 400);
  perform course_ai.claim_dispatch((v_p->>'attemptId')::uuid, u1);
  perform course_ai.settle_attempt((v_p->>'attemptId')::uuid, null, 0, 0, 'failed_unbilled', 503, null);

  v_b1 := course_ai.reserve_attempt(u1, v_run, null, 'ep-backup-rf', 'tutor', 'student_pool', v_period, repeat('c', 64), 'rf-run5-b1', 1000, 400);
  perform course_ai.claim_dispatch((v_b1->>'attemptId')::uuid, u1);
  perform course_ai.settle_attempt((v_b1->>'attemptId')::uuid, null, 0, 0, 'failed_unbilled', 503, null);

  -- Rotate active config backup from ep-backup-rf -> ep-unlisted-rf
  v_cfg2 := jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', 'ep-primary-rf', 'routineTutorBackupEndpointId', 'ep-unlisted-rf'),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  );
  select generation into v_gen from course_ai.active_configs where environment = 'local';
  insert into course_ai.config_revisions (
    environment, version_number, draft_revision, status, config_json, config_sha256,
    validation_passed, created_by, updated_by, published_by, published_at
  ) values (
    'local',
    coalesce((select max(version_number) from course_ai.config_revisions where environment = 'local'), 0) + 1,
    1, 'published', v_cfg2, encode(sha256(convert_to(v_cfg2::text, 'UTF8')), 'hex'),
    true, u1, u1, u1, now()
  ) returning revision_id into v_rev2;
  update course_ai.config_revisions r
     set evaluated_generation = v_gen,
         evaluated_binding = course_ai.review_binding(r, v_gen),
         passing_report_sha256 = repeat('d', 64)
   where r.revision_id = v_rev2;
  update course_ai.active_configs
     set generation = generation + 1, active_revision_id = v_rev2, updated_at = statement_timestamp()
   where environment = 'local';
end $$;

select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5', null,
    'ep-unlisted-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('e', 64), 'rf-run5-b2-rotated', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'rotating backup endpoint after prior backup failure on same run still blocks 2nd backup'
);

-- 13. Concurrent active reserved/sending attempt on a run blocks backup admission (v2 P1)
do $$
declare
  u1 uuid := '11111111-1111-4111-8111-111111111111';
  v_period text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
  v_run uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';
  v_p1 jsonb;
begin
  v_p1 := course_ai.reserve_attempt(u1, v_run, null, 'ep-primary-rf', 'tutor', 'student_pool', v_period, repeat('f', 64), 'rf-run6-p1', 1000, 400);
  perform course_ai.claim_dispatch((v_p1->>'attemptId')::uuid, u1);
  perform course_ai.settle_attempt((v_p1->>'attemptId')::uuid, null, 0, 0, 'failed_unbilled', 503, null);
  -- Second active reserved primary attempt on the same run
  perform course_ai.reserve_attempt(u1, v_run, null, 'ep-primary-rf', 'tutor', 'student_pool', v_period, repeat('0', 64), 'rf-run6-p2-active', 1000, 400);
end $$;

select is(
  course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6', null,
    'ep-unlisted-rf', 'tutor', 'student_pool',
    to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
    repeat('1', 64), 'rf-run6-backup-while-active', 1000, 400
  )->>'error',
  'backup_not_authorized',
  'active reserved/sending attempt on same run blocks backup admission'
);

-- 14. Partial index on ledger_attempts(user_id, run_id) exists
select ok(
  exists (
    select 1 from pg_indexes
     where schemaname = 'course_ai'
       and tablename = 'ledger_attempts'
       and indexname = 'course_ai_ledger_user_run_idx'
  ),
  'course_ai_ledger_user_run_idx partial index exists'
);

-- 15. Public PostgREST runtime wrappers are strictly service_role-only (deny public, anon, and authenticated on all 4)
select ok(
  not has_function_privilege('public', 'public.course_ai_get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_get_active_routing_state(text,uuid,text)', 'EXECUTE')
  and not has_function_privilege('public', 'public.course_ai_reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('public', 'public.course_ai_claim_dispatch(uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_claim_dispatch(uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_claim_dispatch(uuid,uuid)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_claim_dispatch(uuid,uuid)', 'EXECUTE')
  and not has_function_privilege('public', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer)', 'EXECUTE'),
  'public.course_ai_* runtime wrappers deny public/anon/authenticated and grant execute only to service_role'
);

select * from finish();
rollback;
