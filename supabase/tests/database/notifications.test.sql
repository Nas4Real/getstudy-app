begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(25);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000041'),
  ('00000000-0000-4000-8000-000000000042');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000041';

select is(
  study_internal.local_day_start('2026-11-01', 'America/Havana'),
  timestamptz '2026-11-01 04:00:00+00',
  'A repeated midnight resolves to the first occurrence for assignment deadlines'
);
select is(
  study_internal.local_day_start('2026-11-21', 'Africa/Tunis'),
  timestamptz '2026-11-20 23:00:00+00',
  'A workspace date starts at midnight in the workspace time zone'
);

insert into public.subjects (name, color) values ('Math', '#06b6d4');
insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
select id, 'Next lecture', 'university', now() + interval '10 minutes',
  now() + interval '70 minutes', 'UTC' from public.subjects;
insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
select id, 'Revision exam', 'exam', now() + interval '36 hours',
  now() + interval '38 hours', 'UTC' from public.subjects;

select lives_ok(
  $$insert into public.notification_preferences (exam_48h, assignment_2h)
    values (false, false)$$,
  'A student can set reminder preferences'
);

insert into public.tasks (subject_id, title, due_date, priority)
select id, 'Homework', (now() at time zone 'UTC')::date, 'high' from public.subjects;

select is(public.refresh_notifications(), 2, 'Refresh creates a class and assignment alert');
select is(public.refresh_notifications(), 0, 'Refresh does not create duplicate alerts');
select is_empty(
  $$select id from public.notifications where category = 'exam'$$,
  'The disabled exam reminder stays quiet'
);

select results_eq(
  $$select category from public.notifications order by category$$,
  $$values ('session'::text), ('task'::text)$$,
  'Only eligible categories are delivered'
);

update public.notifications set is_read = true where category = 'session';
select is(
  (select count(*) from public.notifications where not is_read and not dismissed),
  1::bigint, 'Marking a notification read updates the unread count'
);

update public.notifications set dismissed = true where category = 'task';
select is(
  (select count(*) from public.notifications where not dismissed),
  1::bigint, 'A dismissed alert is excluded from the inbox'
);
select is(public.refresh_notifications(), 0, 'Dismissing an alert does not bring it back on refresh');

update public.notification_preferences set exam_48h = true;
select is(public.refresh_notifications(), 1, 'Enabling an eligible reminder delivers it once');
select is(
  public.get_notification_counts(),
  '{"all": 2, "exam": 1, "task": 0, "unread": 1}'::jsonb,
  'get_notification_counts aggregates active, unread, exam, and task counts while excluding dismissed rows'
);

select ok(
  not has_column_privilege('authenticated', 'public.notifications', 'title', 'UPDATE')
    and not has_table_privilege('authenticated', 'public.notifications', 'INSERT'),
  'A client cannot forge or rewrite a notification'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000042';

select is(public.refresh_notifications(), 0, 'A second student cannot generate alerts for the first');
select is_empty($$select id from public.notifications$$, 'A second student cannot read the first inbox');
select is_empty($$select owner_id from public.notification_preferences$$, 'Preferences are account-private');
select is_empty(
  $$update public.notifications set is_read = true returning id$$,
  'A second student cannot change the first inbox'
);
select ok(
  not has_table_privilege('anon', 'public.notifications', 'SELECT')
    and not has_function_privilege('anon', 'public.refresh_notifications()', 'EXECUTE')
    and not has_function_privilege('anon', 'public.get_notification_counts()', 'EXECUTE'),
  'Anonymous clients cannot read, count, or refresh private alerts'
);
select is(
  public.get_notification_counts(),
  '{"all": 0, "exam": 0, "task": 0, "unread": 0}'::jsonb,
  'A second student receives zeroed notification counts under RLS'
);

-- Select a fixed-offset zone in which the current local hour is 22.
with offsets as (
  select 22 - extract(hour from now() at time zone 'UTC')::integer as hours
), normalized as (
  select case when hours > 14 then hours - 24 else hours end as hours from offsets
)
insert into public.profiles (time_zone)
select case when hours = 0 then 'UTC'
  else 'Etc/GMT' || case when hours > 0 then '-' else '+' end || abs(hours)::text end
from normalized;

insert into public.notification_preferences (exam_48h, assignment_24h) values (false, false);
insert into public.subjects (name, color) values ('Physics', '#10b981');
insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
select id, 'Late exam', 'exam', now() + interval '15 minutes', now() + interval '75 minutes', 'UTC'
from public.subjects;
insert into public.tasks (subject_id, title, due_date, priority)
select s.id, 'Soon due', (now() at time zone p.time_zone)::date, 'high'
from public.subjects s cross join public.profiles p;
insert into public.tasks (subject_id, title, due_date, priority)
select subject_id, 'Completed work', due_date, priority from public.tasks where title = 'Soon due';
update public.tasks set completed = true where title = 'Completed work';

select is(public.refresh_notifications(), 2, 'Morning exam and two-hour assignment alerts respect local time');
select results_eq(
  $$select reminder_kind from public.notifications order by reminder_kind$$,
  $$values ('assignment_2h'::text), ('exam_morning'::text)$$,
  'Only the selected short-window reminders are delivered'
);
select is_empty(
  $$select id from public.notifications where message = 'Completed work'$$,
  'Completed work does not generate reminders'
);

select lives_ok(
  $$insert into public.tasks (title, due_date, priority)
    select 'Standalone reminder', due_date, priority from public.tasks where title = 'Soon due'$$,
  'A standalone task can use the same reminder schedule'
);
select is(
  public.refresh_notifications(), 1,
  'Refreshing the inbox creates a reminder for a task without a subject'
);
select is(
  public.get_notification_counts(),
  '{"all": 3, "exam": 1, "task": 2, "unread": 3}'::jsonb,
  'get_notification_counts reflects the second student''s own active exam and task reminders'
);

select * from finish();
rollback;
