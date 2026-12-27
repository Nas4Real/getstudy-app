begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(77);

-- 1. Zero default approvals and zero default budget policies ($0 external spend at deploy)
select is((select count(*)::int from course_ai.endpoint_approvals where approval_status = 'approved'), 0, 'zero approved endpoints by default');
select is((select count(*)::int from course_ai.budget_policies where active), 0, 'zero active budget policies by default');

-- 2. Exact integer micro-USD ceiling arithmetic
select is(course_ai.compute_reserve_micro_usd(0, 0, 150, 600), 0::bigint, 'zero tokens reserves 0 micro-USD');
select is(course_ai.compute_reserve_micro_usd(1, 0, 1, 0), 1::bigint, '1 nano-USD rounds up to 1 micro-USD');
select is(course_ai.compute_reserve_micro_usd(10, 0, 100, 0), 1::bigint, 'exact 1000 nano-USD equals 1 micro-USD');
select is(course_ai.compute_reserve_micro_usd(10, 1, 100, 1), 2::bigint, '1001 nano-USD rounds up to 2 micro-USD');
select is(course_ai.compute_reserve_micro_usd(3000, 600, 150, 600), 810::bigint, '3000*150 + 600*600 nano = 810 micro-USD');

-- Prepare test actors inside rolled-back pgTAP transaction
do $$
declare
  u1 uuid := '11111111-1111-4111-8111-111111111111';
  u2 uuid := '22222222-2222-4222-8222-222222222222';
  r1 uuid := '33333333-3333-4333-8333-333333333333';
  r2 uuid := '44444444-4444-4444-8444-444444444444';
  r3 uuid := '55555555-5555-4555-8555-555555555555';
  r4 uuid := '66666666-6666-4666-8666-666666666666';
  h1 text := repeat('a', 64);
  h2 text := repeat('b', 64);
  res jsonb;
begin
  -- 3. Fail closed when endpoint is missing
  res := course_ai.reserve_attempt(u1, r1, null, 'ep-missing', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), h1, 'idem-missing', 1000, 200);
  if res->>'error' <> 'endpoint_not_approved' then
    raise exception 'expected endpoint_not_approved, got %', res;
  end if;

  -- Insert a draft endpoint -> still blocked
  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, model_revision, modality, capability_class, region,
    retention_policy, zdr_enforced, allow_data_collection,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency, approval_status, expires_at
  ) values (
    'ep-tutor-eu', 'approved-eu', 'rev-1', 'text', 'routine_tutor', 'eu-west',
    'zdr_0d', true, false,
    1000, 2000,
    60, 120000, 1, 'draft', clock_timestamp() + interval '30 days'
  );
  res := course_ai.reserve_attempt(u1, r1, null, 'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), h1, 'idem-draft', 100, 50);
  if res->>'error' <> 'endpoint_not_approved' then
    raise exception 'expected endpoint_not_approved for draft, got %', res;
  end if;

  -- Approve endpoint, but still no active budget policy -> blocked
  update course_ai.endpoint_approvals
     set approval_status = 'approved', private_data_approved=true, approved_by = 'owner', approved_at = clock_timestamp()
   where endpoint_id = 'ep-tutor-eu';
  res := course_ai.reserve_attempt(u1, r1, null, 'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), h1, 'idem-nobudget', 100, 50);
  if res->>'error' <> 'budget_policy_missing' then
    raise exception 'expected budget_policy_missing, got %', res;
  end if;

  -- Activate budget policy with $0 global cap -> blocked
  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, active, approved_by, approved_at
  ) values (to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), 0, 0, 0, 0, true, 'owner', clock_timestamp());
  res := course_ai.reserve_attempt(u1, r1, null, 'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), h1, 'idem-zero', 100, 50);
  if res->>'error' <> 'account_budget_exhausted' then
    raise exception 'expected account_budget_exhausted on zero cap, got %', res;
  end if;
end $$;

select pass('fail-closed admission checks verified for missing/draft endpoint and missing/zero budget');

-- Activate bounded budget policy: global 1000 micro-USD, student_pool 800, default account 500
update course_ai.budget_policies
   set global_cap_micro_usd = 1000,
       student_pool_micro_usd = 800,
       shared_pool_micro_usd = 200,
       default_account_cap_micro_usd = 500
 where period_key = to_char(clock_timestamp() at time zone 'UTC','YYYY-MM');

-- Only in this rolled-back fixture, seed a reviewed configuration and explicit caps.
update course_ai.budget_policies set runtime_environment='local',
  account_rpm=50, account_tpm=50000, account_concurrency=5,
  provider_rpm=100, provider_tpm=100000, provider_concurrency=10,
  global_rpm=150, global_tpm=150000, global_concurrency=20;
with cfg as (select jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', 'ep-tutor-eu', 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
  'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
) as body)
insert into course_ai.config_revisions(environment,version_number,status,config_json,config_sha256,
    validation_passed,created_by,updated_by,published_by,published_at)
select 'local',1,'published',body,encode(sha256(convert_to(body::text,'UTF8')),'hex'),true,
  gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),clock_timestamp() from cfg;
update course_ai.active_configs set generation=1,
  active_revision_id=(select revision_id from course_ai.config_revisions where environment='local')
  where environment='local';
create function pg_temp.review_fixture() returns void language sql as $$
  update course_ai.config_revisions r set evaluated_generation=0, passing_report_sha256=repeat('f',64),
    evaluated_binding=course_ai.review_binding(r,0) where environment='local'
$$;
select pg_temp.review_fixture();
update course_ai.emergency_controls set disabled=false where control_key='external_inference_disabled';

-- 4. Atomic reservation succeeds (100 in * 1000 nano + 50 out * 2000 nano = 200 micro-USD)
create temp table _t_res (k text primary key, val jsonb) on commit drop;
insert into _t_res values ('a1', course_ai.reserve_attempt(
  '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', null,
  'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-1', 100, 50
));

select is((select val->>'state' from _t_res where k = 'a1'), 'reserved', 'valid attempt reserves cleanly');
select is((select (val->>'reservedMicroUsd')::bigint from _t_res where k = 'a1'), 200::bigint, 'reserved micro-USD matches exact integer formula');
select is(course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), '11111111-1111-4111-8111-111111111111'), 200::bigint, 'account exposure reflects active reservation');
select is(course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), null), 200::bigint, 'global exposure reflects active reservation');

-- 5. Idempotency replay with same payload returns same attempt; mismatched payload fails closed
select is(
  (course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-1', 100, 50
  ))->>'attemptId',
  (select val->>'attemptId' from _t_res where k = 'a1'),
  'identical idempotency replay returns existing attempt without double reserving'
);
select is(
  course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), '11111111-1111-4111-8111-111111111111'),
  200::bigint,
  'idempotent replay does not double-count exposure'
);
select is(
  (course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('b', 64), 'idem-1', 100, 50
  ))->>'error',
  'idempotency_conflict',
  'mismatched payload hash on same idempotency key fails closed'
);
select is(
  (course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-1', 150, 50
  ))->>'error',
  'idempotency_conflict',
  'mismatched estimated tokens on same idempotency key fails closed (F-02)'
);
select is(
  (course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', null,
    'ep-tutor-eu', repeat('x', 65), 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-long-cap', 10, 10
  ))->>'error',
  'invalid_request',
  'oversized capability returns typed invalid_request instead of SQL CHECK error (F-04)'
);

-- 6. Claim dispatch once separately from reserve; second claim & wrong actor fail closed
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a1'))::uuid, '22222222-2222-4222-8222-222222222222'))->>'error',
  'attempt_not_found',
  'other user cannot claim dispatch'
);
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a1'))::uuid, '11111111-1111-4111-8111-111111111111'))->>'state',
  'sending',
  'claim_dispatch transitions reserved -> sending once'
);
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a1'))::uuid, '11111111-1111-4111-8111-111111111111'))->>'error',
  'already_dispatched',
  'second claim_dispatch fails closed'
);

-- 7. Concurrency limit (max_concurrency = 1) blocks second concurrent attempt while remote_occupied = true
select is(
  (course_ai.reserve_attempt(
    '22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-444444444444', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('c', 64), 'idem-conc', 50, 25
  ))->>'error',
  'concurrency_limit_reached',
  'endpoint max_concurrency blocks new reservation while slot is occupied'
);

-- 8. Settlement with over-reserve charge: actual 260 > reserved 200 -> over_reserve=60, exposure=260 (no double count!)
insert into _t_res values ('s1', course_ai.settle_attempt(
  ((select val->>'attemptId' from _t_res where k = 'a1'))::uuid,
  'rcpt-001', 120, 70, 'settled', 200, null
));
select is((select (val->>'settledMicroUsd')::bigint from _t_res where k = 's1'), 260::bigint, 'actual settled micro-USD recorded accurately');
select is((select (val->>'overReserveMicroUsd')::bigint from _t_res where k = 's1'), 60::bigint, 'over-reserve delta recorded explicitly');
select is(course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), '11111111-1111-4111-8111-111111111111'), 260::bigint, 'exposure after settlement equals settled amount with zero double-counting');

select ok((select disabled from course_ai.emergency_controls where control_key='external_inference_disabled'),
  'overrun freezes new dispatch until reviewed');
update course_ai.emergency_controls set disabled=false where control_key='external_inference_disabled';

-- Duplicate receipt idempotency vs conflicting replay/receipt rejection
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a1'))::uuid,
    'rcpt-001', 120, 70, 'settled', 200, null
  ))->>'idempotent',
  'true',
  'duplicate receipt_id settles idempotently'
);
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a1'))::uuid,
    'rcpt-001', 999, 70, 'settled', 200, null
  ))->>'error',
  'settlement_conflict',
  'same receipt_id with mismatched token counts fails closed with settlement_conflict (F-04)'
);
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a1'))::uuid,
    'rcpt-002', 120, 70, 'settled', 200, null
  ))->>'error',
  'already_settled',
  'different receipt_id on settled attempt fails closed'
);
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a1'))::uuid,
    repeat('r', 161), 120, 70, 'settled', 200, null
  ))->>'error',
  'invalid_request',
  'oversized receipt_id returns typed invalid_request (F-04)'
);

-- 9. Account cap check: user 1 has 260 exposure out of 500 cap; requesting 300 micro-USD fails closed
select is(
  (course_ai.reserve_attempt(
    '11111111-1111-4111-8111-111111111111', '55555555-5555-4555-8555-555555555555', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('d', 64), 'idem-overcap', 200, 50
  ))->>'error',
  'account_budget_exhausted',
  'account cap blocks reservation exceeding remaining per-account limit'
);

-- 10. 429 vs 503 backup authorization flag on failed_unbilled settlement
insert into _t_res values ('a2', course_ai.reserve_attempt(
  '22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-444444444444', null,
  'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('e', 64), 'idem-429', 100, 0
));
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a2'))::uuid, '22222222-2222-4222-8222-222222222222'))->>'state',
  'sending',
  'a2 enters sending'
);
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a2'))::uuid,
    null, 0, 0, 'failed_unbilled', 429, 30
  ))->>'backupAuthorized',
  'false',
  'HTTP 429 with Retry-After never authorizes backup'
);

-- 11. Uncertain/timeout outcome keeps reservation in exposure, keeps slot occupied, quarantines endpoint, and requires explicit reconciliation
insert into _t_res values ('a3', course_ai.reserve_attempt(
  '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
  'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('f', 64), 'idem-uncertain', 100, 50
));
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a3'))::uuid, '22222222-2222-4222-8222-222222222222'))->>'state',
  'sending',
  'a3 enters sending before uncertain outcome'
);
insert into _t_res values ('s3', course_ai.settle_attempt(
  ((select val->>'attemptId' from _t_res where k = 'a3'))::uuid,
  null, 0, 0, 'uncertain', null, null
));
select is((select val->>'state' from _t_res where k = 's3'), 'uncertain_quarantined', 'timeout/uncertain transitions to uncertain_quarantined');
select is(course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), '22222222-2222-4222-8222-222222222222'), 200::bigint, 'uncertain attempt preserves reserved exposure pending proof');
select is(
  (select approval_status from course_ai.endpoint_approvals where endpoint_id = 'ep-tutor-eu'),
  'approved',
  'uncertain remote execution preserves shared endpoint availability for other tenants (Security v2 #1/#2 requirement change)'
);
select is(
  (course_ai.reconcile_uncertain_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a3'))::uuid,
    'rcpt-reconciled-3', 'failed_unbilled', 0, 0, 'ops-admin'
  ))->>'state',
  'failed_unbilled',
  'explicit operator reconciliation closes uncertain attempt cleanly'
);
select is(
  course_ai.current_exposure_micro_usd(to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), '22222222-2222-4222-8222-222222222222'),
  0::bigint,
  'reconciled unbilled attempt releases exposure'
);

-- 11b. Un-sent reserved attempt failed_unbilled never authorizes backup, cross-attempt receipt_id returns receipt_conflict, and RPM/TPM limits enforce cleanly (F-04 & F-06)
update course_ai.endpoint_approvals
   set approval_status = 'approved', max_rpm = 4, max_tpm = 460
 where endpoint_id = 'ep-tutor-eu';

select pg_temp.review_fixture();
insert into _t_res values ('a4', course_ai.reserve_attempt(
  '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
  'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-unsent', 10, 10
));
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a4'))::uuid,
    'rcpt-001', 0, 0, 'failed_unbilled', 503, null
  ))->>'error',
  'receipt_conflict',
  'cross-attempt duplicate receipt_id returns typed receipt_conflict instead of 23505 (F-04)'
);
select is(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a4'))::uuid,
    null, 0, 0, 'failed_unbilled', 503, null
  ))->>'backupAuthorized',
  'false',
  'never-dispatched reserved attempt with 503 does not authorize backup (F-04)'
);
-- Existing 4 attempts on ep-tutor-eu in last 60s (a1..a4) hit max_rpm = 4
select is(
  (course_ai.reserve_attempt(
    '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-rpm', 1, 0
  ))->>'error',
  'rpm_limit_reached',
  'rolling 60s max_rpm enforces rate ceiling (F-06)'
);
-- Lift max_rpm to 10; existing est tokens = 190 (actual) + 100 + 150 + 20 = 460 -> any positive token request hits max_tpm = 460
update course_ai.endpoint_approvals set max_rpm = 10 where endpoint_id = 'ep-tutor-eu';
select pg_temp.review_fixture();
select is(
  (course_ai.reserve_attempt(
    '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
    'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-tpm', 5, 0
  ))->>'error',
  'tpm_limit_reached',
  'rolling 60s max_tpm enforces token ceiling (F-06)'
);

-- 11c. SQL NULL three-valued logic guards (F-L3-01 & F-L3-02)
select is(
  (course_ai.reserve_attempt(
    '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
    'ep-tutor-eu', 'tutor', null, to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-null-group', 1, 0
  ))->>'error',
  'invalid_request',
  'NULL p_quota_group returns typed invalid_request instead of 23502 (F-L3-01)'
);
select is(
  (course_ai.reconcile_uncertain_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a3'))::uuid,
    'rcpt-null-state', null, 0, 0, 'ops-admin'
  ))->>'error',
  'invalid_request',
  'NULL p_final_state returns typed invalid_request instead of 23502 (F-L3-01)'
);
update course_ai.endpoint_approvals set max_tpm = 10000 where endpoint_id = 'ep-tutor-eu';
select pg_temp.review_fixture();
insert into _t_res values ('a5', course_ai.reserve_attempt(
  '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666', null,
  'ep-tutor-eu', 'tutor', 'student_pool', to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'), repeat('a', 64), 'idem-null-outcome', 10, 0
));
select is(
  (course_ai.claim_dispatch(((select val->>'attemptId' from _t_res where k = 'a5'))::uuid, '22222222-2222-4222-8222-222222222222'))->>'state',
  'sending',
  'a5 enters sending for NULL outcome & NULL http_status tests'
);
select ok(
  (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a5'))::uuid,
    null, 0, 0, null, null, null
  ))->>'error' = 'invalid_request'
  and (select approval_status from course_ai.endpoint_approvals where endpoint_id = 'ep-tutor-eu') = 'approved'
  and (course_ai.settle_attempt(
    ((select val->>'attemptId' from _t_res where k = 'a5'))::uuid,
    null, 0, 0, 'failed_unbilled', null, null
  ))->'backupAuthorized' = 'false'::jsonb,
  'NULL p_outcome fails closed without quarantining endpoint and NULL p_http_status emits boolean false backupAuthorized (F-L3-01 & F-L3-02)'
);

-- Control changes between admission and dispatch must release only unsent work.
update course_ai.endpoint_approvals set max_rpm=100;
select pg_temp.review_fixture();
create function pg_temp.reserve_one(p_period text default to_char(clock_timestamp() at time zone 'UTC','YYYY-MM'))
returns jsonb language sql as $$
  select course_ai.reserve_attempt('22222222-2222-4222-8222-222222222222',gen_random_uuid(),null,
    'ep-tutor-eu','tutor','student_pool',p_period,repeat('b',64),gen_random_uuid()::text,10,1)
$$;
create function pg_temp.claim_one(k0 text) returns jsonb language sql as $$
  select course_ai.claim_dispatch((select (val->>'attemptId')::uuid from _t_res where k=k0),
    '22222222-2222-4222-8222-222222222222')
$$;

select is(pg_temp.reserve_one('2001-01')->>'error','invalid_period','cannot backdate a reservation');
insert into _t_res values ('kill',pg_temp.reserve_one());
select is(course_ai.current_exposure_micro_usd('2099-01'),12::bigint,'outstanding reservation crosses billing boundary');
update course_ai.emergency_controls set disabled=true where control_key='external_inference_disabled';
select is(pg_temp.reserve_one()->>'error','inference_disabled','external stop blocks admission');
select is(pg_temp.claim_one('kill')->>'error','inference_disabled','external stop blocks dispatch');
select is(course_ai.current_exposure_micro_usd('2099-01'),0::bigint,'unsent reservation released');
update course_ai.emergency_controls set disabled=false where control_key='external_inference_disabled';

insert into _t_res values ('global',pg_temp.reserve_one());
update course_ai.emergency_controls set disabled=true where control_key='global_ai_disabled';
select is(pg_temp.claim_one('global')->>'error','inference_disabled','global stop blocks dispatch');
select ok(not course_ai.work_enabled(true) and not course_ai.work_enabled(false),'global stop pauses ingestion and retrieval');
update course_ai.emergency_controls set disabled=false where control_key='global_ai_disabled';
update course_ai.emergency_controls set disabled=true where control_key='ingestion_disabled';
select ok(not course_ai.work_enabled(true) and course_ai.work_enabled(false),'ingestion stop keeps retrieval available');
update course_ai.emergency_controls set disabled=false where control_key='ingestion_disabled';

insert into _t_res values ('quota',pg_temp.reserve_one());
update course_ai.budget_policies set default_account_cap_micro_usd=1;
select is(pg_temp.claim_one('quota')->>'error','account_budget_exhausted','recheck reduced budget at claim');
update course_ai.budget_policies set default_account_cap_micro_usd=500;

insert into _t_res values ('revoked',pg_temp.reserve_one());
update course_ai.budget_policies set active=false;
select is(pg_temp.claim_one('revoked')->>'error','budget_policy_missing','revoked policy blocks dispatch');
update course_ai.budget_policies set active=true;

insert into _t_res values ('route',pg_temp.reserve_one());
update course_ai.active_configs set generation=generation+1 where environment='local';
select is(pg_temp.claim_one('route')->>'error','policy_changed','generation pinned at admission');
insert into _t_res values ('price',pg_temp.reserve_one());
update course_ai.endpoint_approvals set input_nano_usd_per_token=2000;
select is(pg_temp.claim_one('price')->>'error','inactive_route','changed price requires re-evaluation');
update course_ai.endpoint_approvals set input_nano_usd_per_token=0, output_nano_usd_per_token=0;
select is(pg_temp.reserve_one()->>'error','invalid_reserve','zero-price endpoints cannot process private input');
update course_ai.endpoint_approvals set input_nano_usd_per_token=1000, output_nano_usd_per_token=2000;
update course_ai.budget_policies set account_rpm=1;
select is(pg_temp.reserve_one()->>'error','rpm_limit_reached','account rate ceiling');
update course_ai.budget_policies set account_rpm=50,provider_tpm=1;
select is(pg_temp.reserve_one()->>'error','tpm_limit_reached','shared provider token ceiling');
update course_ai.budget_policies set provider_tpm=100000,global_concurrency=0;
select is(pg_temp.reserve_one()->>'error','concurrency_limit_reached','global default zero slots denies');
update course_ai.budget_policies set global_concurrency=20;

insert into _t_res values ('retry',pg_temp.reserve_one());
select is(pg_temp.claim_one('retry')->>'state','sending','normal dispatch remains possible after rechecks');
select is(course_ai.settle_attempt((select (val->>'attemptId')::uuid from _t_res where k='retry'),
  null,0,0,'failed_unbilled',503,0)->>'backupAuthorized','false','Retry-After zero blocks backup');
insert into _t_res values ('unknown',pg_temp.reserve_one());
select is(pg_temp.claim_one('unknown')->>'state','sending','claim before uncertainty');
select is(course_ai.settle_attempt((select (val->>'attemptId')::uuid from _t_res where k='unknown'),
  null,0,0,'uncertain',null,null)->>'state','uncertain_quarantined','timeout cannot erase charge');
select is(course_ai.current_exposure_micro_usd('2099-01'),12::bigint,'uncertainty crosses billing boundary');
select ok(not has_function_privilege('anon','public.course_ai_fixture_read(text,timestamptz,timestamptz)','EXECUTE')
  and not has_function_privilege('authenticated','course_ai.admit(uuid,text,text,text,text,integer,integer,uuid)','EXECUTE')
  and not has_function_privilege('authenticated','course_ai.work_enabled(boolean)','EXECUTE'),
  'private gates are inaccessible to clients and public fixture reads deny anonymous access');

-- 12. Security & RLS boundaries: all 4 tables have RLS enabled; anon/authenticated have zero table or function access
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'course_ai'
     and c.relname in ('endpoint_approvals', 'budget_policies', 'account_quotas', 'ledger_attempts')
     and c.relrowsecurity),
  4,
  'all four ledger tables enforce row level security'
);
select ok(
  not has_table_privilege('anon', 'course_ai.ledger_attempts', 'SELECT')
  and not has_table_privilege('authenticated', 'course_ai.ledger_attempts', 'SELECT')
  and not has_table_privilege('authenticated', 'course_ai.endpoint_approvals', 'SELECT')
  and not has_function_privilege('anon', 'course_ai.reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai.reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'course_ai.reserve_attempt(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer)', 'EXECUTE'),
  'ledger tables and RPCs stay private to service_role and deny anon/authenticated'
);

-- 13. Sprint 1 (T1.8 / BUG-06): 11-arg telemetry settle_attempt records reported_micro_usd, served_model_revision, cached/reasoning tokens & drift flags
select course_ai.reconcile_uncertain_attempt(
  (select (val->>'attemptId')::uuid from _t_res where k = 'unknown'),
  'gen-reconcile-unknown-1',
  'failed_unbilled',
  0,
  0,
  'pgtap'
);
update course_ai.budget_policies
   set global_cap_micro_usd = 5000,
       student_pool_micro_usd = 4000,
       default_account_cap_micro_usd = 3000
 where period_key = to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
update course_ai.endpoint_approvals set approval_status = 'approved', updated_at = clock_timestamp() where endpoint_id = 'ep-tutor-eu';
select pg_temp.review_fixture();
insert into _t_res values ('tel1', pg_temp.reserve_one());
select is(pg_temp.claim_one('tel1')->>'state', 'sending', 'claim telemetry test attempt');
select ok(
  (select
     (res->>'state') = 'settled'
     and (res->>'reportedMicroUsd')::bigint = 512
     and (res->>'servedModelRevision') = 'deepseek/deepseek-v4.1-flash-0102'
     and (res->>'cachedInputTokens')::int = 4
     and (res->>'reasoningOutputTokens')::int = 1
     and (res->>'modelRevisionDrift')::boolean = true
     and (res->>'suspiciousZeroCost')::boolean = false
   from (
     select course_ai.settle_attempt(
       (select (val->>'attemptId')::uuid from _t_res where k = 'tel1'),
       'gen-t18-telemetry-1',
       8,
       1,
       'settled',
       200,
       null,
       512::bigint,
       'deepseek/deepseek-v4.1-flash-0102',
       4,
       1
     ) as res
   ) q),
  '11-arg settle_attempt persists reported_micro_usd, served_model_revision, cached/reasoning tokens, and flags revision drift'
);
select ok(
  not has_function_privilege('anon', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_settle_attempt(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer)', 'EXECUTE'),
  '11-arg public.course_ai_settle_attempt wrapper denies anon/authenticated and grants only to service_role'
);

-- F1 regression: 11-arg settle_attempt with NULL reported_micro_usd (standard OpenRouter response omitting usage.cost)
-- MUST NOT crash with SQLSTATE 23502 on suspicious_zero_cost NOT NULL, and explicit 0 micro-USD MUST flag suspicious_zero_cost=true
insert into _t_res values ('tel_null', pg_temp.reserve_one());
select is(pg_temp.claim_one('tel_null')->>'state', 'sending', 'claim null-cost telemetry attempt');
select ok(
  (select
     (res->>'state') = 'settled'
     and (res->'reportedMicroUsd') = 'null'::jsonb
     and (res->>'suspiciousZeroCost')::boolean = false
   from (
     select course_ai.settle_attempt(
       (select (val->>'attemptId')::uuid from _t_res where k = 'tel_null'),
       'gen-t18-null-cost-1',
       8,
       1,
       'settled',
       200,
       null,
       null::bigint,
       'rev-1',
       0,
       0
     ) as res
   ) q),
  '11-arg settle_attempt with NULL reported_micro_usd settles cleanly with suspicious_zero_cost=false'
);

insert into _t_res values ('tel_zero', pg_temp.reserve_one());
select is(pg_temp.claim_one('tel_zero')->>'state', 'sending', 'claim zero-cost telemetry attempt');
select ok(
  (select
     (res->>'state') = 'settled'
     and (res->>'reportedMicroUsd')::bigint = 0
     and (res->>'suspiciousZeroCost')::boolean = true
   from (
     select course_ai.settle_attempt(
       (select (val->>'attemptId')::uuid from _t_res where k = 'tel_zero'),
       'gen-t18-zero-cost-1',
       8,
       1,
       'settled',
       200,
       null,
       0::bigint,
       'rev-1',
       0,
       0
     ) as res
   ) q),
  '11-arg settle_attempt with explicit 0 reported_micro_usd and non-zero tokens flags suspicious_zero_cost=true'
);

select * from finish();
rollback;
