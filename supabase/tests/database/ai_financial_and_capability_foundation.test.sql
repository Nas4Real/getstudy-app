-- GetStudy AI Master Plan v4.2 (PR 2A) — Comprehensive pgTAP Verification Suite
-- Verifies:
--   F01 / F09 / A01: Service-role-only atomic `admin_probe` ledger, daily probe cap, global/pool
--     exposure accounting, zero student account quota/rate-limit pollution, and authenticated RBAC/MFA/rate limit.
--   F04 / F11 / A02 / A08: Server-owned qualification staging runs (`endpoint_qualification_runs`),
--     append-only immutable receipts (`endpoint_qualification_receipts`), and 3-probe server minting.
--   F05 / F12: Security-relevant qualification invalidation across BOTH `v1` and `v2` upsert RPCs,
--     receipt verification on `v2`, and preservation on non-security edits.
--   F02: `review_binding` v2 hashes explicit columns (excluding `updated_at`) across all 4 routing slots.
--   F03 / A07: `lean` hard lock, dual-tier escalation + per-tier backup failover, atomic pre-dispatch
--     downgrade allowed ONLY before claim and forbidden after claim, 49 KB config cap.
--   A11: Additive `record_ai_run_stage_metric_v2` & content-free `course_ai_admin_stage_metrics_summary`.

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(50);

-- 1. Privilege & SECURITY INVOKER checks for all PR 2A public wrappers
select ok(
  not has_function_privilege('authenticated', 'public.course_ai_service_reserve_admin_probe(uuid,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_service_reserve_admin_probe(uuid,text,text,text,text,integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_service_reserve_admin_probe(uuid,text,text,text,text,integer,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_service_settle_admin_probe(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_service_settle_admin_probe(uuid,text,integer,integer,text,integer,integer,bigint,text,integer,integer,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_service_record_qualification_probe(uuid,text,uuid,text,jsonb,text,text,boolean,text,text,text,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_service_record_qualification_probe(uuid,text,uuid,text,jsonb,text,text,boolean,text,text,text,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_service_mint_qualification_receipt(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.course_ai_service_mint_qualification_receipt(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.record_ai_run_stage_metric_v2(uuid,text,integer,integer,integer,text,text,bigint,jsonb,text,text,text,boolean,boolean,text,boolean,bigint)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.record_ai_run_stage_metric_v2(uuid,text,integer,integer,integer,text,text,bigint,jsonb,text,text,text,boolean,boolean,text,boolean,bigint)', 'EXECUTE'),
  'F09 / A02 / A11: all service probe, qualification, and v2 telemetry wrappers deny authenticated/anon and allow only service_role'
);

select ok(
  has_function_privilege('authenticated', 'public.course_ai_admin_authorize_probe_request(text,boolean,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_admin_authorize_probe_request(text,boolean,text)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.course_ai_admin_authorize_probe_request(text,boolean,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.course_ai_admin_upsert_endpoint_v2(text,text,text,text,text,text,text,boolean,bigint,bigint,integer,integer,integer,text,timestamptz,boolean,text,text,boolean,uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.course_ai_admin_stage_metrics_summary(integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_admin_stage_metrics_summary(integer)', 'EXECUTE'),
  'authenticated admin wrappers enforce least privilege and deny anon'
);

-- Seed owner, observer, student, live sessions, budget policy, and test endpoints
create temp table _pr2a_vars (k text primary key, v text) on commit drop;
grant select on _pr2a_vars to authenticated;
insert into _pr2a_vars values ('period', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'));

insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
  ('7a000000-0000-4000-8000-000000000001', 'pr2a-owner@getstudy.app', now(), false, '{}'),
  ('7a000000-0000-4000-8000-000000000002', 'pr2a-obs@getstudy.app', now(), false, '{}'),
  ('7a000000-0000-4000-8000-000000000003', 'pr2a-student@getstudy.app', now(), false, '{}');

insert into auth.sessions (id, user_id, not_after) values
  ('7b000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('7b000000-0000-4000-8000-000000000002', '7a000000-0000-4000-8000-000000000002', now() + interval '1 hour'),
  ('7b000000-0000-4000-8000-000000000003', '7a000000-0000-4000-8000-000000000003', now() + interval '1 hour');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('7a000000-0000-4000-8000-000000000001', 'owner', true, 'pr2a-seed'),
  ('7a000000-0000-4000-8000-000000000002', 'observer', true, 'pr2a-seed');

update course_ai.emergency_controls
   set disabled = false
 where control_key in ('global_ai_disabled', 'external_inference_disabled');

update course_ai.budget_policies
   set active = false
 where period_key = (select v from _pr2a_vars where k = 'period');

insert into course_ai.budget_policies (
  period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
  default_account_cap_micro_usd, daily_probe_cap_micro_usd, active, approved_by, runtime_environment,
  account_rpm, account_tpm, account_concurrency,
  provider_rpm, provider_tpm, provider_concurrency,
  global_rpm, global_tpm, global_concurrency
) values (
  (select v from _pr2a_vars where k = 'period'),
  200000, 150000, 50000, 10000, 15000, true, 'pr2a-seed', 'local',
  10, 50000, 2, 60, 500000, 10, 200, 1000000, 20
);

insert into course_ai.endpoint_approvals (
  endpoint_id, provider, exact_endpoint_slug, safety_retention, model_revision,
  modality, capability_class, region, retention_policy,
  zdr_enforced, allow_data_collection, private_data_approved,
  input_nano_usd_per_token, output_nano_usd_per_token,
  max_rpm, max_tpm, max_concurrency,
  approval_status, approved_by, approved_at, expires_at
) values
  ('ep-pr2a-aff', 'Azure', 'azure', false, 'openai/gpt-6-luna',
   'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
   true, false, true, 100, 500, 60, 200000, 4,
   'approved', 'pr2a-seed', now(), now() + interval '60 days'),
  ('ep-pr2a-aff-bak', 'DeepInfra', 'deepinfra/fp8', false, 'mistralai/mistral-small-3.2-24b-instruct',
   'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
   true, false, true, 75, 200, 60, 200000, 4,
   'approved', 'pr2a-seed', now(), now() + interval '60 days'),
  ('ep-pr2a-prem', 'Google', 'google-vertex/global', false, 'anthropic/claude-sonnet-5.6',
   'text', 'deep_tutor', 'eu-west', 'zero_data_retention',
   true, false, true, 2000, 10000, 60, 200000, 4,
   'approved', 'pr2a-seed', now(), now() + interval '60 days'),
  ('ep-pr2a-prem-bak', 'Azure', 'azure', false, 'openai/gpt-5.4',
   'text', 'deep_tutor', 'eu-west', 'zero_data_retention',
   true, false, true, 2500, 15000, 60, 200000, 4,
   'approved', 'pr2a-seed', now(), now() + interval '60 days');

-- 2. F09: Authenticated admin probe authorization (ADM-01 null for student, forbidden for observer, aal2 required, 5/min limit)
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000003","session_id":"7b000000-0000-4000-8000-000000000003","role":"authenticated","aal":"aal2"}';
select is(public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'student probe'), null, 'student receives null on probe authorization (ADM-01)');

set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","session_id":"7b000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal2"}';
select is((public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'observer probe'))->>'error', 'forbidden', 'observer forbidden on probe authorization');

set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';
select is((public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'owner aal1 probe'))->>'error', 'step_up_required', 'owner probe authorization requires live aal2');

reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('7c000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000001', 'totp', 'verified', now(), now(), 'totp-secret');
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select is((public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 1'))->>'ok', 'true', 'owner aal2 probe auth #1 succeeds');
select ok(
  (public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 2'))->>'ok' = 'true'
  and (public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 3'))->>'ok' = 'true'
  and (public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 4'))->>'ok' = 'true'
  and (public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 5'))->>'ok' = 'true',
  'owner aal2 probe auth #2..#5 succeed'
);
select is((public.course_ai_admin_authorize_probe_request('ep-pr2a-aff', true, 'probe 6'))->>'error', 'probe_rate_limited', '6th probe within 60s hits DB-serialized rate limit');

-- 3. F01 / F09 / A01: Service-role atomic admin_probe reserve + settle, daily cap, zero student account pollution
reset role;
-- Attempt exceeding $0.03 per-probe cap fails closed
select is(
  (course_ai.service_reserve_admin_probe(
    '7a000000-0000-4000-8000-000000000001', 'ep-pr2a-prem',
    (select v from _pr2a_vars where k = 'period'), repeat('a', 64), 'probe-too-big', 5000, 3000
  ))->>'error',
  'probe_cost_cap_exceeded',
  'F01: probe > $0.03 is rejected atomically'
);

-- Reserve valid 10,000 uUSD probe (out of 15,000 uUSD daily_probe_cap)
insert into _pr2a_vars (k, v)
select 'probe1', (course_ai.service_reserve_admin_probe(
  '7a000000-0000-4000-8000-000000000001', 'ep-pr2a-prem',
  (select v from _pr2a_vars where k = 'period'), repeat('b', 64), 'probe-ok-1', 1000, 800
))::text;

select ok(
  ((select v::jsonb from _pr2a_vars where k = 'probe1')->>'state') = 'sending'
  and ((select v::jsonb from _pr2a_vars where k = 'probe1')->>'reservedMicroUsd')::bigint = 10000,
  'F01/F09: service_reserve_admin_probe atomically reserves + claims sending state'
);

-- A01: Verify pool_active_holds increased by 10,000 while account_active_holds stayed 0!
select is(
  course_ai.current_exposure_micro_usd((select v from _pr2a_vars where k = 'period'), '7a000000-0000-4000-8000-000000000001', null),
  0::bigint,
  'A01: admin_probe NEVER charges owner personal account exposure'
);
select is(
  course_ai.current_exposure_micro_usd((select v from _pr2a_vars where k = 'period'), null, 'shared_pool'),
  10000::bigint,
  'F01/A01: admin_probe counts toward shared_pool and global exposure'
);

-- Second probe of 10,000 uUSD exceeds 15,000 uUSD daily_probe_cap_micro_usd
select is(
  (course_ai.service_reserve_admin_probe(
    '7a000000-0000-4000-8000-000000000001', 'ep-pr2a-prem',
    (select v from _pr2a_vars where k = 'period'), repeat('c', 64), 'probe-over-daily', 1000, 800
  ))->>'error',
  'daily_probe_budget_exhausted',
  'F09: dedicated daily_probe_cap_micro_usd blocks excess probe spend atomically'
);

-- Settle probe1 for 6,000 uUSD (under reserve) and confirm account exposure stays 0, pool exposure becomes 6,000
select is(
  (course_ai.service_settle_admin_probe(
    ((select v::jsonb from _pr2a_vars where k = 'probe1')->>'attemptId')::uuid,
    'gen-probe-1', 1000, 400, 'settled', 200, null, 6000, 'anthropic/claude-sonnet-5.6', 0, 0, 'Google'
  ))->>'state',
  'settled',
  'F09: service_settle_admin_probe settles actual probe cost'
);
select ok(
  course_ai.current_exposure_micro_usd((select v from _pr2a_vars where k = 'period'), '7a000000-0000-4000-8000-000000000001', null) = 0::bigint
  and course_ai.current_exposure_micro_usd((select v from _pr2a_vars where k = 'period'), null, 'shared_pool') = 6000::bigint,
  'A01: after settlement, personal account exposure remains 0 and shared_pool settled = 6000'
);

-- A01 P1 #2: admin_get_account_usage_detail excludes admin_probe rows from owner's personal account detail
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select ok(
  ((public.course_ai_admin_get_account_usage_detail('7a000000-0000-4000-8000-000000000001', (select v from _pr2a_vars where k = 'period'), 25))->'totals'->>'spentMicroUsd')::bigint = 0
  and jsonb_array_length((public.course_ai_admin_get_account_usage_detail('7a000000-0000-4000-8000-000000000001', (select v from _pr2a_vars where k = 'period'), 25))->'recentAttempts') = 0,
  'A01: admin_get_account_usage_detail excludes admin_probe spend and attempts from personal account view'
);
reset role;

-- 4. F04 / F11 / A02: Server-owned 3-probe qualification staging run & append-only immutable receipt
insert into _pr2a_vars (k, v)
select 'qrun', (course_ai.service_record_qualification_probe(
  null, 'ep-pr2a-aff', '7a000000-0000-4000-8000-000000000001', 'probe_1',
  '{"passed":true,"latencyMs":420}'::jsonb,
  'azure', 'eu-west', false, repeat('1', 64), 'verified_zdr', 'guard-1', 'byok_disallowed'
))->>'runId';

-- Minting before all 3 probes pass fails closed
select is(
  (course_ai.service_mint_qualification_receipt(
    (select v::uuid from _pr2a_vars where k = 'qrun'),
    '{"schemaVersion":"endpoint-capability-v1","strictJsonSchemaSupported":true,"temperatureSupported":false,"reasoningMode":"mandatory","reasoningEffortSupported":true,"minReasoningBudgetTokens":1024,"maxOutputTokens":1600,"maxInputContextTokens":128000,"providerTimeoutMs":18000,"measuredTokensPerSec":95}'::jsonb
  ))->>'error',
  'incomplete_probe_matrix',
  'A02: cannot mint qualification receipt before all 3 server-verified probes pass'
);

select ok(
  (course_ai.service_record_qualification_probe(
    (select v::uuid from _pr2a_vars where k = 'qrun'), 'ep-pr2a-aff', '7a000000-0000-4000-8000-000000000001', 'probe_2',
    '{"passed":true,"latencyMs":880}'::jsonb
  ))->>'status' = 'in_progress'
  and (course_ai.service_record_qualification_probe(
    (select v::uuid from _pr2a_vars where k = 'qrun'), 'ep-pr2a-aff', '7a000000-0000-4000-8000-000000000001', 'probe_3',
    '{"passed":true,"latencyMs":610}'::jsonb
  ))->>'status' = 'in_progress',
  'A02: server records probe_2 and probe_3 into server-owned staging run'
);

insert into _pr2a_vars (k, v)
select 'qreceipt', (course_ai.service_mint_qualification_receipt(
  (select v::uuid from _pr2a_vars where k = 'qrun'),
  '{"schemaVersion":"endpoint-capability-v1","strictJsonSchemaSupported":true,"temperatureSupported":false,"reasoningMode":"mandatory","reasoningEffortSupported":true,"minReasoningBudgetTokens":1024,"maxOutputTokens":1600,"maxInputContextTokens":128000,"providerTimeoutMs":18000,"measuredTokensPerSec":95}'::jsonb,
  '["response_format","reasoning"]'::jsonb,
  '{"effort":"low"}'::jsonb,
  '{"maxProbeMicroUsd":30000}'::jsonb,
  '{"probesPassed":3}'::jsonb,
  30
))->>'receiptId';

select ok((select v from _pr2a_vars where k = 'qreceipt') is not null, 'F04: server mints immutable qualification receipt after 3 passing probes');

-- Verify immutability trigger blocks UPDATE/DELETE on receipts
select throws_ok(
  format($$update course_ai.endpoint_qualification_receipts set safety_retention = true where receipt_id = '%s'$$, (select v from _pr2a_vars where k = 'qreceipt')),
  'P0001',
  'course_ai.endpoint_qualification_receipts is append-only and immutable',
  'F04: endpoint_qualification_receipts rejects UPDATE'
);
select throws_ok(
  format($$delete from course_ai.endpoint_qualification_receipts where receipt_id = '%s'$$, (select v from _pr2a_vars where k = 'qreceipt')),
  'P0001',
  'course_ai.endpoint_qualification_receipts is append-only and immutable',
  'F04: endpoint_qualification_receipts rejects DELETE'
);

-- 5. F05 / F12: admin_upsert_endpoint_v2 receipt verification + security-relevant invalidation across v1 & v2
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';

-- Mismatched price, mismatched safety_retention, blank whitespace slug, and unverified slug on approved without receipt all fail closed on v2
select is(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 999, 500, 60, 200000, 4, 'approved', now() + interval '60 days', true, 'price mismatch',
    'azure', false, (select v::uuid from _pr2a_vars where k = 'qreceipt')
  ))->>'error',
  'validation_failed',
  'F04/F11: v2 rejects receipt when pricing does not match receipt'
);
select is(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'approved', now() + interval '60 days', true, 'safety mismatch',
    'azure', true, (select v::uuid from _pr2a_vars where k = 'qreceipt')
  ))->>'error',
  'validation_failed',
  'P1 #3: v2 rejects receipt when p_safety_retention mismatches receipt'
);
select is(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'draft', now() + interval '60 days', true, 'blank slug',
    '   ', false, null
  ))->>'error',
  'invalid_request',
  'P1 #3: v2 rejects whitespace-only p_exact_endpoint_slug'
);

-- 2-step draft->approved bypass with unverified slug/safety_retention fails closed on BOTH v2 and admin_set_endpoint_status
select ok(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-draft-unqual', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'draft', now() + interval '60 days', true, 'draft unverified slug',
    'azure', false, null
  ))->>'approvalStatus' = 'draft'
  and (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-draft-unqual', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'approved', now() + interval '60 days', true, 'promote unverified slug via v2',
    null, null, null
  ))->>'error' = 'validation_failed',
  'P1 #3: 2-step draft->approved promotion of unverified slug/safety_retention is blocked in v2'
);
select is(
  (public.course_ai_admin_set_endpoint_status('ep-pr2a-draft-unqual', 'approved', true, 'promote via status'))->>'error',
  'validation_failed',
  'P1 #3: admin_set_endpoint_status also blocks promoting draft with unverified slug/safety_retention without receipt'
);

-- Valid receipt attaches capability_profile & receipt_id server-side
select is(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'approved', now() + interval '60 days', true, 'attach verified receipt',
    'azure', false, (select v::uuid from _pr2a_vars where k = 'qreceipt')
  ))->>'qualificationReceiptId',
  (select v from _pr2a_vars where k = 'qreceipt'),
  'F04/F05: v2 attaches server-issued qualification receipt'
);

-- Non-security edit via v1 (only max_rpm changed) PRESERVES qualification_receipt_id & capability_profile (F12)
select is(
  (public.course_ai_admin_upsert_endpoint(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 80, 200000, 4, 'approved', now() + interval '60 days', true, 'bump rpm only'
  ))->>'qualificationInvalidated',
  'false',
  'F12: non-security edit via v1 preserves existing qualification'
);

reset role;
select is(
  (select qualification_receipt_id::text from course_ai.endpoint_approvals where endpoint_id = 'ep-pr2a-aff'),
  (select v from _pr2a_vars where k = 'qreceipt'),
  'F12: receipt still intact after non-security v1 edit'
);

-- Security-relevant edit via v1 (model_revision changed) IMMEDIATELY INVALIDATES qualification_receipt_id & capability_profile (F12)
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_upsert_endpoint(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna-next', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 80, 200000, 4, 'approved', now() + interval '60 days', true, 'swap model via v1'
  ))->>'qualificationInvalidated',
  'true',
  'F12: security-relevant edit via v1 flags qualificationInvalidated=true'
);

reset role;
select ok(
  (select capability_profile is null and qualification_receipt_id is null
     from course_ai.endpoint_approvals where endpoint_id = 'ep-pr2a-aff'),
  'F12: security-relevant v1 edit cleared stale capability_profile and qualification_receipt_id'
);

-- Restore ep-pr2a-aff with receipt for routing tests
set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select ok(
  (public.course_ai_admin_upsert_endpoint_v2(
    'ep-pr2a-aff', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, 100, 500, 60, 200000, 4, 'approved', now() + interval '60 days', true, 'restore receipt',
    'azure', false, (select v::uuid from _pr2a_vars where k = 'qreceipt')
  ))->>'qualificationReceiptId' = (select v from _pr2a_vars where k = 'qreceipt'),
  'restored ep-pr2a-aff with valid receipt'
);

-- 6. A07 / F02 / F03: Config validation (>16KB up to 49KB, adaptive requires escalation), review_binding v2, lean lock, dual-tier admit_for_run
reset role;
select is(
  (course_ai.validate_studio_config_json(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'routing', jsonb_build_object('routineTutorEndpointId', 'ep-pr2a-aff', 'routineTutorBackupEndpointId', 'ep-pr2a-aff-bak'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'general_tutor_v1')),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false),
    'v83Policy', jsonb_build_object('activeProfile', 'adaptive')
  ), true))->>'valid',
  'false',
  'A07: adaptive profile without escalationTutorEndpointId fails validation'
);

-- Publish an adaptive dual-tier config on local environment and test review_binding v2 + dual-tier admit_for_run
insert into course_ai.config_revisions (
  revision_id, environment, version_number, draft_revision, status, config_json, config_sha256,
  validation_passed, created_by, updated_by, published_by, published_at, passing_report_sha256, evaluated_generation
) values (
  '7d000000-0000-4000-8000-000000000001', 'local', 901, 1, 'published',
  jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'routing', jsonb_build_object(
      'routineTutorEndpointId', 'ep-pr2a-aff',
      'routineTutorBackupEndpointId', 'ep-pr2a-aff-bak',
      'escalationTutorEndpointId', 'ep-pr2a-prem',
      'escalationTutorBackupEndpointId', 'ep-pr2a-prem-bak'
    ),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'general_tutor_v1')),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false),
    'v83Policy', jsonb_build_object('activeProfile', 'adaptive', 'padding', repeat('x', 20000))
  ),
  encode(sha256(convert_to(jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', true, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'routing', jsonb_build_object(
      'routineTutorEndpointId', 'ep-pr2a-aff',
      'routineTutorBackupEndpointId', 'ep-pr2a-aff-bak',
      'escalationTutorEndpointId', 'ep-pr2a-prem',
      'escalationTutorBackupEndpointId', 'ep-pr2a-prem-bak'
    ),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1', 'general_tutor_v1')),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false),
    'v83Policy', jsonb_build_object('activeProfile', 'adaptive', 'padding', repeat('x', 20000))
  )::text, 'UTF8')), 'hex'),
  true, '7a000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000001',
  '7a000000-0000-4000-8000-000000000001', now(), repeat('e', 64), 1
);

update course_ai.config_revisions r
   set evaluated_binding = course_ai.review_binding(r, 1)
 where r.revision_id = '7d000000-0000-4000-8000-000000000001';

update course_ai.active_configs
   set active_revision_id = '7d000000-0000-4000-8000-000000000001', generation = 2
 where environment = 'local';

-- F02: Changing updated_at on an endpoint does NOT break review_current, while changing escalation pricing DOES!
update course_ai.endpoint_approvals set updated_at = clock_timestamp() + interval '1 second' where endpoint_id = 'ep-pr2a-prem';
select is(
  (select course_ai.review_current(r) from course_ai.config_revisions r where r.revision_id = '7d000000-0000-4000-8000-000000000001'),
  true,
  'F02: review_binding v2 excludes updated_at noise'
);

update course_ai.endpoint_approvals set input_nano_usd_per_token = 2100 where endpoint_id = 'ep-pr2a-prem';
select is(
  (select course_ai.review_current(r) from course_ai.config_revisions r where r.revision_id = '7d000000-0000-4000-8000-000000000001'),
  false,
  'F02: review_binding v2 invalidates review_current when escalation endpoint pricing changes'
);
update course_ai.endpoint_approvals set input_nano_usd_per_token = 2000 where endpoint_id = 'ep-pr2a-prem';

-- F03: Pre-dispatch budget denial on premium allows atomic affordable fallback under same run_scope!
select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000001', null,
    'ep-pr2a-prem', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('d', 64), 'idem-f03-prem-denied', 1000, 1200
  ))->>'error',
  'account_budget_exhausted',
  'F03: premium attempt exceeding 10,000 uUSD student cap is definitively denied pre-dispatch'
);

select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000001', null,
    'ep-pr2a-aff', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('d', 64), 'idem-f03-aff-fallback', 1000, 1000
  ))->>'state',
  'reserved',
  'F03: after definitive pre-dispatch premium denial, atomic affordable fallback succeeds under same run_scope'
);

-- Release first reserved attempt before starting second run_scope so budget/slots are clean
update course_ai.ledger_attempts set dispatch_state = 'released' where idempotency_key = 'idem-f03-aff-fallback';

-- F03: Once a premium attempt IS claimed (`sending`), downgrading to affordable under same run_scope is atomically FORBIDDEN!
insert into _pr2a_vars (k, v)
select 'prem_att', (course_ai.reserve_attempt(
  '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000002', null,
  'ep-pr2a-prem', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
  repeat('f', 64), 'idem-f03-prem-ok', 500, 400
))->>'attemptId';

select is(
  (course_ai.claim_dispatch((select v::uuid from _pr2a_vars where k = 'prem_att'), '7a000000-0000-4000-8000-000000000003'))->>'state',
  'sending',
  'F03: escalation primary attempt claims dispatch cleanly'
);

select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000002', null,
    'ep-pr2a-aff', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('f', 64), 'idem-f03-illegal-downgrade', 500, 400
  ))->>'error',
  'downgrade_after_dispatch_forbidden',
  'F03: downgrading to affordable after premium dispatch claim is atomically forbidden'
);

-- Strict per-tier failover: settling escalation primary as 503 failed_unbilled STILL blocks cross-tier downgrade to affordable (P1 #1) and authorizes escalation backup ONLY!
select is(
  (course_ai.settle_attempt(
    (select v::uuid from _pr2a_vars where k = 'prem_att'), null, 0, 0, 'failed_unbilled', 503, null
  ))->>'backupAuthorized',
  'true',
  'escalation primary 503 failed_unbilled authorizes backup'
);

select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000002', null,
    'ep-pr2a-aff', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('f', 64), 'idem-f03-post-fail-downgrade', 500, 400
  ))->>'error',
  'downgrade_after_dispatch_forbidden',
  'P1 #1: cross-tier downgrade to affordable after dispatched failed_unbilled premium attempt is forbidden'
);

select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000002', null,
    'ep-pr2a-aff-bak', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('f', 64), 'idem-f03-cross-tier-bak', 500, 400
  ))->>'error',
  'backup_not_authorized',
  'strict per-tier backup rejects cross-tier routine backup on escalation failure'
);

select is(
  (course_ai.reserve_attempt(
    '7a000000-0000-4000-8000-000000000003', '7e000000-0000-4000-8000-000000000002', null,
    'ep-pr2a-prem-bak', 'tutor', 'student_pool', (select v from _pr2a_vars where k = 'period'),
    repeat('f', 64), 'idem-f03-esc-bak', 400, 300
  ))->>'state',
  'reserved',
  'strict per-tier backup authorizes matching escalation backup on escalation primary 503'
);

-- Lean profile hard lock inside admit_for_run
update course_ai.config_revisions
   set config_json = jsonb_set(config_json, '{v83Policy,activeProfile}', '"lean"'::jsonb),
       config_sha256 = encode(sha256(convert_to(jsonb_set(config_json, '{v83Policy,activeProfile}', '"lean"'::jsonb)::text, 'UTF8')), 'hex')
 where revision_id = '7d000000-0000-4000-8000-000000000001';
update course_ai.config_revisions r
   set evaluated_binding = course_ai.review_binding(r, 1)
 where r.revision_id = '7d000000-0000-4000-8000-000000000001';

select is(
  (course_ai.admit_for_run(
    '7a000000-0000-4000-8000-000000000003', 'ep-pr2a-aff',
    (select v from _pr2a_vars where k = 'period'), 'student_pool', 'tutor', 500, 400
  ))->>'error',
  'lean_profile_local_only',
  'lean profile fails closed inside admit_for_run'
);

-- 7. Routing state & admin_overview projections (owner vs observer canary privacy)
select ok(
  ((course_ai.get_active_routing_state('local', '7a000000-0000-4000-8000-000000000003', (select v from _pr2a_vars where k = 'period')))->'escalationEndpoint'->>'endpointId') = 'ep-pr2a-prem'
  and ((course_ai.get_active_routing_state('local', '7a000000-0000-4000-8000-000000000003', (select v from _pr2a_vars where k = 'period')))->'primaryEndpoint'->>'exactEndpointSlug') = 'azure',
  'get_active_routing_state projects escalationEndpoint and exactEndpointSlug'
);

set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","session_id":"7b000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal2"}';
select ok(
  (public.course_ai_admin_overview('local'))->'releasePosture'->>'posture' = 'GO'
  and jsonb_typeof((public.course_ai_admin_overview('local'))->'canaryAllowlist') = 'null',
  'observer receives releasePosture but null canaryAllowlist (no user UUID leak)'
);

set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select ok(
  jsonb_typeof((public.course_ai_admin_overview('local'))->'canaryAllowlist') = 'array'
  and ((public.course_ai_admin_overview('local'))->'budget'->>'dailyProbeCapMicroUsd')::bigint = 15000
  and ((public.course_ai_admin_overview('local'))->'budget'->>'probeSpentTodayMicroUsd')::bigint = 6000,
  'owner receives canaryAllowlist array plus dailyProbeCapMicroUsd and probeSpentTodayMicroUsd'
);

-- 8. A11: record_ai_run_stage_metric_v2 & content-free admin_stage_metrics_summary
reset role;
select security_internal.record_ai_run_stage_metric_v2(
  '7a000000-0000-4000-8000-000000000003', 'adaptive', 320, 1400, 90,
  'validated', null, 500, '[]'::jsonb,
  'explain', 'affordable', 'ep-pr2a-aff', false, false, null, true, 500
);
select security_internal.record_ai_run_stage_metric_v2(
  '7a000000-0000-4000-8000-000000000003', 'adaptive', 850, 4200, 75,
  'fallback_excerpts', 'schema_invalid', 1500, '[]'::jsonb,
  'solve', 'premium', 'ep-pr2a-prem', true, true, 'explicit_proof', false, 1500
);

set local role authenticated;
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000003","session_id":"7b000000-0000-4000-8000-000000000003","role":"authenticated","aal":"aal2"}';
select is(public.course_ai_admin_stage_metrics_summary(30), null, 'student receives null on stage metrics summary (ADM-01)');

set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","session_id":"7b000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal2"}';
select ok(
  ((public.course_ai_admin_stage_metrics_summary(30))->'technicalMetrics'->>'totalTurns')::bigint >= 2
  and ((public.course_ai_admin_stage_metrics_summary(30))->'technicalMetrics'->>'validatedAnswers')::bigint >= 1
  and ((public.course_ai_admin_stage_metrics_summary(30))->'unitEconomics'->>'costPerValidatedAnswerMicroUsd')::numeric >= 2000
  and ((public.course_ai_admin_stage_metrics_summary(30)) ? 'explicitFeedback'),
  'A11: observer reads content-free executive telemetry with cost-per-validated-answer incl. failed-but-billed turns'
);

-- 9. PR 2B: Close 2-step draft->approved unverified slug promotion across v2-draft + v1-approve
set local request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","session_id":"7b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select public.course_ai_admin_upsert_endpoint_v2(
  'ep-pr2b-v2-draft-v1-promote', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor',
  'eu-west', 'zero_data_retention', true, 100, 500, 60, 100000, 4,
  'draft', now() + interval '180 days', true, 'Create unverified draft with slug via v2',
  'azure/eu-west', false, null
);
select is(
  (public.course_ai_admin_upsert_endpoint(
    'ep-pr2b-v2-draft-v1-promote', 'Azure', 'openai/gpt-6-luna', 'text', 'routine_tutor',
    'eu-west', 'zero_data_retention', true, 100, 500, 60, 100000, 4,
    'approved', now() + interval '180 days', true, 'Attempt v1 promotion without receipt'
  ))->'errors'->>0,
  'qualification_receipt_required_for_exact_slug',
  'PR 2B: v1 admin_upsert_endpoint blocks 2-step draft->approved promotion of unverified exact_endpoint_slug'
);

select * from finish();
rollback;
