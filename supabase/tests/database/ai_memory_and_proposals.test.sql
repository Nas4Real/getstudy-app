begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(108);

-- Seed two isolated students, an anonymous user, live/expired sessions, and owned subjects
insert into auth.users (id, created_at, is_anonymous) values
  ('1a111111-1111-4111-8111-111111111111', now(), false),
  ('2b222222-2222-4222-8222-222222222222', now(), false),
  ('3c333333-3333-4333-8333-333333333333', now(), true);

insert into auth.sessions (id, user_id, not_after) values
  ('aaaaaaaa-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', now() + interval '1 hour'),
  ('aaaaaaaa-1111-4111-8111-111111111112', '1a111111-1111-4111-8111-111111111111', now() - interval '1 minute'),
  ('bbbbbbbb-2222-4222-8222-222222222222', '2b222222-2222-4222-8222-222222222222', now() + interval '1 hour'),
  ('cccccccc-3333-4333-8333-333333333333', '3c333333-3333-4333-8333-333333333333', now() + interval '1 hour');

insert into public.subjects (id, owner_id, name, color) values
  ('3a111111-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', 'Analyse', '#3B82F6'),
  ('4b222222-2222-4222-8222-222222222222', '2b222222-2222-4222-8222-222222222222', 'OtherSecret', '#EF4444');

-- 1. Forced RLS and least-privilege grants
select ok(
  (select bool_and(c.relrowsecurity and c.relforcerowsecurity)
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in ('ai_tutor_preferences', 'ai_action_proposals')),
  'ai_tutor_preferences and ai_action_proposals enforce FORCE ROW LEVEL SECURITY'
);

select ok(
  not has_function_privilege('anon', 'public.get_ai_tutor_preferences()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.save_ai_tutor_preferences(text,text,boolean,text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.clear_ai_tutor_preferences()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.create_ai_action_proposal(text,jsonb,text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.list_ai_action_proposals(integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.confirm_ai_action_proposal(uuid,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.cancel_ai_action_proposal(uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_ai_tutor_preferences()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.create_ai_action_proposal(text,jsonb,text,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.confirm_ai_action_proposal(uuid,text)', 'EXECUTE'),
  'all memory and action proposal RPCs deny anon and grant execute to authenticated'
);

select ok(
  (select bool_and(not prosecdef)
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'get_ai_tutor_preferences', 'save_ai_tutor_preferences', 'clear_ai_tutor_preferences',
        'list_ai_action_proposals'
      ))
  and (select bool_and(prosecdef)
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'create_ai_action_proposal', 'confirm_ai_action_proposal', 'cancel_ai_action_proposal'
      ))
  and not has_table_privilege('authenticated', 'public.ai_action_proposals', 'INSERT')
  and not has_table_privilege('authenticated', 'public.ai_action_proposals', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.ai_action_proposals', 'DELETE'),
  'read/memory RPCs are SECURITY INVOKER while proposal write RPCs are SECURITY DEFINER and direct table writes are revoked'
);

-- 2. Expired / anonymous sessions fail closed on BOTH RPCs and direct PostgREST table access
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111112","is_anonymous":false}';
select is(public.get_ai_tutor_preferences(), null, 'expired session fails closed on get_ai_tutor_preferences');
select is(public.create_ai_action_proposal('create_task', '{"title":"T","dueDate":"2026-12-20","priority":"high"}'::jsonb, 'Task T', 'req-expired-01'), null, 'expired session fails closed on create_ai_action_proposal');
select throws_ok(
  $$insert into public.ai_tutor_preferences (language, depth, course_first) values ('en', 'concise', true)$$,
  '42501',
  null,
  'expired session cannot directly INSERT ai_tutor_preferences via PostgREST RLS'
);

set local request.jwt.claims = '{"sub":"3c333333-3333-4333-8333-333333333333","session_id":"cccccccc-3333-4333-8333-333333333333","is_anonymous":false}';
select is(public.get_ai_tutor_preferences(), null, 'DB-anonymous user fails closed on get_ai_tutor_preferences');
select throws_ok(
  $$insert into public.ai_tutor_preferences (language, depth, course_first) values ('en', 'concise', true)$$,
  '42501',
  null,
  'DB-anonymous user cannot directly INSERT ai_tutor_preferences via PostgREST RLS'
);

-- 3. Student A preferences & memory lifecycle + validation
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

select is(
  public.get_ai_tutor_preferences()->>'language',
  'fr',
  'default tutor preferences return language fr before saving'
);
select is(
  (public.get_ai_tutor_preferences()->>'hasCustomMemory')::boolean,
  false,
  'default tutor preferences mark hasCustomMemory false'
);

select is(
  public.save_ai_tutor_preferences('de', 'standard', true, '', '')->>'error',
  'invalid_language',
  'unsupported language fails closed'
);
select is(
  public.save_ai_tutor_preferences('fr', 'extreme', true, '', '')->>'error',
  'invalid_depth',
  'unsupported depth fails closed'
);
select is(
  public.save_ai_tutor_preferences('en', 'detailed', false, 'Prepare Fourier exam', 'Prefer step-by-step proofs')->>'language',
  'en',
  'student A saves custom preferences and memory'
);
select is(
  (public.get_ai_tutor_preferences()->>'hasCustomMemory')::boolean,
  true,
  'saved preferences reflect hasCustomMemory true'
);
select is(
  public.get_ai_tutor_preferences()->>'studyGoal',
  'Prepare Fourier exam',
  'saved studyGoal is persisted verbatim'
);
select is(
  public.save_ai_tutor_preferences('ar', 'concise', true, 'Updated ODE goal', 'Keep concise steps')->>'studyGoal',
  'Updated ODE goal',
  'second save_ai_tutor_preferences exercises ON CONFLICT DO UPDATE cleanly'
);

-- 4. Student B isolation on preferences
set local request.jwt.claims = '{"sub":"2b222222-2222-4222-8222-222222222222","session_id":"bbbbbbbb-2222-4222-8222-222222222222","is_anonymous":false}';
select is(
  public.get_ai_tutor_preferences()->>'studyGoal',
  '',
  'student B cannot read student A study memory'
);

-- Student A clears memory cleanly
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  (public.clear_ai_tutor_preferences()->>'cleared')::boolean,
  true,
  'student A can clear tutor preferences'
);
select is(
  public.get_ai_tutor_preferences()->>'studyGoal',
  '',
  'cleared tutor preferences reset cleanly to empty studyGoal'
);

-- 5. Confirm-before-write proposals: validation, zero silent writes, idempotency, digest guard, commit
select is(
  public.create_ai_action_proposal(
    'create_task',
    '{"title":"Cross tenant","dueDate":"2026-12-20","priority":"high","subjectId":"4b222222-2222-4222-8222-222222222222"}'::jsonb,
    'Bad subject',
    'req-cross-subj-01'
  )->>'error',
  'subject_not_found',
  'create_task rejects another user subjectId'
);

select is(
  public.create_ai_action_proposal(
    'create_task',
    '{"title":"Bad date","dueDate":"2026-02-30","priority":"medium"}'::jsonb,
    'Bad date',
    'req-bad-date-01'
  )->>'error',
  'invalid_due_date',
  'create_task rejects rolled-over calendar date 2026-02-30'
);

select is(
  public.create_ai_action_proposal(
    'create_session',
    '{"title":"Missing subject","kind":"revision","startsAt":"2026-12-20T14:00:00Z","endsAt":"2026-12-20T15:30:00Z","timeZone":"Europe/Paris"}'::jsonb,
    'No subject',
    'req-no-subj-01'
  )->>'error',
  'subject_required_for_session',
  'create_session requires an owned subjectId'
);

-- Create pending task proposal (must NOT write to public.tasks yet!)
create temporary table _p_refs (k text primary key, id uuid, sha text) on commit drop;
with created as (
  select public.create_ai_action_proposal(
    'create_task',
    '{"title":"Réviser séries de Fourier","dueDate":"2026-12-20","priority":"high","subjectId":"3a111111-1111-4111-8111-111111111111","description":"TD2 ex 1-3"}'::jsonb,
    'Create task: Réviser séries de Fourier',
    'req-task-fourier-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'task1', (res->>'proposalId')::uuid, res->>'payloadSha256' from created;

select is(
  (select count(*)::int from public.tasks where owner_id = '1a111111-1111-4111-8111-111111111111'),
  0,
  'creating a task proposal writes ZERO rows to public.tasks before explicit confirmation'
);

-- Idempotent reuse vs conflict on client_request_id
select is(
  (public.create_ai_action_proposal(
    'create_task',
    '{"title":"Réviser séries de Fourier","dueDate":"2026-12-20","priority":"high","subjectId":"3a111111-1111-4111-8111-111111111111","description":"TD2 ex 1-3"}'::jsonb,
    'Create task: Réviser séries de Fourier',
    'req-task-fourier-01'
  )->>'reused')::boolean,
  true,
  'repeating identical client_request_id + payload reuses existing proposal idempotently'
);

select is(
  public.create_ai_action_proposal(
    'create_task',
    '{"title":"Different title","dueDate":"2026-12-20","priority":"low"}'::jsonb,
    'Conflict',
    'req-task-fourier-01'
  )->>'error',
  'idempotency_conflict',
  'reusing client_request_id with different payload fails with idempotency_conflict'
);

-- Wrong payload digest fails closed with zero writes
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'task1'),
    repeat('0', 64)
  )->>'error',
  'payload_digest_mismatch',
  'confirm_ai_action_proposal rejects mismatched payload_sha256'
);

-- Cross-tenant Student B cannot confirm Student A proposal
set local request.jwt.claims = '{"sub":"2b222222-2222-4222-8222-222222222222","session_id":"bbbbbbbb-2222-4222-8222-222222222222","is_anonymous":false}';
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'task1'),
    (select sha from _p_refs where k = 'task1')
  )->>'error',
  'proposal_not_found',
  'student B cannot confirm student A proposal'
);

-- Student A confirms task proposal once, then confirms again idempotently (exactly 1 row in public.tasks)
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'task1'),
    (select sha from _p_refs where k = 'task1')
  )->>'entityType',
  'task',
  'confirming task proposal creates a task and returns entityType task'
);
select is(
  (public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'task1'),
    (select sha from _p_refs where k = 'task1')
  )->>'alreadyConfirmed')::boolean,
  true,
  'second confirm on same proposal is idempotent with alreadyConfirmed true'
);
select is(
  (select count(*)::int from public.tasks where owner_id = '1a111111-1111-4111-8111-111111111111'),
  1,
  'double confirmation creates exactly 1 task row'
);
select is(
  public.cancel_ai_action_proposal((select id from _p_refs where k = 'task1'))->>'error',
  'proposal_already_confirmed',
  'confirmed proposal cannot be cancelled'
);

-- Session & Flashcard proposals commit cleanly on explicit confirmation
with s_prop as (
  select public.create_ai_action_proposal(
    'create_session',
    '{"title":"Révision Analyse","kind":"revision","subjectId":"3a111111-1111-4111-8111-111111111111","startsAt":"2026-12-20T14:00:00Z","endsAt":"2026-12-20T16:00:00Z","timeZone":"Europe/Paris","room":"BU 2"}'::jsonb,
    'Schedule revision session',
    'req-session-01'
  ) as res
),
s_conf as (
  select public.confirm_ai_action_proposal((res->>'proposalId')::uuid, res->>'payloadSha256') as conf from s_prop
)
select is(
  (select conf->>'entityType' from s_conf),
  'calendar_event',
  'confirming create_session creates a real calendar_event'
);

with f_prop as (
  select public.create_ai_action_proposal(
    'create_flashcard',
    '{"front":"Loi d''Ohm","back":"U = R * I","formula":"U = R \\cdot I","subjectId":"3a111111-1111-4111-8111-111111111111","tags":["Physique","Chapitre 1"],"chapterNumber":1,"note":"Unité: Volt"}'::jsonb,
    'Create flashcard: Loi d''Ohm',
    'req-flashcard-01'
  ) as res
),
f_conf as (
  select public.confirm_ai_action_proposal((res->>'proposalId')::uuid, res->>'payloadSha256') as conf from f_prop
)
select is(
  (select conf->>'entityType' from f_conf),
  'flashcard',
  'confirming create_flashcard creates a real flashcard'
);

-- Cancelled proposal cannot be confirmed later
with c_prop as (
  select public.create_ai_action_proposal(
    'create_task',
    '{"title":"Cancel me","dueDate":"2026-12-21","priority":"low"}'::jsonb,
    'Cancel me',
    'req-cancel-01'
  ) as res
),
c_did as (
  select public.cancel_ai_action_proposal((res->>'proposalId')::uuid) as cancelled, res from c_prop
)
select is(
  (select public.confirm_ai_action_proposal((res->>'proposalId')::uuid, res->>'payloadSha256')->>'error' from c_did),
  'proposal_cancelled',
  'cancelled proposal cannot be confirmed'
);

-- 6. List isolation, expiry rejection, and direct-update immutability trigger
select is(
  jsonb_array_length(public.list_ai_action_proposals(20)->'items'),
  4,
  'student A lists exactly their own 4 proposals'
);

-- Create a proposal then force its expiry as postgres superuser to verify fail-closed expiry
with exp_prop as (
  select public.create_ai_action_proposal(
    'create_task',
    '{"title":"Expired task","dueDate":"2026-12-22","priority":"medium"}'::jsonb,
    'Expired task',
    'req-expired-proposal-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'exp1', (res->>'proposalId')::uuid, res->>'payloadSha256' from exp_prop;

reset role;
alter table public.ai_action_proposals disable trigger guard_ai_action_proposal_transition;
update public.ai_action_proposals
   set created_at = now() - interval '20 minutes',
       expires_at = now() - interval '5 minutes'
 where id = (select id from _p_refs where k = 'exp1');
alter table public.ai_action_proposals enable trigger guard_ai_action_proposal_transition;

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'exp1'),
    (select sha from _p_refs where k = 'exp1')
  )->>'error',
  'proposal_expired',
  'expired proposal fails closed with proposal_expired'
);

select throws_ok(
  format(
    $$update public.ai_action_proposals set status = 'pending' where id = %L$$,
    (select id from _p_refs where k = 'task1')
  ),
  '42501',
  null,
  'authenticated user cannot directly UPDATE ai_action_proposals (permission denied)'
);

select throws_ok(
  $$insert into public.ai_action_proposals (action_kind, payload, payload_sha256, summary, client_request_id, expires_at) values ('create_task', '{}'::jsonb, repeat('a', 64), 'Forged', 'req-forged-direct-01', '2999-12-31T00:00:00Z')$$,
  '42501',
  null,
  'authenticated user cannot directly INSERT forged proposals into ai_action_proposals'
);

-- Expired session cannot directly SELECT proposals either
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111112","is_anonymous":false}';
select is(
  (select count(*)::int from public.ai_action_proposals),
  0,
  'expired session sees zero rows via direct SELECT on ai_action_proposals'
);

-- Even as table owner, guard trigger still blocks reopening terminal proposals
reset role;
select throws_ok(
  format(
    $$update public.ai_action_proposals set status = 'pending' where id = %L$$,
    (select id from _p_refs where k = 'task1')
  ),
  '22023',
  'proposal_already_terminal',
  'guard trigger blocks reopening a terminal proposal even as table owner'
);

-- 7. Sprint 1 (T1.9 / BUG-06): Direct-RPC DB kill switches block AI proposals while preserving privacy deletion & manual CRUD
-- Create a pending proposal as Student A while AI is enabled
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
with created as (
  select public.create_ai_action_proposal(
    'create_task',
    '{"title":"Pending before stop","dueDate":"2026-12-22","priority":"medium"}'::jsonb,
    'Pending before stop',
    'req-kill-target-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'kill_target', (res->>'proposalId')::uuid, res->>'payloadSha256' from created;

-- Enable global_ai_disabled as owner
reset role;
insert into course_ai.emergency_controls (control_key, disabled, reason, updated_by)
values ('global_ai_disabled', true, 'pgtap_kill_switch_test', 'pgtap')
on conflict (control_key) do update set disabled = true;

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  public.create_ai_action_proposal(
    'create_task',
    '{"title":"Blocked task","dueDate":"2026-12-22","priority":"low"}'::jsonb,
    'Blocked',
    'req-blocked-global-01'
  )->>'error',
  'global_ai_disabled',
  'direct RPC create_ai_action_proposal fails closed under global_ai_disabled'
);
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'kill_target'),
    (select sha from _p_refs where k = 'kill_target')
  )->>'error',
  'global_ai_disabled',
  'direct RPC confirm_ai_action_proposal fails closed under global_ai_disabled'
);
select is(
  (public.clear_ai_tutor_preferences()->>'cleared')::boolean,
  true,
  'student privacy deletion clear_ai_tutor_preferences still succeeds under global_ai_disabled'
);
select is(
  public.save_ai_tutor_preferences('en', 'standard', true, '', '')->>'error',
  'global_ai_disabled',
  'save_ai_tutor_preferences fails closed under global_ai_disabled'
);
select throws_ok(
  $$insert into public.ai_tutor_preferences (language, depth, course_first) values ('en', 'standard', true)$$,
  '42501',
  null,
  'direct PostgREST INSERT into ai_tutor_preferences fails closed under global_ai_disabled'
);
select lives_ok(
  $$insert into public.tasks (title, due_date, priority) values ('Manual task during AI stop', '2026-12-23', 'low')$$,
  'manual Workspace tasks CRUD still succeeds under global_ai_disabled'
);

-- Disable global_ai_disabled, pause Student A account specifically, and verify account_ai_paused blocks direct RPCs
reset role;
update course_ai.emergency_controls set disabled = false where control_key = 'global_ai_disabled';
insert into course_ai.account_quotas (user_id, period_key, cap_micro_usd, ai_paused, updated_by)
values ('1a111111-1111-4111-8111-111111111111', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'), 0, true, '1a111111-1111-4111-8111-111111111111'::uuid)
on conflict (user_id, period_key) do update set ai_paused = true;

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  public.create_ai_action_proposal(
    'create_task',
    '{"title":"Blocked paused","dueDate":"2026-12-22","priority":"low"}'::jsonb,
    'Blocked paused',
    'req-blocked-paused-01'
  )->>'error',
  'account_ai_paused',
  'direct RPC create_ai_action_proposal fails closed under account_ai_paused'
);
select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'kill_target'),
    (select sha from _p_refs where k = 'kill_target')
  )->>'error',
  'account_ai_paused',
  'direct RPC confirm_ai_action_proposal fails closed under account_ai_paused'
);
select is(
  public.save_ai_tutor_preferences('en', 'standard', true, '', '')->>'error',
  'account_ai_paused',
  'save_ai_tutor_preferences fails closed under account_ai_paused'
);
select is(
  (public.clear_ai_tutor_preferences()->>'cleared')::boolean,
  true,
  'student privacy deletion clear_ai_tutor_preferences still succeeds under account_ai_paused'
);

-- 8. Sprint 1 (T1.5 / F3): Functional execution tests for public.get_assistant_document_provenance(uuid[])
-- Enforces live_account_actor(), owner_id, course_ai.workspace_visible(), and live storage.objects version parity.
reset role;
reset request.jwt.claims;
insert into public.documents (id, owner_id, title, file_name, category) values
  ('5a111111-1111-4111-8111-111111111101', '1a111111-1111-4111-8111-111111111111', 'Visible Course', 'visible.pdf', 'course_notes'),
  ('5a111111-1111-4111-8111-111111111102', '1a111111-1111-4111-8111-111111111111', 'Hidden Temp Upload', 'temp.pdf', 'course_notes'),
  ('5b222222-2222-4222-8222-222222222201', '2b222222-2222-4222-8222-222222222222', 'Foreign Course', 'foreign.pdf', 'course_notes');

set local role service_role;
insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('6a111111-1111-4111-8111-111111111101', 'study-documents', '1a111111-1111-4111-8111-111111111111/5a111111-1111-4111-8111-111111111101', 'ver-live-1', '{"mimetype":"application/pdf"}'),
  ('6a111111-1111-4111-8111-111111111102', 'study-documents', '1a111111-1111-4111-8111-111111111111/5a111111-1111-4111-8111-111111111102', 'ver-temp-1', '{"mimetype":"application/pdf"}'),
  ('6b222222-2222-4222-8222-222222222201', 'study-documents', '2b222222-2222-4222-8222-222222222222/5b222222-2222-4222-8222-222222222201', 'ver-for-1', '{"mimetype":"application/pdf"}');
reset role;

insert into document_internal.page_evidence (document_id, owner_id, storage_object_id, storage_version, source_sha256, pages) values
  ('5a111111-1111-4111-8111-111111111101', '1a111111-1111-4111-8111-111111111111', '6a111111-1111-4111-8111-111111111101', 'ver-live-1', repeat('a', 64), '[]'::jsonb),
  ('5a111111-1111-4111-8111-111111111102', '1a111111-1111-4111-8111-111111111111', '6a111111-1111-4111-8111-111111111102', 'ver-temp-1', repeat('b', 64), '[]'::jsonb),
  ('5b222222-2222-4222-8222-222222222201', '2b222222-2222-4222-8222-222222222222', '6b222222-2222-4222-8222-222222222201', 'ver-for-1', repeat('c', 64), '[]'::jsonb);

insert into course_ai.uploads (owner_id, request_id, document_id, mode, state, session_id, expires_at) values
  ('1a111111-1111-4111-8111-111111111111', '7a111111-1111-4111-8111-111111111102', '5a111111-1111-4111-8111-111111111102', 'temporary', 'ready', 'aaaaaaaa-1111-4111-8111-111111111111', clock_timestamp() + interval '1 hour');

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

select is(
  (select storage_version || ':' || source_sha256 from public.get_assistant_document_provenance(array['5a111111-1111-4111-8111-111111111101'::uuid])),
  'ver-live-1:' || repeat('a', 64),
  'get_assistant_document_provenance returns live storage_version and source_sha256 for owned visible doc'
);
select is_empty(
  $$select * from public.get_assistant_document_provenance(array['5b222222-2222-4222-8222-222222222201'::uuid])$$,
  'get_assistant_document_provenance hides foreign documents'
);
select is_empty(
  $$select * from public.get_assistant_document_provenance(array['5a111111-1111-4111-8111-111111111102'::uuid])$$,
  'get_assistant_document_provenance hides temporary non-workspace_visible uploads'
);

-- Mutate live storage version to simulate file replacement before re-index
reset role;
update storage.objects set version = 'ver-live-2' where id = '6a111111-1111-4111-8111-111111111101';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is_empty(
  $$select * from public.get_assistant_document_provenance(array['5a111111-1111-4111-8111-111111111101'::uuid])$$,
  'get_assistant_document_provenance hides stale provenance after storage object replacement'
);

-- Restore version and verify expired session still sees zero rows
reset role;
update storage.objects set version = 'ver-live-1' where id = '6a111111-1111-4111-8111-111111111101';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111112","is_anonymous":false}';
select is_empty(
  $$select * from public.get_assistant_document_provenance(array['5a111111-1111-4111-8111-111111111101'::uuid])$$,
  'get_assistant_document_provenance returns zero rows for expired session'
);

-- Verify internal helper & impl functions are denied to authenticated/anon and provenance projection denies anon
reset role;
select ok(
  not has_function_privilege('authenticated', 'course_ai.is_ai_action_blocked(uuid)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai.guard_ai_tutor_preferences_kill_switch()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai._create_ai_action_proposal_impl(text,jsonb,text,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai._confirm_ai_action_proposal_impl(uuid,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.get_assistant_document_provenance(uuid[])', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_assistant_document_provenance(uuid[])', 'EXECUTE'),
  'private kill-switch helpers remain unexposed and provenance projection grants execute only to authenticated'
);

-- 9. Sprint 4 (T4.8 / F01, F49, F52): End-to-end confirmable refine_task, decompose_task, create_exam & operation_disabled lock
-- Re-enable student A account quota (paused in section 7) to test live T4.8 workflows cleanly
update course_ai.account_quotas
   set ai_paused = false
 where user_id = '1a111111-1111-4111-8111-111111111111';

set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

-- 9a. Unsupported operation (workspace.revision_plan) is hard-disabled in DB RPC
select is(
  public.create_ai_action_proposal(
    'workspace.revision_plan',
    '{}'::jsonb,
    'Disabled revision plan',
    'req-t48-disabled-01'
  )->>'error',
  'operation_disabled',
  'T4.8: unsupported workspace.revision_plan fails closed with operation_disabled in DB RPC'
);

-- 9b. Seed an existing task owned by Student A, then preview & confirm refine_task
reset role;
insert into public.tasks (id, owner_id, subject_id, title, due_date, priority, description) values
  ('7a111111-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', '3a111111-1111-4111-8111-111111111111', 'Original Draft Task', date '2026-12-20', 'low', 'Old notes');
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

with p_ref as (
  select public.create_ai_action_proposal(
    'refine_task',
    jsonb_build_object(
      'targetTaskId', '7a111111-1111-4111-8111-111111111111',
      'title', 'Refined Fourier TD4',
      'dueDate', '2026-12-22',
      'priority', 'high',
      'subjectId', '3a111111-1111-4111-8111-111111111111',
      'description', 'Verify Parseval identity'
    ),
    'Refine task: Refined Fourier TD4',
    'req-t48-refine-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'refine_1', (res->>'proposalId')::uuid, res->>'payloadSha256' from p_ref;

select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'refine_1'),
    (select sha from _p_refs where k = 'refine_1')
  )->>'status',
  'confirmed',
  'T4.8: refine_task confirms cleanly with exact payload_sha256'
);

select is(
  (select title || '|' || priority || '|' || due_date::text from public.tasks where id = '7a111111-1111-4111-8111-111111111111'),
  'Refined Fourier TD4|high|2026-12-22',
  'T4.8: refine_task persists updated task fields in public.tasks'
);

-- 9c. Preview & confirm decompose_task -> creates ALL 2 concrete child tasks atomically with zero dropped subtasks
with p_dec as (
  select public.create_ai_action_proposal(
    'decompose_task',
    jsonb_build_object(
      'parentTaskId', '7a111111-1111-4111-8111-111111111111',
      'subtasks', jsonb_build_array(
        jsonb_build_object('title', 'Subtask A: Read Theorem 2', 'dueDate', '2026-12-20', 'priority', 'high', 'subjectId', '3a111111-1111-4111-8111-111111111111'),
        jsonb_build_object('title', 'Subtask B: Solve Ex 4', 'dueDate', '2026-12-21', 'priority', 'medium', 'subjectId', '3a111111-1111-4111-8111-111111111111')
      )
    ),
    'Decompose task: 2 concrete subtasks',
    'req-t48-decomp-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'decomp_1', (res->>'proposalId')::uuid, res->>'payloadSha256' from p_dec;

select is(
  jsonb_array_length(
    public.confirm_ai_action_proposal(
      (select id from _p_refs where k = 'decomp_1'),
      (select sha from _p_refs where k = 'decomp_1')
    )->'createdTaskIds'
  ),
  2,
  'T4.8: decompose_task confirms and returns all 2 createdTaskIds'
);

select is(
  (select count(*)::int from public.tasks where owner_id = '1a111111-1111-4111-8111-111111111111' and title in ('Subtask A: Read Theorem 2', 'Subtask B: Solve Ex 4')),
  2,
  'T4.8: decompose_task persists both concrete child tasks without dropping any subtask'
);

-- 9d. Preview & confirm create_exam -> persists kind='exam' in public.calendar_events
with p_ex as (
  select public.create_ai_action_proposal(
    'create_exam',
    jsonb_build_object(
      'title', 'Final Signal Exam',
      'subjectId', '3a111111-1111-4111-8111-111111111111',
      'startsAt', '2026-12-23T08:00:00Z',
      'endsAt', '2026-12-23T10:00:00Z',
      'timeZone', 'UTC',
      'room', 'Amphi B'
    ),
    'Schedule exam: Final Signal Exam',
    'req-t48-exam-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'exam_1', (res->>'proposalId')::uuid, res->>'payloadSha256' from p_ex;

select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'exam_1'),
    (select sha from _p_refs where k = 'exam_1')
  )->>'entityType',
  'calendar_event',
  'T4.8: create_exam confirms cleanly as calendar_event'
);

select is(
  (select kind || '|' || room from public.calendar_events where owner_id = '1a111111-1111-4111-8111-111111111111' and title = 'Final Signal Exam'),
  'exam|Amphi B',
  'T4.8: create_exam persists kind=exam and room in public.calendar_events'
);

-- 9e. Foreign task cannot be refined (cross-tenant isolation)
select is(
  public.create_ai_action_proposal(
    'refine_task',
    jsonb_build_object(
      'targetTaskId', '99999999-9999-4999-8999-999999999999',
      'title', 'Hijack Attempt',
      'dueDate', '2026-12-22',
      'priority', 'high'
    ),
    'Invalid foreign refine',
    'req-t48-foreign-01'
  )->>'error',
  'task_not_found',
  'T4.8: refine_task rejects non-owned/non-existent targetTaskId with task_not_found'
);

-- 9f. S4-F1 regression: decompose_task confirmation MUST be atomic (no partial subtask commits when a later subtask subject is deleted after preview)
reset role;
insert into public.subjects (id, owner_id, name, color)
values ('5c333333-3333-4333-8333-333333333333', '1a111111-1111-4111-8111-111111111111', 'TempSubject', '#10B981');
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

with p_dec_atom as (
  select public.create_ai_action_proposal(
    'decompose_task',
    jsonb_build_object(
      'parentTaskId', '7a111111-1111-4111-8111-111111111111',
      'subtasks', jsonb_build_array(
        jsonb_build_object('title', 'Atomic Subtask 1 Valid', 'dueDate', '2026-12-20', 'priority', 'high', 'subjectId', '3a111111-1111-4111-8111-111111111111'),
        jsonb_build_object('title', 'Atomic Subtask 2 DeletedSubj', 'dueDate', '2026-12-21', 'priority', 'medium', 'subjectId', '5c333333-3333-4333-8333-333333333333')
      )
    ),
    'Decompose atomicity test',
    'req-t48-decomp-atomic-01'
  ) as res
)
insert into _p_refs (k, id, sha)
select 'decomp_atomic', (res->>'proposalId')::uuid, res->>'payloadSha256' from p_dec_atom;

-- Delete second subtask's subject between proposal creation and confirmation
reset role;
delete from public.subjects where id = '5c333333-3333-4333-8333-333333333333';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

select is(
  public.confirm_ai_action_proposal(
    (select id from _p_refs where k = 'decomp_atomic'),
    (select sha from _p_refs where k = 'decomp_atomic')
  )->>'error',
  'subject_not_found',
  'S4-F1: decompose_task confirmation returns subject_not_found when a later subtask subject was deleted'
);

select is(
  (select count(*)::int from public.tasks where owner_id = '1a111111-1111-4111-8111-111111111111' and title in ('Atomic Subtask 1 Valid', 'Atomic Subtask 2 DeletedSubj')),
  0,
  'S4-F1: decompose_task confirmation leaves 0 orphan subtasks when pre-validation fails on a later subtask'
);

-- 10. Sprint 5 (T5.5 / T5.6): clear_ai_tutor_preferences bumps privacy_epoch synchronously,
--     anon/expired sessions fail closed on privacy RPCs, and privacy disable works under kill switches
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

select is(
  (public.save_ai_tutor_preferences('en', 'concise', true, 'Sprint 5 goal', 'notes')->>'language'),
  'en',
  'T5.5: save preferences before testing epoch bump on clear'
);

select is(
  (public.clear_ai_tutor_preferences()->>'cleared')::boolean
  and ((public.get_ai_privacy_state()->>'privacyEpoch')::bigint >= 1),
  true,
  'T5.5: clear_ai_tutor_preferences synchronously bumps owner_privacy_epoch'
);

-- Expired session fails closed on privacy RPCs
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111112","is_anonymous":false}';
select is(public.get_ai_privacy_state(), null, 'T5.6: expired session returns null on get_ai_privacy_state');
select is(
  public.write_scoped_ai_preference('exp-ev', 'depth', 'concise', 1, 1, 's1', true)->>'status',
  'denied',
  'T5.6: expired session denied on write_scoped_ai_preference'
);

-- Pause Student A account AI and verify write_scoped_ai_preference is blocked (S5-R1-F2)
-- while revoke_ai_preference_key & disable_ai_memory_privacy STILL succeed (privacy rights never blocked!)
reset role;
update course_ai.account_quotas
   set ai_paused = true
 where user_id = '1a111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';
select is(
  public.write_scoped_ai_preference('paused-ev', 'depth', 'concise', 1, 1, 's-paused', true)->>'error',
  'account_ai_paused',
  'S5-R1-F2: write_scoped_ai_preference is blocked under account_ai_paused kill switch'
);
select is(
  public.revoke_ai_preference_key('depth', 's-paused')->>'status',
  'revoked',
  'S5-R1-F2: revoke_ai_preference_key still succeeds under account_ai_paused kill switch'
);
select is(
  public.disable_ai_memory_privacy()->>'status',
  'disabled',
  'T5.5/T5.6: student disable_ai_memory_privacy succeeds even under account_ai_paused kill switch'
);

-- Phase 2 Seam 7: Memory v2 profile, scoped learning memory RPCs, privacy_enabled trigger, and dual-table Clear All
reset role;
update course_ai.account_quotas
   set ai_paused = false
 where user_id = '1a111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

select is(
  public.save_ai_tutor_preferences('en', 'standard', true, '', '')->>'error',
  'memory_disabled',
  'Seam 7: save_ai_tutor_preferences fails closed while memory_enabled is false'
);
select throws_ok(
  $$insert into public.ai_tutor_preferences (language, depth, course_first) values ('en', 'concise', true)$$,
  '42501',
  null,
  'Seam 7: direct table insert into ai_tutor_preferences fails closed while memory_enabled is false'
);
select is(
  (public.set_student_memory_enabled(true)->>'memoryEnabled')::boolean,
  true,
  'Seam 7: student can explicitly re-enable AI memory'
);
select is(
  public.save_ai_tutor_profile_v2('prepa', 'guided_hints', array['show_all_steps','verify_units_and_domain'], true)->>'teachingMode',
  'guided_hints',
  'Seam 7: save_ai_tutor_profile_v2 persists structured Teaching Profile'
);
select is(
  public.save_student_scoped_memory('analyse:eigenvalues', 'Struggles with diagonalization proofs', '3a111111-1111-4111-8111-111111111111', 'Analyse')->>'status',
  'saved',
  'Seam 7: save_student_scoped_memory saves owner-scoped subject learning note'
);
select is(
  public.save_student_scoped_memory('other:secret', 'Cross tenant attempt', '4b222222-2222-4222-8222-222222222222', 'OtherSecret')->>'error',
  'subject_not_found',
  'Seam 7: save_student_scoped_memory rejects foreign subjectId'
);
select is(
  (public.clear_ai_tutor_preferences()->>'cleared')::boolean,
  true,
  'Seam 7: clear_ai_tutor_preferences succeeds after Memory v2 writes'
);
select is(
  jsonb_array_length(public.list_student_scoped_memory()->'items'),
  0,
  'Seam 7: clear_ai_tutor_preferences purges course_ai.scoped_preferences cleanly'
);

-- 11. Autonomous context provenance, spoof-protection trigger, anti-resurrection, & curriculum proposals
select throws_ok(
  $$insert into public.ai_tutor_preferences (language, depth, course_first, academic_level_source) values ('fr', 'standard', true, 'auto_detected')$$,
  '42501',
  null,
  'Pillar A: direct PostgREST INSERT spoofing academic_level_source fails closed'
);

select is(
  public.apply_detected_student_context(
    'prepa',
    '2MP1',
    'timetable',
    0.85,
    (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint,
    'doc:tt-test:v1'
  )->>'academicLevelSource',
  'auto_detected',
  'Pillar A: apply_detected_student_context persists auto_detected provenance at live epoch'
);

select throws_ok(
  $$update public.ai_tutor_preferences set detected_track = 'SPOOFED' where owner_id = '1a111111-1111-4111-8111-111111111111'$$,
  '42501',
  null,
  'Pillar A: direct PostgREST UPDATE spoofing detected_track fails closed'
);

select is(
  public.apply_detected_student_context(
    'licence',
    'L2',
    'subjects',
    0.70,
    (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint,
    'subjects:abc'
  )->>'skipped',
  'lower_confidence',
  'Pillar A: lower confidence detection never downgrades higher confidence detection'
);

select is(
  public.apply_detected_student_context(
    'master',
    'M1',
    'chat',
    0.95,
    0,
    'chat:stale-epoch'
  )->>'skipped',
  'privacy_epoch_mismatch',
  'Pillar A: stale privacy_epoch fails closed on apply_detected_student_context'
);

select is(
  public.save_ai_tutor_profile_v2('ingenieur', 'exam_rigor', array['show_all_steps'], true, false)->>'academicLevelSource',
  'user_override',
  'Pillar A: save_ai_tutor_profile_v2 marks manual selection as user_override'
);

select is(
  public.apply_detected_student_context(
    'bac',
    'Bac Math',
    'chat',
    0.95,
    (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint,
    'chat:override-test'
  )->>'skipped',
  'user_override',
  'Pillar A: auto-detection never overwrites user_override'
);

select is(
  (
    select (res->>'academicLevelSource') = 'default'
       and (res->>'hasCustomMemory')::boolean = false
      from (
        select public.save_ai_tutor_profile_v2(
          'licence',
          'exam_rigor',
          array['show_all_steps','verify_units_and_domain','flag_common_mistakes','use_course_notation'],
          true,
          true
        ) as res
      ) q
  ),
  true,
  'Pillar A: save_ai_tutor_profile_v2 with p_reset_level_auto=true restores default source and hasCustomMemory=false'
);

create temp table _p_ep_before as
select (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint as ep;

select public.apply_detected_student_context('prepa', '2MP1', 'timetable', 0.85, (select ep from _p_ep_before), 'doc:tt-clear:v1');

create temp table _p_cleared as
select public.clear_ai_tutor_preferences() as c;

select is(
  (
    select (c->>'cleared')::boolean
       and (c->>'privacyEpoch')::bigint = (select ep from _p_ep_before) + 1
       and (c->>'privacyEpoch')::bigint = (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint
      from _p_cleared
  ),
  true,
  'Pillar A: clear_ai_tutor_preferences increments privacy_epoch exactly once and matches get_ai_tutor_preferences'
);

select is(
  public.is_ai_memory_source_revoked('doc:tt-clear:v1'),
  true,
  'Pillar A: is_ai_memory_source_revoked returns true for tombstoned source key'
);

select is(
  public.apply_detected_student_context(
    'prepa',
    '2MP1',
    'timetable',
    0.85,
    (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint,
    'doc:tt-clear:v1'
  )->>'skipped',
  'source_revoked',
  'Pillar A: Clear All tombstones detected_source_key_hash so cleared timetable never resurrects'
);

select is(
  (
    with step1 as (
      select public.apply_detected_student_context(
        'prepa', '2MP1', 'timetable', 0.85,
        (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint,
        'doc:tt-pause:v1'
      ) as a
    ),
    step2 as (
      select public.disable_ai_memory_privacy() as d from step1
    ),
    step3 as (
      select public.set_student_memory_enabled(true) as e from step2
    )
    select public.apply_detected_student_context(
      'prepa', '2MP1', 'timetable', 0.85,
      (e->>'privacyEpoch')::bigint,
      'doc:tt-pause:v1'
    )->>'skipped'
      from step3
  ),
  'source_revoked',
  'Pillar A: Pause Memory tombstones detected_source_key_hash so re-enabling never resurrects paused source'
);

select is(
  (
    with ep as (
      select (public.get_ai_tutor_preferences()->>'privacyEpoch')::bigint as e
    ),
    s1 as (
      select public.save_auto_detected_scoped_memory(
        'weak:integrals', 'Needs practice on integration by parts',
        '3a111111-1111-4111-8111-111111111111', 'Analyse', e, 'chat:auto-1'
      ) as r from ep
    ),
    s2 as (
      select public.delete_student_scoped_memory('weak:integrals') as d from s1
    )
    select public.save_auto_detected_scoped_memory(
      'weak:integrals', 'Needs practice on integration by parts',
      '3a111111-1111-4111-8111-111111111111', 'Analyse',
      (d->>'privacyEpoch')::bigint, 'chat:auto-2'
    )->>'skipped'
      from s2
  ),
  'key_revoked',
  'Pillar A: save_auto_detected_scoped_memory refuses revoked preference keys without deleting revocations'
);

-- Pillar B: create_subject & create_chapter canonical SHA-256 parity, auto-code, auto-numbering, and conflicts
create temp table _p_curr as
select public.create_ai_action_proposal(
  'create_subject',
  '{"name":"  Quantum Mechanics  ","coefficient":2.5,"color":"#10b981","professor":"  Dr. Dirac  "}'::jsonb,
  'Create subject Quantum Mechanics',
  'req-subj-0001'
) as res;

select is(
  (select res->>'payloadSha256' from _p_curr),
  encode(sha256(convert_to('{"coefficient":2.5,"color":"#10B981","name":"Quantum Mechanics","professor":"Dr. Dirac"}', 'UTF8')), 'hex'),
  'Pillar B: create_subject canonical JSON SHA-256 matches TS canonicalization exactly'
);

create temp table _p_subj_confirm as
select public.confirm_ai_action_proposal(
  (select (res->>'proposalId')::uuid from _p_curr),
  (select res->>'payloadSha256' from _p_curr)
) as res;

select is(
  (
    select (c.res->>'entityType') = 'subject'
       and s.name = 'Quantum Mechanics'
       and s.code = 'QUA-101'
       and s.coefficient = 2.5
      from _p_subj_confirm c
      join public.subjects s on s.id = (c.res->>'entityId')::uuid
  ),
  true,
  'Pillar B: confirming create_subject creates subject row with auto-generated code QUA-101'
);

create temp table _p_ch1 as
select public.create_ai_action_proposal(
  'create_chapter',
  jsonb_build_object(
    'subjectId', (select res->>'entityId' from _p_subj_confirm),
    'title', 'Wave Functions',
    'number', null,
    'level', 'not_started',
    'difficulty', 'medium',
    'description', 'Intro to Schrodinger equation'
  ),
  'Create chapter Wave Functions',
  'req-chap-0001'
) as res;

create temp table _p_ch1_conf as
select public.confirm_ai_action_proposal(
  (select (res->>'proposalId')::uuid from _p_ch1),
  (select res->>'payloadSha256' from _p_ch1)
) as r;

select is(
  (
    select (conf.r->>'entityType') = 'chapter'
       and ch.number = 1
       and ch.title = 'Wave Functions'
      from _p_ch1_conf conf
      join public.chapters ch on ch.id = (conf.r->>'entityId')::uuid
  ),
  true,
  'Pillar B: confirming create_chapter with number=null auto-numbers to 1'
);

create temp table _p_ch_dup as
select public.create_ai_action_proposal(
  'create_chapter',
  jsonb_build_object(
    'subjectId', (select res->>'entityId' from _p_subj_confirm),
    'title', 'Duplicate Number Chapter',
    'number', 1,
    'level', 'not_started',
    'difficulty', null,
    'description', null
  ),
  'Create chapter 1 duplicate',
  'req-chap-0002'
) as res;

select is(
  (
    with conf as (
      select public.confirm_ai_action_proposal(
        (select (res->>'proposalId')::uuid from _p_ch_dup),
        (select res->>'payloadSha256' from _p_ch_dup)
      ) as r
    )
    select (conf.r->>'error') = 'chapter_number_conflict'
       and (select status from public.ai_action_proposals where id = (select (res->>'proposalId')::uuid from _p_ch_dup)) = 'pending'
      from conf
  ),
  true,
  'Pillar B: colliding chapter number returns chapter_number_conflict and keeps proposal pending'
);

reset role;
insert into public.chapters (owner_id, subject_id, number, title, level)
values (
  '1a111111-1111-4111-8111-111111111111',
  (select (res->>'entityId')::uuid from _p_subj_confirm),
  2147483647,
  'Max Int Chapter',
  'not_started'
);
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":false}';

create temp table _p_ch_ovf as
select public.create_ai_action_proposal(
  'create_chapter',
  jsonb_build_object(
    'subjectId', (select res->>'entityId' from _p_subj_confirm),
    'title', 'Overflow Chapter',
    'number', null
  ),
  'Create overflow chapter',
  'req-chap-0003'
) as res;

select is(
  public.confirm_ai_action_proposal(
    (select (res->>'proposalId')::uuid from _p_ch_ovf),
    (select res->>'payloadSha256' from _p_ch_ovf)
  )->>'error',
  'chapter_number_conflict',
  'Pillar B: chapter auto-number overflow past 2147483647 returns chapter_number_conflict'
);

select ok(
  not has_function_privilege('authenticated', 'course_ai._create_ai_action_proposal_impl(text,jsonb,text,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'course_ai._confirm_ai_action_proposal_impl(uuid,text)', 'EXECUTE'),
  'Pillar B: internal proposal _impl functions keep REVOKE ALL from authenticated'
);

-- 12. Stage 0 Slice 0.2 (C03, C40, C47): Fail-closed revocation check, revoked direct DML,
--     VOLATILE post-lock helpers, no GUC auth bypass, and safe auth.users delete cascade
select ok(
  not has_table_privilege('authenticated', 'public.ai_tutor_preferences', 'INSERT')
  and not has_table_privilege('authenticated', 'public.ai_tutor_preferences', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.ai_tutor_preferences', 'DELETE')
  and not has_table_privilege('anon', 'public.ai_tutor_preferences', 'INSERT')
  and not has_table_privilege('anon', 'public.ai_tutor_preferences', 'UPDATE')
  and not has_table_privilege('anon', 'public.ai_tutor_preferences', 'DELETE')
  and not has_table_privilege('service_role', 'public.ai_tutor_preferences', 'INSERT')
  and not has_table_privilege('service_role', 'public.ai_tutor_preferences', 'UPDATE')
  and not has_table_privilege('service_role', 'public.ai_tutor_preferences', 'DELETE'),
  'Slice 0.2 (C40/C47): direct INSERT/UPDATE/DELETE on public.ai_tutor_preferences revoked from API roles'
);

select is(
  public.is_ai_memory_source_revoked(''),
  true,
  'Slice 0.2: is_ai_memory_source_revoked fails closed on empty key'
);

select is(
  public.is_ai_memory_source_revoked(repeat('a', 129)),
  true,
  'Slice 0.2: is_ai_memory_source_revoked fails closed on >128 char key'
);

select is(
  public.is_ai_memory_source_revoked(E'bad\nkey'),
  true,
  'Slice 0.2: is_ai_memory_source_revoked fails closed on control characters'
);

select throws_ok(
  $$do $inner$ begin
      perform set_config('course_ai.allow_provenance_write', '1', true);
      insert into public.ai_tutor_preferences (language, depth, course_first, academic_level_source)
      values ('fr', 'standard', true, 'auto_detected');
    end $inner$ $$,
  '42501',
  null,
  'Slice 0.2 (C47): caller-set GUC cannot bypass revoked direct INSERT on ai_tutor_preferences'
);

select throws_ok(
  $$do $inner$ begin
      perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
      delete from public.ai_tutor_preferences where owner_id = '1a111111-1111-4111-8111-111111111111';
    end $inner$ $$,
  '42501',
  null,
  'Slice 0.2 (C47): caller-set GUC cannot bypass revoked direct DELETE on ai_tutor_preferences'
);

reset role;
select ok(
  (select count(*) = 3 and bool_and(p.provolatile = 'v')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'course_ai'
      and (
        (p.proname = 'get_owner_memory_enabled' and p.pronargs = 0)
        or (p.proname = 'get_live_owner_privacy_epoch' and p.pronargs = 0)
        or (p.proname = 'is_ai_action_blocked' and p.pronargs = 1)
      )),
  'Slice 0.2 (C03): post-lock privacy and kill-switch helpers are VOLATILE'
);

-- Seed a disposable user with ai_tutor_preferences + detected_source_key_hash and verify auth.users cascade succeeds cleanly
insert into auth.users (id, created_at, is_anonymous)
values ('4d444444-4444-4444-8444-444444444444', now(), false);
insert into public.ai_tutor_preferences (
  owner_id, language, depth, course_first, academic_level, academic_level_source, detected_source_key_hash
)
values (
  '4d444444-4444-4444-8444-444444444444', 'fr', 'standard', true, 'prepa', 'auto_detected',
  course_ai.privacy_key_hash('doc:delete-cascade-test')
);
select set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);
select lives_ok(
  $$delete from auth.users where id = '4d444444-4444-4444-8444-444444444444'$$,
  'Slice 0.2 (C03/C40): deleting auth.users cascades cleanly without 23503 FK crash in bump_privacy_epoch_on_pref_delete'
);

select * from finish();
rollback;
