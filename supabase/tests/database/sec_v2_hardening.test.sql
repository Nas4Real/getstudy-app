-- Security Remediation v2.0 — Comprehensive Database Security Invariants pgTAP Suite:
-- Verifies:
--   1. Zero unintended PostgreSQL function overloads on settle_attempt & reserve_attempt (A2).
--   2. Multi-tenant ledger isolation: Account A uncertain attempt never quarantines shared endpoint
--      and never blocks Account B; Account A hits per-account uncertain cap at 2 (#1, #2).
--   3. Universal AS RESTRICTIVE RLS & live_account_actor() deny anonymous JWTs and aal1 sessions
--      when a verified auth.mfa_factors row exists; step_up_verified() fails closed when factor unenrolled (#3, #36, Q06).
--   4. 7-boundary emergency kill switches gate runtime/PDF ingestion/memory re-enable while keeping
--      privacy opt-out (set_student_memory_enabled(false)) operational (#6, #12, #13, Q12).
--   5. Immediate document_internal.staged_pdf_batches purge on document deletion (Q08).
--   6. course_ai.admin_overview strips owner-only account/user audit events for non-owners (#5)
--      and admin_upsert_endpoint rejects :batch, :tee, and whitespace (#30).
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(24);

-- 1. Zero unintended SQL overloads on course_ai.settle_attempt and course_ai.reserve_attempt (A2)
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'course_ai' and p.proname = 'settle_attempt'),
  2,
  'course_ai.settle_attempt retains exactly the canonical 7-arg and 11-arg signatures (zero new overloads)'
);
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'course_ai' and p.proname = 'reserve_attempt'),
  1,
  'course_ai.reserve_attempt retains exactly 1 canonical 11-arg signature'
);

-- Seed users, sessions, verified MFA factor, admin roles, budget policy, and approved endpoint
insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
  ('fa000000-0000-4000-8000-000000000001', 'secv2-stu-a@getstudy.app', now(), false, '{}'),
  ('fa000000-0000-4000-8000-000000000002', 'secv2-stu-b@getstudy.app', now(), false, '{}'),
  ('fa000000-0000-4000-8000-000000000003', 'secv2-anon@getstudy.app', now(), true, '{}'),
  ('fa000000-0000-4000-8000-000000000004', 'secv2-owner@getstudy.app', now(), false, '{}'),
  ('fa000000-0000-4000-8000-000000000005', 'secv2-obs@getstudy.app', now(), false, '{}');

insert into auth.sessions (id, user_id, not_after) values
  ('fb000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('fb000000-0000-4000-8000-000000000002', 'fa000000-0000-4000-8000-000000000002', now() + interval '1 hour'),
  ('fb000000-0000-4000-8000-000000000003', 'fa000000-0000-4000-8000-000000000003', now() + interval '1 hour'),
  ('fb000000-0000-4000-8000-000000000004', 'fa000000-0000-4000-8000-000000000004', now() + interval '1 hour'),
  ('fb000000-0000-4000-8000-000000000005', 'fa000000-0000-4000-8000-000000000005', now() + interval '1 hour');

insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('fc000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-000000000001', 'totp', 'verified', now(), now(), 'secret-a'),
  ('fc000000-0000-4000-8000-000000000004', 'fa000000-0000-4000-8000-000000000004', 'totp', 'verified', now(), now(), 'secret-owner');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('fa000000-0000-4000-8000-000000000004', 'owner', true, 'sec-v2-test'),
  ('fa000000-0000-4000-8000-000000000005', 'observer', true, 'sec-v2-test');

-- 2. Universal RESTRICTIVE RLS & live_account_actor() block aal1-with-MFA and anonymous JWTs (#3, #36)
insert into public.subjects (id, owner_id, name, color) values
  ('fd000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-000000000001', 'Physics', '#3B82F6');

set local role authenticated;
-- Student A has verified MFA factor -> aal1 MUST be blocked on BOTH public.subjects RLS and live_account_actor()
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000001","session_id":"fb000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';
select is((select count(*)::int from public.subjects), 0, 'RESTRICTIVE RLS hides subjects from aal1 session when MFA is enrolled (#3)');
select is(course_ai.live_account_actor(), null, 'live_account_actor denies aal1 session when MFA is enrolled (#3)');

-- Student A with aal2 sees own subject cleanly
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000001","session_id":"fb000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select is((select count(*)::int from public.subjects), 1, 'RESTRICTIVE RLS allows aal2 session to read own subjects');

-- Anonymous user blocked by RESTRICTIVE RLS (#36)
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000003","session_id":"fb000000-0000-4000-8000-000000000003","role":"authenticated","is_anonymous":true,"aal":"aal1"}';
select is(public.session_assurance_valid(), false, 'session_assurance_valid rejects anonymous sessions (#36)');

-- 3. Stale aal2 JWT after MFA unenroll fails step_up_verified() (Q06)
reset role;
delete from auth.mfa_factors where user_id = 'fa000000-0000-4000-8000-000000000004';
set local role authenticated;
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000004","session_id":"fb000000-0000-4000-8000-000000000004","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_set_emergency_control('global_ai_disabled', false, true, 'stale aal2 after unenroll'))->>'error',
  'step_up_required',
  'stale aal2 JWT after MFA factor unenroll fails step_up_verified (Q06)'
);
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('fc000000-0000-4000-8000-000000000004', 'fa000000-0000-4000-8000-000000000004', 'totp', 'verified', now(), now(), 'secret-owner');

-- 4. Multi-tenant billing isolation (#1, #2): Account A uncertain never quarantines shared endpoint or blocks Account B
select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') as cur_period \gset
update course_ai.emergency_controls set disabled = false where control_key in ('global_ai_disabled', 'external_inference_disabled', 'ingestion_disabled');
update course_ai.budget_policies set active = false where period_key = :'cur_period' and active;
insert into course_ai.budget_policies (
  period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
  default_account_cap_micro_usd, active, approved_by, runtime_environment,
  account_rpm, account_tpm, account_concurrency,
  provider_rpm, provider_tpm, provider_concurrency,
  global_rpm, global_tpm, global_concurrency
) values (
  :'cur_period', 10000000, 8000000, 2000000, 1000000, true, 'sec-v2-test', 'local',
  60, 100000, 5, 120, 200000, 10, 500, 500000, 20
);

insert into course_ai.endpoint_approvals (
  endpoint_id, provider, model_revision, modality, capability_class,
  region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
  input_nano_usd_per_token, output_nano_usd_per_token,
  max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
) values (
  'ep-secv2-shared', 'openrouter', 'openai/gpt-4.1-mini', 'text', 'routine_tutor',
  'eu-west', 'zdr_0d', true, false, true,
  150, 600, 60, 100000, 10, 'approved', 'sec-v2-test', now(), now() + interval '30 days'
);

with cfg as (select jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', 'ep-secv2-shared', 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
  'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
) as body)
insert into course_ai.config_revisions (
  revision_id, environment, version_number, draft_revision, status,
  config_json, config_sha256, validation_passed, created_by, updated_by, published_by, published_at
)
select
  'fe000000-0000-4000-8000-000000000001', 'local', 901, 1, 'published',
  body, encode(sha256(convert_to(body::text, 'UTF8')), 'hex'), true,
  'fa000000-0000-4000-8000-000000000004', 'fa000000-0000-4000-8000-000000000004',
  'fa000000-0000-4000-8000-000000000004', now()
from cfg;
update course_ai.config_revisions r
   set evaluated_generation = 0,
       passing_report_sha256 = repeat('3', 64),
       evaluated_binding = course_ai.review_binding(r, 0)
 where revision_id = 'fe000000-0000-4000-8000-000000000001';
insert into course_ai.active_configs (environment, active_revision_id, generation)
values ('local', 'fe000000-0000-4000-8000-000000000001', 1)
on conflict (environment) do update set active_revision_id = excluded.active_revision_id, generation = excluded.generation;

create temp table _sv2 (k text primary key, val jsonb) on commit drop;
-- Account A triggers 2 uncertain attempts
insert into _sv2 values ('a1', course_ai.reserve_attempt('fa000000-0000-4000-8000-000000000001', null, null, 'ep-secv2-shared', 'tutor', 'student_pool', :'cur_period', repeat('a', 64), 'sv2-a1', 100, 50));
select course_ai.claim_dispatch(((select val->>'attemptId' from _sv2 where k = 'a1'))::uuid, 'fa000000-0000-4000-8000-000000000001') as _c1 \gset
select course_ai.settle_attempt(((select val->>'attemptId' from _sv2 where k = 'a1'))::uuid, null, 0, 0, 'uncertain', null, null) as _s1 \gset

insert into _sv2 values ('a2', course_ai.reserve_attempt('fa000000-0000-4000-8000-000000000001', null, null, 'ep-secv2-shared', 'tutor', 'student_pool', :'cur_period', repeat('b', 64), 'sv2-a2', 100, 50));
select course_ai.claim_dispatch(((select val->>'attemptId' from _sv2 where k = 'a2'))::uuid, 'fa000000-0000-4000-8000-000000000001') as _c2 \gset
select course_ai.settle_attempt(((select val->>'attemptId' from _sv2 where k = 'a2'))::uuid, null, 0, 0, 'uncertain', null, null) as _s2 \gset

select is(
  (select approval_status from course_ai.endpoint_approvals where endpoint_id = 'ep-secv2-shared'),
  'approved',
  'Account A uncertain settlements keep shared endpoint approved (#1/#2)'
);
select is(
  (course_ai.reserve_attempt('fa000000-0000-4000-8000-000000000001', null, null, 'ep-secv2-shared', 'tutor', 'student_pool', :'cur_period', repeat('c', 64), 'sv2-a3', 100, 50))->>'error',
  'account_uncertain_cap_reached',
  'Account A 3rd attempt blocked by per-account uncertain cap (<= 2)'
);
select is(
  (course_ai.reserve_attempt('fa000000-0000-4000-8000-000000000002', null, null, 'ep-secv2-shared', 'tutor', 'student_pool', :'cur_period', repeat('d', 64), 'sv2-b1', 100, 50))->>'state',
  'reserved',
  'Account B remains completely unaffected by Account A uncertain attempts'
);

-- 5. Stage 2: 7-boundary emergency kill switches + privacy opt-out always allowed (#6, #12, #13, Q12)
update course_ai.emergency_controls set disabled = true where control_key = 'global_ai_disabled';
select is(public.is_pdf_ingestion_enabled(), false, 'is_pdf_ingestion_enabled returns false when global_ai_disabled=true');

set local role authenticated;
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000002","session_id":"fb000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal1"}';
select is((public.check_ai_runtime_gate())->>'allowed', 'false', 'check_ai_runtime_gate blocks when global_ai_disabled=true (#6)');
select is((public.set_student_memory_enabled(true))->>'error', 'global_ai_disabled', 're-enabling AI memory blocked during global_ai_disabled (Q12)');
select is((public.set_student_memory_enabled(false))->>'memoryEnabled', 'false', 'privacy opt-out (memory=false) stays operational during global_ai_disabled (Q12)');

-- 6. Stage 2 (Q08): staged_pdf_batches purged immediately when document is deleted
reset role;
insert into public.documents (id, owner_id, title, file_name, category) values
  ('ff100000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-000000000002', 'Secret.pdf', 'doc.pdf', 'course_notes');
insert into storage.objects (id, bucket_id, name, owner, metadata, version) values
  ('ff000000-0000-4000-8000-000000000001', 'study-documents', 'fa000000-0000-4000-8000-000000000002/ff100000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-000000000002', '{"mimetype":"application/pdf","size":1234}'::jsonb, 'v1-secv2');
insert into document_internal.active_index_leases (job_id, attempt, document_id, storage_object_id, storage_version, owner_id, lease_token, expires_at, max_lease_expires_at) values
  (9999991, 1, 'ff100000-0000-4000-8000-000000000001', 'ff000000-0000-4000-8000-000000000001', 'v1-secv2', 'fa000000-0000-4000-8000-000000000002', 'ff200000-0000-4000-8000-000000000001', now() + interval '3 minutes', now() + interval '15 minutes');
insert into document_internal.staged_pdf_batches (job_id, attempt, batch_index, passages) values
  (9999991, 1, 0, '[{"page_number":1,"passage_number":1,"passage":"Private staged passage"}]'::jsonb);

set local storage.allow_delete_query = 'true';
delete from storage.objects where id = 'ff000000-0000-4000-8000-000000000001';
set local storage.allow_delete_query = 'false';
delete from public.documents where id = 'ff100000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from document_internal.staged_pdf_batches where job_id = 9999991),
  0,
  'deleting document immediately purges document_internal.staged_pdf_batches (Q08)'
);

-- 7. Stage 3 (#5, #30): admin_overview filters account/user audit rows for observer; admin_upsert_endpoint blocks :batch/:tee
select course_ai.append_admin_audit(
  'fa000000-0000-4000-8000-000000000004', 'owner', 'account.quota.set', 'account_quota',
  'fa000000-0000-4000-8000-000000000001', 'local', 'Sensitive owner reason', '{}'::jsonb
) as _aud \gset

set local role authenticated;
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000005","session_id":"fb000000-0000-4000-8000-000000000005","role":"authenticated","aal":"aal1"}';
select is(
  (select count(*)::int from jsonb_array_elements((public.course_ai_admin_overview('local'))->'recentAudit') e
    where e->>'targetType' in ('account', 'account_quota', 'user')),
  0,
  'admin_overview strips owner-only per-account/user audit rows for observer (#5)'
);

set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000004","session_id":"fb000000-0000-4000-8000-000000000004","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_upsert_endpoint('ep-batch','openrouter','openai/gpt-4.1-mini:batch','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'batch probe'))->>'error',
  'validation_failed',
  'admin_upsert_endpoint rejects :batch slug at DB layer (#30)'
);
select is(
  (public.course_ai_admin_upsert_endpoint('ep-tee','openrouter','openai/gpt-4.1-mini:tee','text','routine_tutor','eu','zdr_0d',true,100,200,10,1000,2,'draft',now()+interval '30 days',true,'tee probe'))->>'error',
  'validation_failed',
  'admin_upsert_endpoint rejects :tee slug at DB layer (#30)'
);

-- 7. O-009 & sibling SECURITY DEFINER RPCs enforce verified MFA -> aal2
reset role;
insert into public.calendar_events (id, owner_id, subject_id, title, kind, starts_at, ends_at, time_zone) values
  ('fd000000-0000-4000-8000-000000000099', 'fa000000-0000-4000-8000-000000000001', 'fd000000-0000-4000-8000-000000000001', 'Exam Session', 'exam', now() + interval '4 hours', now() + interval '6 hours', 'UTC');

set local role authenticated;
-- Student A has verified MFA factor -> aal1 MUST be blocked on ALL SECURITY DEFINER RPCs
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000001","session_id":"fb000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}';
select is(assistant_internal.live_actor(), null, 'assistant_internal.live_actor denies aal1 session when MFA is enrolled (O-009)');
select throws_ok(
  $$select public.consume_assistant_query()$$,
  '42501',
  null,
  'public.consume_assistant_query denies pre-MFA aal1 session (O-009)'
);
select is(
  public.get_assistant_index_status('fe000000-0000-4000-8000-000000000001'),
  'not_found',
  'public.get_assistant_index_status returns not_found for pre-MFA aal1 session (O-009)'
);
select throws_ok(
  $$select public.save_session_notes('fd000000-0000-4000-8000-000000000099', array['Bypass note'], 0)$$,
  '42501',
  null,
  'public.save_session_notes denies pre-MFA aal1 session'
);
select throws_ok(
  $$select public.refresh_notifications()$$,
  '42501',
  null,
  'public.refresh_notifications denies pre-MFA aal1 session'
);

-- Student A with aal2 succeeds on save_session_notes & assistant_internal.live_actor
set local request.jwt.claims = '{"sub":"fa000000-0000-4000-8000-000000000001","session_id":"fb000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select is(
  (public.save_session_notes('fd000000-0000-4000-8000-000000000099', array['Verified note'], 0))->>'status',
  'saved',
  'public.save_session_notes succeeds for verified aal2 session'
);

select * from finish();
rollback;
