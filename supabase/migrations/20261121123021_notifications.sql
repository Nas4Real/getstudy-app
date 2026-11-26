create table public.notification_preferences (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  exam_48h boolean not null default true,
  exam_morning boolean not null default true,
  class_15m boolean not null default true,
  assignment_24h boolean not null default true,
  assignment_2h boolean not null default true,
  ai_digest boolean not null default true,
  drive_sync boolean not null default false,
  sound_effects boolean not null default true
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('exam', 'task', 'session')),
  reminder_kind text not null check (reminder_kind in (
    'exam_48h', 'exam_morning', 'class_15m', 'assignment_24h', 'assignment_2h'
  )),
  source_id uuid not null,
  subject_id uuid not null,
  title text not null,
  message text not null,
  target_at timestamptz not null,
  created_at timestamptz not null default now(),
  is_read boolean not null default false,
  dismissed boolean not null default false,
  unique (owner_id, reminder_kind, source_id, target_at)
);

create index notifications_inbox_idx on public.notifications (owner_id, created_at desc, id desc)
  where not dismissed;
create index notifications_unread_idx on public.notifications (owner_id)
  where not dismissed and not is_read;

alter table public.notification_preferences enable row level security;
alter table public.notifications enable row level security;
create policy notification_preferences_owner on public.notification_preferences for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy notifications_read_owner on public.notifications for select to authenticated
  using (owner_id = (select auth.uid()));
create policy notifications_update_owner on public.notifications for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.notification_preferences, public.notifications from public, anon, authenticated;
grant select on public.notification_preferences, public.notifications to authenticated;
grant insert (
  exam_48h, exam_morning, class_15m, assignment_24h, assignment_2h, ai_digest, drive_sync, sound_effects
), update (
  exam_48h, exam_morning, class_15m, assignment_24h, assignment_2h, ai_digest, drive_sync, sound_effects
) on public.notification_preferences to authenticated;
grant update (is_read, dismissed) on public.notifications to authenticated;

create schema study_internal;
revoke all on schema study_internal from public;
grant usage on schema study_internal to authenticated;

create function study_internal.local_day_start(p_date date, p_zone text)
returns timestamptz
language sql
stable
security invoker
set search_path = ''
as $$
  -- PostgreSQL can pick the second occurrence of a repeated midnight.
  -- Use the previous afternoon's offset if it reaches the same midnight earlier.
  select case when earlier_candidate at time zone p_zone = p_date::timestamp
    then least(default_instant, earlier_candidate) else default_instant end
  from (
    select p_date::timestamp at time zone p_zone as default_instant,
      ((p_date::timestamp - interval '12 hours') at time zone p_zone)
        + interval '12 hours' as earlier_candidate
  ) boundaries;
$$;

revoke all on function study_internal.local_day_start(date, text) from public, anon, authenticated;
grant execute on function study_internal.local_day_start(date, text) to authenticated;

create or replace function public.list_calendar_events(p_from date, p_through date)
returns setof public.calendar_events
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  workspace_zone text;
  range_start timestamptz;
  range_end timestamptz;
begin
  if p_from is null or p_through is null
    or p_from < date '0001-01-01' or p_through > date '9999-12-31'
    or p_through < p_from or p_through > p_from + 61 then
    raise exception using errcode = '22023', message = 'Provide a calendar date range of up to 62 days';
  end if;

  workspace_zone := coalesce(
    (select time_zone from public.profiles where id = (select auth.uid())), 'UTC'
  );
  range_start := study_internal.local_day_start(p_from, workspace_zone);
  range_end := study_internal.local_day_start(p_through + 1, workspace_zone);

  return query
    select event.*
    from public.calendar_events event
    where range_start < range_end and event.owner_id = (select auth.uid())
      and event.starts_at < range_end and event.ends_at > range_start
    order by event.starts_at, event.id;
end;
$$;

-- Keep the writer out of Data API schemas. It derives ownership and time from the session and database.
create function study_internal.refresh_for_current_student()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  student_id uuid := auth.uid();
  workspace_zone text;
  workspace_date date;
  clock_time timestamptz := now();
  prefs public.notification_preferences;
  created_count integer;
begin
  if student_id is null then
    raise exception using errcode = '42501', message = 'Student session required';
  end if;

  select p.* into prefs from public.notification_preferences p where p.owner_id = student_id;
  workspace_zone := coalesce((select time_zone from public.profiles where id = student_id), 'UTC');
  workspace_date := (clock_time at time zone workspace_zone)::date;

  with event_alerts as (
    select e.id, e.subject_id, e.kind, e.title, e.starts_at,
      ((e.starts_at at time zone workspace_zone)::date + time '07:00')
        at time zone workspace_zone as morning_at
    from public.calendar_events e
    where e.owner_id = student_id and e.kind in ('university', 'exam') and not e.attended
      and e.starts_at > clock_time and e.starts_at <= clock_time + interval '48 hours'
  ), task_alerts as (
    select t.id, t.subject_id, t.title,
      study_internal.local_day_start(t.due_date + 1, workspace_zone) as deadline
    from public.tasks t
    where t.owner_id = student_id and not t.completed
      and t.due_date between workspace_date and workspace_date + 1
  ), candidates as (
    select 'exam' as category, 'exam_48h' as reminder_kind, id, subject_id,
      'Upcoming exam' as title, e.title as message, starts_at as target_at
    from event_alerts e where kind = 'exam' and coalesce(prefs.exam_48h, true)
    union all
    select 'exam', 'exam_morning', id, subject_id, 'Exam today', title, starts_at
    from event_alerts where kind = 'exam' and coalesce(prefs.exam_morning, true)
      and morning_at <= clock_time
    union all
    select 'session', 'class_15m', id, subject_id, 'Class starts soon', title, starts_at
    from event_alerts where kind = 'university' and coalesce(prefs.class_15m, true)
      and starts_at <= clock_time + interval '15 minutes'
    union all
    select 'task', 'assignment_24h', id, subject_id, 'Assignment due within 24 hours', title, deadline
    from task_alerts where coalesce(prefs.assignment_24h, true)
      and deadline > clock_time and deadline <= clock_time + interval '24 hours'
    union all
    select 'task', 'assignment_2h', id, subject_id, 'Assignment due within two hours', title, deadline
    from task_alerts where coalesce(prefs.assignment_2h, true)
      and deadline > clock_time and deadline <= clock_time + interval '2 hours'
  )
  insert into public.notifications (owner_id, category, reminder_kind, source_id, subject_id, title, message, target_at)
  select student_id, category, reminder_kind, id, subject_id, title, message, target_at
  from candidates
  on conflict (owner_id, reminder_kind, source_id, target_at) do nothing;

  get diagnostics created_count = row_count;
  return created_count;
end;
$$;

revoke all on function study_internal.refresh_for_current_student() from public, anon, authenticated;
grant execute on function study_internal.refresh_for_current_student() to authenticated;

create function public.refresh_notifications()
returns integer
language sql
security invoker
set search_path = ''
as $$
  select study_internal.refresh_for_current_student();
$$;

revoke all on function public.refresh_notifications() from public, anon, authenticated;
grant execute on function public.refresh_notifications() to authenticated;
