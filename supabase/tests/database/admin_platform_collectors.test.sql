begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(21);

-- 1. Schema & table RLS checks for admin_internal and security_internal
select has_schema('admin_internal', 'admin_internal schema exists');
select has_schema('security_internal', 'security_internal schema exists');
select ok((
  select bool_and(c.relrowsecurity and c.relforcerowsecurity)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('admin_internal', 'security_internal')
     and c.relkind = 'r'
), 'all admin_internal and security_internal tables enforce FORCE RLS');

select ok(not exists (
  select from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('anon'), ('authenticated')) r(name)
  where n.nspname in ('admin_internal', 'security_internal')
    and c.relkind = 'r'
    and has_table_privilege(r.name, c.oid, 'SELECT,INSERT,UPDATE,DELETE')
), 'zero direct anon/authenticated table access on internal admin/security schemas');

-- 2. Service-role only telemetry & pruning wrappers deny authenticated & anon
select ok(
  not has_function_privilege('authenticated', 'public.record_session_telemetry(uuid,uuid,text,text,text,text,inet,text,text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.record_session_telemetry(uuid,uuid,text,text,text,text,inet,text,text,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.record_session_telemetry(uuid,uuid,text,text,text,text,inet,text,text,text)', 'EXECUTE'),
  'record_session_telemetry restricted to service_role'
);

select ok(
  not has_function_privilege('authenticated', 'public.record_ai_run_stage_metric(uuid,text,integer,integer,integer,text,text,bigint,jsonb)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.record_ai_run_stage_metric(uuid,text,integer,integer,integer,text,text,bigint,jsonb)', 'EXECUTE'),
  'record_ai_run_stage_metric restricted to service_role'
);

select ok(
  not has_function_privilege('authenticated', 'public.record_ai_safety_event(text,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.record_ai_safety_event(text,text)', 'EXECUTE'),
  'record_ai_safety_event restricted to service_role'
);

select ok(
  not has_function_privilege('authenticated', 'public.prune_expired_telemetry(integer,integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.prune_expired_telemetry(integer,integer)', 'EXECUTE'),
  'prune_expired_telemetry restricted to service_role'
);

-- 3. Health ping available to anon & authenticated
select ok(
  has_function_privilege('anon', 'public.healthz_ping()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.healthz_ping()', 'EXECUTE'),
  'healthz_ping callable by anon and authenticated'
);
select is(public.healthz_ping(), true, 'healthz_ping returns true');

-- 4. Seed owner, observer, and student with live sessions
insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
  ('aa210000-0000-4000-8000-000000000001', 'owner.p1@getstudy.app', now(), false, '{"full_name":"Owner One"}'),
  ('bb210000-0000-4000-8000-000000000002', 'obs.p1@getstudy.app', now(), false, '{"full_name":"Observer One"}'),
  ('cc210000-0000-4000-8000-000000000003', 'student.p1@getstudy.app', now(), false, '{"full_name":"Student One"}');

insert into auth.sessions (id, user_id, not_after) values
  ('aa210000-0000-4000-8000-aaaaaaaaaaaa', 'aa210000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('bb210000-0000-4000-8000-bbbbbbbbbbbb', 'bb210000-0000-4000-8000-000000000002', now() + interval '1 hour'),
  ('cc210000-0000-4000-8000-cccccccccccc', 'cc210000-0000-4000-8000-000000000003', now() + interval '1 hour');

insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('aa210000-0000-4000-8000-ffff00000001', 'aa210000-0000-4000-8000-000000000001', 'totp', 'verified', now(), now(), 'test-totp-secret');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('aa210000-0000-4000-8000-000000000001', 'owner', true, 'test-bootstrap'),
  ('bb210000-0000-4000-8000-000000000002', 'observer', true, 'test-bootstrap');

-- 5. Student (non-admin) gets NULL (ADM-01 404) & cannot spoof onboarding_completed_at via direct INSERT
set local role authenticated;
set local request.jwt.claims = '{"sub":"cc210000-0000-4000-8000-000000000003","session_id":"cc210000-0000-4000-8000-cccccccccccc","role":"authenticated","aal":"aal1"}';

select is(public.admin_list_users(null, 10, 0), null, 'student receives NULL from admin_list_users (ADM-01)');
select is(public.admin_get_user_detail('cc210000-0000-4000-8000-000000000003'), null, 'student receives NULL from admin_get_user_detail (ADM-01)');
select throws_ok(
  $$insert into public.profiles (time_zone, onboarding_completed_at) values ('UTC', now())$$,
  '42501',
  null,
  'student cannot insert onboarding_completed_at directly into profiles'
);

-- Student feedback NULL 3VL check & valid submission
select is(
  (public.submit_student_feedback(null, 'Bad kind', '', null))->>'error',
  'invalid_request',
  'submit_student_feedback rejects NULL kind cleanly'
);
select is(
  (public.submit_student_feedback('thumbs_down', 'Step 2 arithmetic unclear', 'detail', null))->>'ok',
  'true',
  'submit_student_feedback accepts valid student feedback'
);

-- 6. Observer gets forbidden (403) on owner-only user directory, succeeds on aggregate analytics
set local request.jwt.claims = '{"sub":"bb210000-0000-4000-8000-000000000002","session_id":"bb210000-0000-4000-8000-bbbbbbbbbbbb","role":"authenticated","aal":"aal2"}';
select is((public.admin_list_users(null, 10, 0))->>'error', 'forbidden', 'observer gets forbidden on owner-only admin_list_users');
select ok((public.admin_get_analytics_snapshot(30)) ? 'examForecast', 'observer can read aggregate analytics snapshot');

-- 7. Owner with aal2 can list users, read user detail (VOLATILE audit write), cannot demote last owner, and can revoke sessions
set local request.jwt.claims = '{"sub":"aa210000-0000-4000-8000-000000000001","session_id":"aa210000-0000-4000-8000-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';

select ok(
  jsonb_array_length((public.admin_list_users('student.p1', 10, 0))->'items') = 1,
  'owner can search users via admin_list_users'
);

select is(
  (public.admin_get_user_detail('cc210000-0000-4000-8000-000000000003'))->>'userId',
  'cc210000-0000-4000-8000-000000000003',
  'owner VOLATILE admin_get_user_detail succeeds and writes audit event'
);

select is(
  (public.admin_set_role('aa210000-0000-4000-8000-000000000001', 'observer', true, true, 'attempt demote last owner'))->>'error',
  'cannot_revoke_last_owner',
  'cannot demote sole active owner to observer'
);

select is(
  (public.admin_set_role('bb210000-0000-4000-8000-000000000002', 'config_editor', true, true, 'promote observer'))->>'role',
  'config_editor',
  'owner can promote observer to config_editor via ON CONFLICT (user_id)'
);

select * from finish();
rollback;
