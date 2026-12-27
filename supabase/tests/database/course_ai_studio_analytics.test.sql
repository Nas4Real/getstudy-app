begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(32);

-- Seed owner, config_editor, evaluator, observer, student A, student B, and active sessions.
insert into auth.users (id, created_at, is_anonymous) values
  ('a1000000-0000-4000-8000-000000000001', now(), false), -- owner
  ('a1000000-0000-4000-8000-000000000002', now(), false), -- observer
  ('a1000000-0000-4000-8000-000000000003', now(), false), -- config_editor
  ('a1000000-0000-4000-8000-000000000004', now(), false), -- evaluator
  ('a1000000-0000-4000-8000-000000000005', now(), false), -- student A
  ('a1000000-0000-4000-8000-000000000006', now(), false); -- student B

insert into auth.sessions (id, user_id, not_after) values
  ('a2000000-0000-4000-8000-000000000001', 'a1000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('a2000000-0000-4000-8000-000000000002', 'a1000000-0000-4000-8000-000000000002', now() + interval '1 hour'),
  ('a2000000-0000-4000-8000-000000000003', 'a1000000-0000-4000-8000-000000000003', now() + interval '1 hour'),
  ('a2000000-0000-4000-8000-000000000004', 'a1000000-0000-4000-8000-000000000004', now() + interval '1 hour'),
  ('a2000000-0000-4000-8000-000000000005', 'a1000000-0000-4000-8000-000000000005', now() + interval '1 hour');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('a1000000-0000-4000-8000-000000000001', 'owner', true, 'test-suite'),
  ('a1000000-0000-4000-8000-000000000002', 'observer', true, 'test-suite'),
  ('a1000000-0000-4000-8000-000000000003', 'config_editor', true, 'test-suite'),
  ('a1000000-0000-4000-8000-000000000004', 'evaluator', true, 'test-suite');

select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') as cur_period \gset
select to_char((clock_timestamp() at time zone 'UTC') - interval '1 month', 'YYYY-MM') as prev_period \gset

-- 1. Privilege checks on all 4 new public RPC wrappers
select ok(
  (select count(*) = 4 and bool_and(
    not p.prosecdef
    and has_function_privilege('authenticated', p.oid, 'EXECUTE')
    and not has_function_privilege('anon', p.oid, 'EXECUTE')
    and not has_function_privilege('service_role', p.oid, 'EXECUTE')
  )
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname in (
      'course_ai_admin_get_analytics_summary',
      'course_ai_admin_list_account_usage',
      'course_ai_admin_get_account_usage_detail',
      'course_ai_admin_set_account_quota'
    )),
  'all 4 analytics public RPCs are security invoker and authenticated-only'
);

-- 2. ADM-01 / ANA-09: Non-admin student receives NULL on all 4 RPCs (fail-closed, zero leak)
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000005","session_id":"a2000000-0000-4000-8000-000000000005","role":"authenticated","aal":"aal2"}';
select is(public.course_ai_admin_get_analytics_summary(:'cur_period'), null, 'non-admin gets null on analytics summary');
select is(public.course_ai_admin_list_account_usage(:'cur_period', 10, null), null, 'non-admin gets null on account usage list');
select is(public.course_ai_admin_get_account_usage_detail('a1000000-0000-4000-8000-000000000005', :'cur_period', 10), null, 'non-admin gets null on account detail');
select is(public.course_ai_admin_set_account_quota('a1000000-0000-4000-8000-000000000005', :'cur_period', 1000, false, null, true, 'bypass'), null, 'non-admin gets null on set account quota');
reset role;

-- 3. ANA-12: Empty period returns NULL ratios (never fabricated 0) for observer on aggregate summary
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000002","session_id":"a2000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal1"}';
select is(
  public.course_ai_admin_get_analytics_summary('2025-01')->'attempts'->>'reconciliationCoverageRatio',
  null,
  'empty period reconciliationCoverageRatio is null (never fabricated 0)'
);
select is(
  public.course_ai_admin_get_analytics_summary('2025-01')->'runs'->>'costPerSuccessfulAnswerMicroUsd',
  null,
  'empty period costPerSuccessfulAnswerMicroUsd is null (never fabricated 0)'
);
-- ANA-09: observer cannot inspect per-account usage or mutate account quotas
select is(
  public.course_ai_admin_list_account_usage(:'cur_period', 10, null)->>'error',
  'forbidden',
  'observer denied per-account usage list'
);
select is(
  public.course_ai_admin_get_account_usage_detail('a1000000-0000-4000-8000-000000000005', :'cur_period', 10)->>'error',
  'forbidden',
  'observer denied per-account usage detail'
);
select is(
  public.course_ai_admin_set_account_quota('a1000000-0000-4000-8000-000000000005', :'cur_period', 1000, true, null, true, 'observer try')->>'error',
  'forbidden',
  'observer denied set account quota'
);

-- ANA-09: config_editor and evaluator also denied per-account usage reads
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000003","session_id":"a2000000-0000-4000-8000-000000000003","role":"authenticated","aal":"aal2"}';
select is(
  public.course_ai_admin_list_account_usage(:'cur_period', 10, null)->>'error',
  'forbidden',
  'config_editor denied per-account usage list'
);
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000004","session_id":"a2000000-0000-4000-8000-000000000004","role":"authenticated","aal":"aal2"}';
select is(
  public.course_ai_admin_get_account_usage_detail('a1000000-0000-4000-8000-000000000005', :'cur_period', 10)->>'error',
  'forbidden',
  'evaluator denied per-account usage detail'
);
reset role;

-- Seed active budget policy ($10 global, $8 student pool, $2 shared pool, $2 default account cap),
-- approved endpoint, and synthetic ledger attempts (settled + reserved + rollover uncertain + failed_unbilled).
update course_ai.budget_policies set active = false where period_key = :'cur_period' and active;
insert into course_ai.budget_policies (
  period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
  default_account_cap_micro_usd, active, approved_by, runtime_environment,
  account_rpm, account_tpm, account_concurrency,
  provider_rpm, provider_tpm, provider_concurrency,
  global_rpm, global_tpm, global_concurrency
) values (
  :'cur_period', 10000000, 8000000, 2000000,
  2000000, true, 'a1000000-0000-4000-8000-000000000001', 'local',
  60, 100000, 10,
  60, 100000, 10,
  60, 100000, 10
);

insert into course_ai.endpoint_approvals (
  endpoint_id, provider, model_revision, modality, capability_class,
  region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
  input_nano_usd_per_token, output_nano_usd_per_token,
  max_rpm, max_tpm, max_concurrency,
  approval_status, approved_by, approved_at, expires_at
) values (
  'ep-analytics-test', 'openrouter', 'openai/gpt-4o-mini-2024-07-18', 'text', 'routine_tutor',
  'eu', 'zero_data_retention', true, false, true,
  150, 600,
  60, 100000, 10,
  'approved', 'a1000000-0000-4000-8000-000000000001', clock_timestamp(), clock_timestamp() + interval '30 days'
);

insert into course_ai.ledger_attempts (
  user_id, endpoint_id, capability, quota_group, period_key,
  payload_sha256, idempotency_key,
  est_input_tokens, est_output_tokens, input_nano_usd_per_token, output_nano_usd_per_token,
  reserved_micro_usd, settled_micro_usd, actual_over_reserve_micro_usd,
  input_tokens, output_tokens, dispatch_state, remote_occupied, receipt_id, settled_at
) values
  -- Student A settled attempt in current period (500,000 micro-USD)
  ('a1000000-0000-4000-8000-000000000005', 'ep-analytics-test', 'tutor', 'student_pool', :'cur_period',
   repeat('1', 64), 'ana-settled-a1', 1000, 500, 150, 600, 450000, 500000, 50000, 1200, 600, 'settled', false, 'rcpt-ana-1', clock_timestamp()),
  -- Student A active reserved attempt in current period (200,000 micro-USD)
  ('a1000000-0000-4000-8000-000000000005', 'ep-analytics-test', 'tutor', 'student_pool', :'cur_period',
   repeat('2', 64), 'ana-res-a2', 500, 200, 150, 600, 200000, 0, 0, 0, 0, 'reserved', false, null, null),
  -- Student B uncertain rollover liability from previous month (300,000 micro-USD) — must survive rollover (ANA-07)
  ('a1000000-0000-4000-8000-000000000006', 'ep-analytics-test', 'tutor', 'student_pool', :'prev_period',
   repeat('3', 64), 'ana-unc-b1', 800, 300, 150, 600, 300000, 0, 0, 0, 0, 'uncertain_quarantined', true, null, null),
  -- Student B failed_unbilled attempt in current period (0 micro-USD)
  ('a1000000-0000-4000-8000-000000000006', 'ep-analytics-test', 'tutor', 'student_pool', :'cur_period',
   repeat('4', 64), 'ana-fail-b2', 400, 100, 150, 600, 100000, 0, 0, 0, 0, 'failed_unbilled', false, null, null);

-- 4. Owner reads aggregate summary and verifies exact conservation (spent + reserved + uncertain = committedExposure)
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000001","session_id":"a2000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';

select public.course_ai_admin_get_analytics_summary(:'cur_period') as agg_rep \gset
select is((:'agg_rep'::jsonb->'budget'->>'spentMicroUsd')::bigint, 500000::bigint, 'summary reports exact settled micro-USD');
select is((:'agg_rep'::jsonb->'budget'->>'reservedMicroUsd')::bigint, 200000::bigint, 'summary reports exact live reserved micro-USD');
select is((:'agg_rep'::jsonb->'budget'->>'uncertainMicroUsd')::bigint, 300000::bigint, 'summary includes rollover uncertain liability (ANA-07)');
select is(
  (:'agg_rep'::jsonb->'budget'->>'committedExposureMicroUsd')::bigint,
  (:'agg_rep'::jsonb->'budget'->>'spentMicroUsd')::bigint
    + (:'agg_rep'::jsonb->'budget'->>'reservedMicroUsd')::bigint
    + (:'agg_rep'::jsonb->'budget'->>'uncertainMicroUsd')::bigint,
  'conservation identity holds: spent + reserved + uncertain = committedExposure'
);
select is((:'agg_rep'::jsonb->'budget'->>'availableHeadroomMicroUsd')::bigint, 9000000::bigint, 'available headroom = globalCap - committed');
select is((:'agg_rep'::jsonb->'attempts'->>'reconciliationCoverageRatio')::numeric, 0.500000::numeric, 'reconciliation coverage = (1 settled + 1 failed_unbilled) / 4 = 0.5');
select is((:'agg_rep'::jsonb->'runs'->>'activeAiAccounts')::bigint, 2::bigint, 'activeAiAccounts counts both distinct accounts');
select is(:'agg_rep'::jsonb->'modelBreakdown'->0->>'endpointId', 'ep-analytics-test', 'modelBreakdown aggregates by endpoint without account IDs');

-- 5. Owner quota mutation requires MFA aal2 step-up and enforces pool/global ceiling
select is(
  public.course_ai_admin_set_account_quota('a1000000-0000-4000-8000-000000000005', :'cur_period', 1500000, false, now() + interval '7 days', true, 'no mfa yet')->>'error',
  'step_up_required',
  'set_account_quota requires MFA aal2 step-up'
);

reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('a1000000-0000-4000-8000-ffff00000001', 'a1000000-0000-4000-8000-000000000001', 'totp', 'verified', now(), now(), 'test-totp-secret');
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000001","session_id":"a2000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';

select is(
  public.course_ai_admin_set_account_quota('a1000000-0000-4000-8000-000000000005', :'cur_period', 9000000, false, now() + interval '7 days', true, 'too high')->'errors'->>0,
  'account_cap_exceeds_pool_or_global_cap',
  'account override cannot enlarge student_pool or global cap'
);

select is(
  public.course_ai_admin_set_account_quota('a1000000-0000-4000-8000-000000000005', :'cur_period', 1500000, true, now() + interval '7 days', true, 'pause student A AI only')->>'aiPaused',
  'true',
  'owner with aal2 can pause AI and set scoped cap override'
);

-- 6. Owner reads paginated per-account list and single-account detail (both audited)
select public.course_ai_admin_list_account_usage(:'cur_period', 1, null) as page1 \gset
select is(jsonb_array_length(:'page1'::jsonb->'items'), 1, 'cursor pagination respects limit=1');
select is(:'page1'::jsonb->>'nextCursor', 'a1000000-0000-4000-8000-000000000005', 'nextCursor points to last returned accountId');

select public.course_ai_admin_get_account_usage_detail('a1000000-0000-4000-8000-000000000005', :'cur_period', 10) as det_a \gset
select is((:'det_a'::jsonb->'totals'->>'committedExposureMicroUsd')::bigint, 700000::bigint, 'account detail shows exact 700,000 micro-USD exposure');
select is((:'det_a'::jsonb->'quota'->>'aiPaused')::boolean, true, 'account detail reflects active AI pause');
reset role;

-- Verify immutable audit events were recorded for quota update, list read, and detail read
select ok(
  (select count(*) >= 3
     from course_ai.admin_audit_events
    where actor_user_id = 'a1000000-0000-4000-8000-000000000001'
      and action in ('account.quota.updated', 'analytics.accounts.list', 'analytics.account.read')),
  'privileged quota write and account reads append immutable audit events'
);

-- 7. Admission enforcement: paused account is blocked with account_ai_paused inside course_ai.admit
select is(
  course_ai.admit(
    'a1000000-0000-4000-8000-000000000005',
    'ep-analytics-test',
    :'cur_period',
    'student_pool',
    'tutor',
    100,
    100
  )->>'error',
  'account_ai_paused',
  'course_ai.admit blocks AI dispatch when account is paused'
);

-- Unpause with an expired override cap (higher than default) and verify admit falls back to default cap (2,000,000)
update course_ai.account_quotas
   set ai_paused = false, cap_micro_usd = 5000000, expires_at = clock_timestamp() - interval '1 minute'
 where user_id = 'a1000000-0000-4000-8000-000000000005' and period_key = :'cur_period';

-- Student A already has 700,000 exposure; an attempt reserving 1,500,000 exceeds default cap 2,000,000 (even though expired override was 5,000,000)
select is(
  course_ai.admit(
    'a1000000-0000-4000-8000-000000000005',
    'ep-analytics-test',
    :'cur_period',
    'student_pool',
    'tutor',
    10000000,
    1
  )->>'error',
  'account_budget_exhausted',
  'expired account override falls back to default_account_cap_micro_usd inside course_ai.admit'
);

-- 8. ANA-12 / admission parity: without an active budget policy, effectiveCapMicroUsd & availableMicroUsd are null even when an override row exists
update course_ai.budget_policies set active = false where period_key = :'cur_period' and active;
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1000000-0000-4000-8000-000000000001","session_id":"a2000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select public.course_ai_admin_get_account_usage_detail('a1000000-0000-4000-8000-000000000005', :'cur_period', 10) as det_nopol \gset
select is(
  (:'det_nopol'::jsonb->'quota'->>'effectiveCapMicroUsd') is null
    and (:'det_nopol'::jsonb->'totals'->>'availableMicroUsd') is null
    and (:'det_nopol'::jsonb->'quota'->>'overrideCapMicroUsd')::bigint = 5000000::bigint,
  true,
  'account detail returns null effectiveCap and availableMicroUsd when no active budget policy exists'
);
select public.course_ai_admin_list_account_usage(:'cur_period', 1, null) as list_nopol \gset
select is(
  (:'list_nopol'::jsonb->'items'->0->>'effectiveCapMicroUsd') is null
    and (:'list_nopol'::jsonb->'items'->0->>'overrideCapMicroUsd')::bigint = 5000000::bigint,
  true,
  'account list returns null effectiveCapMicroUsd when no active budget policy exists'
);
reset role;

select * from finish();
rollback;
