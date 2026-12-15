begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(40);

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

select * from finish();
rollback;
