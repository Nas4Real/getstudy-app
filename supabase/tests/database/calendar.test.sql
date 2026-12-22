begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(28);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000011'),
  ('00000000-0000-4000-8000-000000000012');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000011';

insert into public.profiles (time_zone) values ('Africa/Tunis');
insert into public.subjects (name, color) values ('Physique', '#10b981');
select set_config('getstudy.calendar_subject_id', (select id::text from public.subjects), true);

select lives_ok($$
  insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone, room, professor)
  values (current_setting('getstudy.calendar_subject_id')::uuid, 'Lab', 'university',
    '2026-11-20 22:30:00+00', '2026-11-20 23:30:00+00', 'Africa/Tunis', 'A1', 'Prof. Gauss')
$$, 'A student can create a class across local midnight');

select lives_ok($$
  insert into public.calendar_events
    (subject_id, title, kind, starts_at, ends_at, time_zone, coefficient, allowed_material, format_guidelines)
  values (current_setting('getstudy.calendar_subject_id')::uuid, 'DS Physique', 'exam',
    '2026-11-21 07:00:00+00', '2026-11-21 10:00:00+00', 'Africa/Tunis', 4, 'None', array['Show work'])
$$, 'A student can save exam metadata on a calendar event');

insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
values (current_setting('getstudy.calendar_subject_id')::uuid, 'Next day', 'revision',
  '2026-11-21 23:00:00+00', '2026-11-22 00:00:00+00', 'Africa/Tunis');

select results_eq(
  $$select title from public.list_calendar_events('2026-11-21', '2026-11-21') order by starts_at, id$$,
  $$values ('Lab'::text), ('DS Physique'::text)$$,
  'A local-day query includes overlaps and excludes the next day boundary'
);

select throws_ok($$
  insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
  values (current_setting('getstudy.calendar_subject_id')::uuid, 'Invalid', 'revision', now(), now(), 'UTC')
$$, '23514', null, 'An event must end after it starts');

select throws_ok($$
  update public.calendar_events set coefficient = 2 where title = 'Lab'
$$, '23514', null, 'Only exams can carry a coefficient');

select throws_ok($$
  select * from public.list_calendar_events('2026-11-22', '2026-11-21')
$$, '22023', null, 'Calendar rejects a reversed date interval');

update public.calendar_events set attended = true where title = 'Lab';
select is((select attended from public.calendar_events where title = 'Lab'), true, 'Attendance can be updated');

insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
select current_setting('getstudy.calendar_subject_id')::uuid, 'Today class', 'university',
  midnight + interval '1 hour', midnight + interval '2 hours', 'Africa/Tunis'
from (select date_trunc('day', now(), 'Africa/Tunis') as midnight) day
union all
select current_setting('getstudy.calendar_subject_id')::uuid, 'Future exam', 'exam',
  now() + interval '1 hour', now() + interval '2 hours', 'Africa/Tunis';

select ok(
  (public.get_calendar_dashboard() -> 'todayClasses') @> '[{"title":"Today class"}]'::jsonb,
  'Calendar dashboard includes the class scheduled on the current local date'
);
select ok(
  (public.get_calendar_dashboard() -> 'upcomingExams') @> '[{"title":"Future exam"}]'::jsonb,
  'Calendar dashboard includes the upcoming exam'
);
select is(
  public.get_calendar_dashboard() ->> 'workspaceDate',
  public.get_task_dashboard() ->> 'workspaceDate',
  'Calendar and task dashboard use the same workspace date'
);

update public.profiles set time_zone = 'America/Havana';
insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
values (current_setting('getstudy.calendar_subject_id')::uuid, 'Repeated midnight', 'revision',
  '2026-11-01 04:15:00+00', '2026-11-01 04:45:00+00', 'America/Havana');

select results_eq(
  $$select title from public.list_calendar_events('2026-11-01', '2026-11-01')$$,
  $$values ('Repeated midnight'::text)$$,
  'The calendar includes events during the first occurrence of a repeated midnight'
);
select is_empty(
  $$select title from public.list_calendar_events('2026-10-31', '2026-10-31')$$,
  'Events after the first occurrence of midnight are outside the preceding date'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000012';
select is_empty($$select id from public.calendar_events$$, 'Another student cannot read events');
select is_empty(
  $$update public.calendar_events set title = 'Changed' returning id$$,
  'Another student cannot update events'
);
select throws_ok($$
  insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
  values (current_setting('getstudy.calendar_subject_id')::uuid, 'Cross account', 'revision',
    now(), now() + interval '1 hour', 'UTC')
$$, '23503', null, 'An event cannot reference another student’s subject');
select is(
  jsonb_array_length(public.get_calendar_dashboard() -> 'upcomingExams'),
  0, 'Dashboard does not expose exams from another account'
);
select throws_ok($$
  select public.save_session_notes(null, array['Intrusion'], 0)
$$, '22023', null, 'Saving session notes with a null event id is rejected');
select ok(
  not has_function_privilege('anon', 'public.list_calendar_events(date,date)', 'EXECUTE'),
  'Anonymous callers cannot read the calendar'
);
select ok(
  not has_function_privilege('anon', 'public.save_session_notes(uuid,text[],integer)', 'EXECUTE'),
  'Anonymous callers cannot save session notes'
);

-- Switch back to owner to verify optimistic locking, bounds, and direct-update block on session notes
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000011';
select set_config('getstudy.notes_event_id', (select id::text from public.calendar_events where title = 'Today class' limit 1), true);

select throws_ok($$
  update public.calendar_events set notes = array['Bypass'] where id = current_setting('getstudy.notes_event_id')::uuid
$$, '42501', null, 'Direct unversioned note updates are revoked from authenticated clients');

select is(
  public.save_session_notes(current_setting('getstudy.notes_event_id')::uuid, array['Note A'], 0),
  '{"notes": ["Note A"], "status": "saved", "notesVersion": 1}'::jsonb,
  'Owner can save notes at expected version 0 and advances version to 1'
);

select is(
  public.save_session_notes(current_setting('getstudy.notes_event_id')::uuid, array['Note B'], 0),
  '{"notes": ["Note A"], "status": "conflict", "notesVersion": 1}'::jsonb,
  'Stale tab saving at version 0 gets conflict with newer server notes and does not overwrite'
);

select is(
  public.save_session_notes(current_setting('getstudy.notes_event_id')::uuid, array[]::text[], 1),
  '{"notes": [], "status": "saved", "notesVersion": 2}'::jsonb,
  'Owner can clear notes to an empty array at the current version'
);

select is(
  public.save_session_notes(
    current_setting('getstudy.notes_event_id')::uuid,
    (select array_agg('Note ' || g::text) from generate_series(1, 50) g),
    2
  ) ->> 'status',
  'saved',
  'Exactly 50 notes are accepted at the boundary'
);

select throws_ok($$
  select public.save_session_notes(
    current_setting('getstudy.notes_event_id')::uuid,
    (select array_agg('Note ' || g::text) from generate_series(1, 51) g),
    3
  )
$$, '23514', null, '51 notes are rejected by calendar_notes_valid');

select throws_ok($$
  select public.save_session_notes(
    current_setting('getstudy.notes_event_id')::uuid,
    array[repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600), repeat('é', 600)],
    3
  )
$$, '23514', null, 'Notes exceeding the 16KB column size limit are rejected');

-- Cross-account RPC call with an explicit foreign event UUID returns not_found and leaves notes intact
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000012';
select is(
  public.save_session_notes(current_setting('getstudy.notes_event_id')::uuid, array['Attack'], 3),
  '{"status": "not_found"}'::jsonb,
  'Another student targeting an explicit foreign event UUID gets not_found'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000011';
select is(
  (select notes_version from public.calendar_events where id = current_setting('getstudy.notes_event_id')::uuid),
  3,
  'Owner notes_version remains unchanged after rejected cross-account save'
);

select * from finish();
rollback;
