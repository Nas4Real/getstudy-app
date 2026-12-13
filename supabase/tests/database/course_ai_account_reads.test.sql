begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(21);

-- Seed two isolated accounts, live sessions, subjects, tasks, and calendar_events inside rolled-back tx
insert into auth.users (id, created_at, is_anonymous) values
  ('1a111111-1111-4111-8111-111111111111', now(), false),
  ('2b222222-2222-4222-8222-222222222222', now(), false),
  ('3c333333-3333-4333-8333-333333333333', now(), true);

insert into auth.sessions (id, user_id, not_after) values
  ('aaaaaaaa-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', now() + interval '1 hour'),
  ('aaaaaaaa-1111-4111-8111-111111111112', '1a111111-1111-4111-8111-111111111111', now() - interval '1 minute'),
  ('cccccccc-3333-4333-8333-333333333333', '3c333333-3333-4333-8333-333333333333', now() + interval '1 hour');

insert into public.subjects (id, owner_id, name, color) values
  ('3a111111-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', 'Physique', '#3B82F6'),
  ('4b222222-2222-4222-8222-222222222222', '2b222222-2222-4222-8222-222222222222', 'SecretOther', '#EF4444');

insert into public.tasks (id, owner_id, subject_id, title, due_date, priority, completed) values
  ('5a111111-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', '3a111111-1111-4111-8111-111111111111', 'TD Loi d Ohm', '2026-12-15', 'high', false),
  ('5a111111-1111-4111-8111-111111111112', '1a111111-1111-4111-8111-111111111111', '3a111111-1111-4111-8111-111111111111', 'Fiche terminee', '2026-12-14', 'low', true),
  ('5b222222-2222-4222-8222-222222222221', '2b222222-2222-4222-8222-222222222222', '4b222222-2222-4222-8222-222222222222', 'Other User Task', '2026-12-15', 'high', false);

insert into public.calendar_events (id, owner_id, subject_id, kind, title, starts_at, ends_at, time_zone, room) values
  ('6a111111-1111-4111-8111-111111111111', '1a111111-1111-4111-8111-111111111111', '3a111111-1111-4111-8111-111111111111', 'university', 'CM Physique', '2026-12-14T09:00:00Z', '2026-12-14T11:00:00Z', 'Europe/Paris', 'Amphi B'),
  ('6b222222-2222-4222-8222-222222222221', '2b222222-2222-4222-8222-222222222222', '4b222222-2222-4222-8222-222222222222', 'exam', 'Other User Exam', '2026-12-14T09:00:00Z', '2026-12-14T11:00:00Z', 'Europe/Paris', 'Salle Z');

-- 1. Privilege and read-only stability invariants
select ok(
  not has_function_privilege('anon', 'course_ai.read_my_tasks(boolean,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'course_ai.read_my_tasks(boolean,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'course_ai.read_my_schedule(timestamptz,timestamptz,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'course_ai.read_my_schedule(timestamptz,timestamptz,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'course_ai.live_account_actor()', 'EXECUTE')
  and has_function_privilege('authenticated', 'course_ai.live_account_actor()', 'EXECUTE'),
  'account read RPCs deny anon and grant execute to authenticated'
);
select ok(
  (select bool_and(provolatile = 's' and not prosecdef)
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'course_ai'
      and p.proname in ('read_my_tasks', 'read_my_schedule')),
  'account read RPCs are STABLE and SECURITY INVOKER'
);

-- 2. Unauthenticated, malformed JWT, expired session, signed-out, and anonymous-DB users fail closed (L3S2-2)
set local role authenticated;
set local request.jwt.claims = '{}';
select is(course_ai.read_my_tasks(false, 25), null, 'missing sub returns null for tasks');
select is(course_ai.read_my_schedule('2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z', 25), null, 'missing sub returns null for schedule');

set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"not-a-uuid","is_anonymous":"not_a_bool"}';
select is(course_ai.read_my_tasks(false, 25), null, 'malformed session_id and is_anonymous fail closed without 22P02 crash');

set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","is_anonymous":"not_a_bool"}';
select is(course_ai.read_my_tasks(false, 25), null, 'malformed non-boolean is_anonymous fails closed without crash');

set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111112","role":"authenticated"}';
select is(course_ai.read_my_tasks(false, 25), null, 'expired auth.sessions row is denied');

set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"99999999-9999-4999-8999-999999999999","role":"authenticated"}';
select is(course_ai.read_my_tasks(false, 25), null, 'signed-out missing auth.sessions row is denied');

set local request.jwt.claims = '{"sub":"3c333333-3333-4333-8333-333333333333","session_id":"cccccccc-3333-4333-8333-333333333333","role":"authenticated"}';
select is(course_ai.read_my_tasks(false, 25), null, 'anonymous auth.users row denied even when JWT omits is_anonymous');
select is(course_ai.read_my_schedule('2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z', 25), null, 'anonymous auth.users row denied schedule read');

-- 3. Authenticated User A with live session reads ONLY User A tasks and schedule (strict cross-account isolation)
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","role":"authenticated"}';
select is((course_ai.read_my_tasks(false, 25))->>'readOnly', 'true', 'tasks snapshot declares readOnly true');
select is(jsonb_array_length((course_ai.read_my_tasks(false, 25))->'items'), 1, 'default tasks read excludes completed and other accounts');
select is(((course_ai.read_my_tasks(false, 25))->'items'->0)->>'title', 'TD Loi d Ohm', 'tasks read returns User A live task');
select is(((course_ai.read_my_tasks(false, 25))->'items'->0)->>'subjectName', 'Physique', 'tasks read joins User A subject name');
select ok(((course_ai.read_my_tasks(false, 25))->>'snapshotSha256') ~ '^[0-9a-f]{64}$', 'tasks snapshot includes 64-hex sha256');
select is(jsonb_array_length((course_ai.read_my_tasks(true, 25))->'items'), 2, 'include_completed returns both User A tasks only');

select is(jsonb_array_length((course_ai.read_my_schedule('2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z', 25))->'items'), 1, 'schedule read returns User A event only');
select is(((course_ai.read_my_schedule('2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z', 25))->'items'->0)->>'title', 'CM Physique', 'schedule read returns User A live event');

-- 4. Banned user is revoked immediately even with active session
reset role;
update auth.users set banned_until = now() + interval '1 day' where id = '1a111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","role":"authenticated"}';
select is(course_ai.read_my_tasks(false, 25), null, 'banned user is immediately denied live tasks read');

-- Restore unbanned status for invalid-input checks
reset role;
update auth.users set banned_until = null where id = '1a111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claims = '{"sub":"1a111111-1111-4111-8111-111111111111","session_id":"aaaaaaaa-1111-4111-8111-111111111111","role":"authenticated"}';

-- 5. Bounded window & NULL argument fail closed with invalid_request
select is((course_ai.read_my_tasks(null, 25))->>'error', 'invalid_request', 'NULL include_completed returns invalid_request');
select ok(
  (course_ai.read_my_schedule('2026-12-20T00:00:00Z', '2026-12-13T00:00:00Z', 25))->>'error' = 'invalid_request'
  and (course_ai.read_my_schedule('2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', 25))->>'error' = 'invalid_request'
  and (course_ai.read_my_schedule('2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z', 51))->>'error' = 'invalid_request'
  and (course_ai.read_my_schedule(null, '2026-12-20T00:00:00Z', 25))->>'error' = 'invalid_request',
  'invalid schedule windows and limits fail closed with invalid_request'
);

reset role;
select * from finish();
rollback;
