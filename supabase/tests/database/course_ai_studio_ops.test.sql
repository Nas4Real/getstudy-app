begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(35);

-- Seed owner, config_editor, and ordinary student with live sessions inside rolled-back tx
insert into auth.users (id, created_at, is_anonymous, raw_user_meta_data) values
  ('1a111111-1111-4111-8111-111111111111', now(), false, '{}'),
  ('2b222222-2222-4222-8222-222222222222', now(), false, '{}'),
  ('3c333333-3333-4333-8333-333333333333', now(), false, '{"role":"owner"}');

insert into auth.sessions (id, user_id, not_after) values
  ('1a111111-1111-4111-8111-aaaaaaaaaaaa', '1a111111-1111-4111-8111-111111111111', now() + interval '1 hour'),
  ('2b222222-2222-4222-8222-bbbbbbbbbbbb', '2b222222-2222-4222-8222-222222222222', now() + interval '1 hour'),
  ('3c333333-3333-4333-8333-cccccccccccc', '3c333333-3333-4333-8333-333333333333', now() + interval '1 hour');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('1a111111-1111-4111-8111-111111111111', 'owner', true, 'seed'),
  ('2b222222-2222-4222-8222-222222222222', 'config_editor', true, 'seed');

-- 1. Non-admin student receives null from all 5 operational wrappers (zero route oracle)
set local role authenticated;
set local request.jwt.claims = '{"sub":"3c333333-3333-4333-8333-333333333333","session_id":"3c333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
select ok(
  public.course_ai_admin_upsert_endpoint('ep-1','p','m','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'probe') is null
  and public.course_ai_admin_set_endpoint_status('ep-1','revoked',false,'probe') is null
  and public.course_ai_admin_set_budget_policy('2026-12',0,0,0,0,false,'probe') is null
  and public.course_ai_admin_list_uncertain_attempts(10) is null
  and public.course_ai_admin_reconcile_attempt('4d444444-4444-4444-8444-444444444444','r1','failed_unbilled',0,0,true,'probe') is null,
  'student receives null from all 5 operational studio wrappers'
);

-- 2. config_editor gets forbidden on endpoint approval, budget policy, and reconciliation
set local request.jwt.claims = '{"sub":"2b222222-2222-4222-8222-222222222222","session_id":"2b222222-2222-4222-8222-bbbbbbbbbbbb","role":"authenticated","aal":"aal2"}';
select is((public.course_ai_admin_upsert_endpoint('ep-1','p','m','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'ed'))->>'error', 'forbidden', 'config_editor forbidden on endpoint upsert');
select is((public.course_ai_admin_set_endpoint_status('bad/id','invalid_status',false,''))->>'error', 'forbidden', 'config_editor gets forbidden before param validation on endpoint status (F-06)');
select is((public.course_ai_admin_set_budget_policy('2026-12',0,0,0,0,false,'ed'))->>'error', 'forbidden', 'config_editor forbidden on budget policy');
select is((public.course_ai_admin_list_uncertain_attempts(10))->>'error', 'forbidden', 'config_editor forbidden on uncertain queue');
select is((public.course_ai_admin_reconcile_attempt('4d444444-4444-4444-8444-444444444444','r1','failed_unbilled',0,0,true,'ed'))->>'error', 'forbidden', 'config_editor forbidden on reconciliation');

-- 3. Owner endpoint governance: blocks :free/:online/openrouter/auto, unpaid pricing, missing private approval, and missing aal2
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"1a111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal1"}';
select is((public.course_ai_admin_upsert_endpoint('ep-free','openrouter','deepseek/v4:free','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'free'))->>'error', 'validation_failed', 'rejects :free model slug');
select is((public.course_ai_admin_upsert_endpoint('ep-onl','openrouter','deepseek/v4:online','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'online'))->>'error', 'validation_failed', 'rejects :online egress slug');
select is((public.course_ai_admin_upsert_endpoint('ep-auto','openrouter','openrouter/auto','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'auto'))->>'error', 'validation_failed', 'rejects openrouter/auto slug');
select is((public.course_ai_admin_upsert_endpoint('ep-eu','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,180,800,60,120000,4,'approved',now()+interval '30 days',true,'need aal2'))->>'error', 'step_up_required', 'approving endpoint requires live aal2 session');

-- Upgrade owner session to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('1a111111-1111-4111-8111-ffff00000001', '1a111111-1111-4111-8111-111111111111', 'totp', 'verified', now(), now(), 'test-totp-secret');
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"1a111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is((public.course_ai_admin_upsert_endpoint('ep-unpaid','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,0,0,60,120000,4,'approved',now()+interval '30 days',true,'zero price'))->>'error', 'validation_failed', 'approving zero-priced endpoint fails closed');
select is((public.course_ai_admin_upsert_endpoint('ep-nopriv','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',false,180,800,60,120000,4,'approved',now()+interval '30 days',true,'no priv'))->>'error', 'validation_failed', 'approving non-private-approved endpoint fails closed');
select is((public.course_ai_admin_upsert_endpoint('ep-exp','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,180,800,60,120000,4,'approved',now()-interval '1 minute',true,'expired'))->>'error', 'validation_failed', 'approving already-expired endpoint fails closed');

select is((public.course_ai_admin_upsert_endpoint('ep-eu','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,180,800,60,120000,4,'approved',now()+interval '30 days',true,'approved paid zdr'))->>'approvalStatus', 'approved', 'owner approves valid paid ZDR endpoint with aal2');
-- F-03 & F-04: URL path-unsafe endpointId fails closed; huge INT8 pricing never overflows bigint addition
select is((public.course_ai_admin_upsert_endpoint('ep/slash','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,180,800,60,120000,4,'draft',now()+interval '30 days',true,'slash'))->>'error', 'invalid_request', 'rejects URL path-unsafe endpointId with slash (F-03)');
select is((public.course_ai_admin_upsert_endpoint('ep-big-price','approved-eu','deepseek/v4-flash','text','routine_tutor','eu-west','zdr_0d',true,9000000000000000000,9000000000000000000,60,120000,4,'approved',now()+interval '30 days',true,'huge price'))->>'approvalStatus', 'approved', 'huge bigint pricing does not throw 22003 overflow (F-04)');

-- Emergency quarantine/revoke succeeds without step-up; re-approve requires aal2 step-up
select is((public.course_ai_admin_set_endpoint_status('ep-eu','quarantined',false,'latency spike'))->>'approvalStatus', 'quarantined', 'owner can immediately quarantine endpoint');
select is((public.course_ai_admin_set_endpoint_status('ep-eu','approved',false,'no step up'))->>'error', 'step_up_required', 're-approving endpoint requires step-up');
select is((public.course_ai_admin_set_endpoint_status('ep-eu','approved',true,'recovered'))->>'approvalStatus', 'approved', 'owner can re-approve endpoint with step-up');
select is((public.course_ai_admin_set_endpoint_status('ep-missing','revoked',false,'missing'))->>'error', 'not_found', 'missing endpoint returns not_found');

-- 4. Budget policy governance: pool bounds, aal2 for >0, immediate $0 emergency freeze, preserves runtime_environment & rate limits (F-01, F-02)
reset role;
insert into course_ai.budget_policies (
  period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
  default_account_cap_micro_usd, active, approved_by, runtime_environment,
  account_rpm, account_tpm, account_concurrency,
  provider_rpm, provider_tpm, provider_concurrency,
  global_rpm, global_tpm, global_concurrency
) values (
  to_char(now() at time zone 'UTC', 'YYYY-MM'), 50000, 40000, 10000, 5000, true, 'ops-seed', 'local',
  12, 24000, 2, 60, 120000, 4, 200, 400000, 10
);
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"1a111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';

select is((public.course_ai_admin_set_budget_policy(to_char(now() at time zone 'UTC', 'YYYY-MM'), 100000, 80000, 30000, 10000, true, 'overflow'))->>'error', 'validation_failed', 'rejects student+shared > global cap');
select is((public.course_ai_admin_set_budget_policy(to_char(now() at time zone 'UTC', 'YYYY-MM'), 100000, 50000, 20000, 60000, true, 'acct>pool'))->>'error', 'validation_failed', 'rejects default_account_cap > student_pool');
select is((public.course_ai_admin_set_budget_policy(to_char(now() at time zone 'UTC', 'YYYY-MM'), 100000, 80000, 20000, 10000, false, 'no step up'))->>'error', 'step_up_required', 'setting non-zero budget cap requires step-up');
select is((public.course_ai_admin_set_budget_policy(to_char(now() at time zone 'UTC', 'YYYY-MM'), 100000, 75000, 25000, 12500, true, 'raise cap'))->>'globalCapMicroUsd', '100000', 'owner sets active UTC budget policy with aal2');
select ok(
  ((public.course_ai_admin_overview('local'))->'budget'->>'studentPoolMicroUsd') = '75000'
  and ((public.course_ai_admin_overview('local'))->'budget'->>'sharedPoolMicroUsd') = '25000'
  and ((public.course_ai_admin_overview('local'))->'budget'->>'defaultAccountCapMicroUsd') = '12500',
  'admin_overview exposes active studentPool, sharedPool, and defaultAccountCap micro-USD (F-02)'
);
select is((public.course_ai_admin_set_budget_policy(to_char(now() at time zone 'UTC', 'YYYY-MM'), 0, 0, 0, 0, false, 'emergency zero freeze'))->>'globalCapMicroUsd', '0', 'owner can immediately freeze budget to $0 without step-up');
reset role;
select ok(
  exists (
    select 1 from course_ai.budget_policies
     where period_key = to_char(now() at time zone 'UTC', 'YYYY-MM')
       and active
       and runtime_environment = 'local'
       and account_rpm = 12 and account_tpm = 24000 and account_concurrency = 2
       and provider_rpm = 60 and provider_tpm = 120000 and provider_concurrency = 4
       and global_rpm = 200 and global_tpm = 400000 and global_concurrency = 10
  ),
  'budget policy updates and $0 freeze preserve runtime_environment and all 9 rate-limit columns (F-01)'
);

-- 5. Uncertain attempt reconciliation queue & atomic operator settle + over-reserve freeze preservation (F-06)
reset role;
update course_ai.emergency_controls set disabled = false where control_key = 'external_inference_disabled';
insert into course_ai.ledger_attempts (
  attempt_id, user_id, endpoint_id, capability, quota_group, period_key,
  payload_sha256, idempotency_key, est_input_tokens, est_output_tokens,
  input_nano_usd_per_token, output_nano_usd_per_token, reserved_micro_usd,
  dispatch_state, remote_occupied, http_status
) values (
  '5e555555-5555-4555-8555-555555555555',
  '3c333333-3333-4333-8333-333333333333',
  'ep-eu', 'tutor', 'student_pool', '2026-12',
  repeat('a', 64), 'idem-uncertain-1', 100, 100,
  180, 800, 98,
  'uncertain_quarantined', true, 504
);

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"1a111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(jsonb_array_length((public.course_ai_admin_list_uncertain_attempts(50))->'attempts'), 1, 'owner lists 1 uncertain quarantined attempt');
select is((public.course_ai_admin_reconcile_attempt('5e555555-5555-4555-8555-555555555555','gen-rec-1','settled',100,250,false,'no step up'))->>'error', 'step_up_required', 'reconciliation requires aal2 step-up');
select is((public.course_ai_admin_reconcile_attempt('5e555555-5555-4555-8555-555555555555','gen-rec-1','settled',100,250,true,'verified receipt over reserve'))->>'state', 'settled', 'owner reconciles uncertain attempt to settled');
select is((public.course_ai_admin_reconcile_attempt('5e555555-5555-4555-8555-555555555555','gen-rec-1','settled',100,250,true,'verified receipt over reserve'))->>'idempotent', 'true', 'reconciliation replay is idempotent');
select is(jsonb_array_length((public.course_ai_admin_list_uncertain_attempts(50))->'attempts'), 0, 'reconciled attempt leaves uncertain queue');

-- Verify over-reserve settlement triggered external_inference_disabled=true and audit events recorded (F-06)
reset role;
select is((select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled'), true, 'over-reserve reconciliation automatically freezes external inference');
select ok(
  exists (select 1 from course_ai.admin_audit_events where action = 'endpoint.upsert' and target_id = 'ep-eu')
  and exists (select 1 from course_ai.admin_audit_events where action = 'endpoint.status.quarantined' and target_id = 'ep-eu')
  and exists (select 1 from course_ai.admin_audit_events where action = 'budget.policy.set')
  and exists (select 1 from course_ai.admin_audit_events where action = 'ledger.attempt.reconcile' and target_id = '5e555555-5555-4555-8555-555555555555'),
  'all operational mutations append durable admin_audit_events rows'
);

-- 6. Privilege & SECURITY INVOKER verification for all 5 new public operational wrappers
reset role;
select ok(
  (select count(*) = 5 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'course_ai_admin_upsert_endpoint',
        'course_ai_admin_set_endpoint_status',
        'course_ai_admin_set_budget_policy',
        'course_ai_admin_list_uncertain_attempts',
        'course_ai_admin_reconcile_attempt'
      )
      and not p.prosecdef
      and not has_function_privilege('anon', p.oid, 'EXECUTE')
      and not has_function_privilege('service_role', p.oid, 'EXECUTE')
      and has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  'all 5 public operational studio wrappers are SECURITY INVOKER and restricted to authenticated'
);

select * from finish();
rollback;
