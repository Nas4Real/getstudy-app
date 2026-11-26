create table public.calendar_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid(),
  subject_id uuid not null,
  title text not null,
  kind text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  time_zone text not null,
  room text,
  professor text,
  description text,
  attended boolean not null default false,
  coefficient numeric,
  allowed_material text,
  format_guidelines text[] not null default '{}',
  constraint calendar_events_subject_owner_fkey foreign key (owner_id, subject_id)
    references public.subjects (owner_id, id) on delete cascade,
  constraint calendar_events_title_valid check (char_length(btrim(title)) between 1 and 240),
  constraint calendar_events_kind_valid check (kind in ('university', 'revision', 'exam')),
  constraint calendar_events_times_valid check (
    isfinite(starts_at) and isfinite(ends_at) and ends_at > starts_at
  ),
  constraint calendar_events_time_zone_valid check (
    time_zone ~ '^[A-Za-z][A-Za-z0-9_/+-]{0,63}$'
    and timezone(time_zone, starts_at) is not null
  ),
  constraint calendar_events_text_limits check (
    char_length(room) <= 240 and char_length(professor) <= 240
    and char_length(description) <= 10000 and char_length(allowed_material) <= 10000
  ),
  constraint calendar_events_exam_fields_valid check (
    (kind = 'exam' or (coefficient is null and allowed_material is null and cardinality(format_guidelines) = 0))
    and (coefficient is null or (coefficient > 0 and coefficient < 1000))
    and case when coalesce(array_ndims(format_guidelines), 1) = 1
      then array_position(format_guidelines, null) is null else false end
    and cardinality(format_guidelines) <= 30
    and pg_column_size(format_guidelines) <= 16000
  )
);

create index calendar_events_owner_start_idx on public.calendar_events (owner_id, starts_at, id);
create index calendar_events_subject_owner_idx on public.calendar_events (owner_id, subject_id);
create index calendar_events_upcoming_exam_idx on public.calendar_events (owner_id, starts_at, id)
  where kind = 'exam';

alter table public.calendar_events enable row level security;
create policy calendar_events_owner on public.calendar_events for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.calendar_events from public, anon, authenticated;
grant select, delete on public.calendar_events to authenticated;
grant insert (
  subject_id, title, kind, starts_at, ends_at, time_zone, room, professor,
  description, attended, coefficient, allowed_material, format_guidelines
), update (
  subject_id, title, kind, starts_at, ends_at, time_zone, room, professor,
  description, attended, coefficient, allowed_material, format_guidelines
) on public.calendar_events to authenticated;

create function public.list_calendar_events(p_from date, p_through date)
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
  -- At a repeated midnight, PostgreSQL may choose the second occurrence.
  -- Try the previous afternoon's offset and use it if it reaches midnight earlier.
  with boundaries as (
    select midnight, midnight at time zone workspace_zone as default_instant,
      ((midnight - interval '12 hours') at time zone workspace_zone)
        + interval '12 hours' as earlier_candidate
    from (values (p_from::timestamp), ((p_through + 1)::timestamp)) dates(midnight)
  ), resolved as (
    select case when earlier_candidate at time zone workspace_zone = midnight
      then least(default_instant, earlier_candidate) else default_instant end as instant
    from boundaries
  )
  select min(instant), max(instant) into range_start, range_end from resolved;

  return query
    select event.*
    from public.calendar_events event
    where range_start < range_end and event.owner_id = (select auth.uid())
      and event.starts_at < range_end and event.ends_at > range_start
    order by event.starts_at, event.id;
end;
$$;

create function public.get_calendar_dashboard()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with workspace as (
    select (now() at time zone coalesce(
      (select time_zone from public.profiles where id = (select auth.uid())), 'UTC'
    ))::date as workspace_date
  )
  select jsonb_build_object(
    'workspaceDate', workspace.workspace_date,
    'todayClasses', (
      select coalesce(jsonb_agg(to_jsonb(event) order by event.starts_at, event.id), '[]'::jsonb)
      from public.list_calendar_events(workspace.workspace_date, workspace.workspace_date) event
      where event.kind = 'university'
    ),
    'upcomingExams', (
      select coalesce(jsonb_agg(to_jsonb(event) order by event.starts_at, event.id), '[]'::jsonb)
      from (
        select *
        from public.calendar_events
        where owner_id = (select auth.uid()) and kind = 'exam'
          and starts_at >= now()
        order by starts_at, id
        limit 10
      ) event
    )
  )
  from workspace;
$$;

revoke all on function public.list_calendar_events(date, date),
  public.get_calendar_dashboard() from public, anon, authenticated;
grant execute on function public.list_calendar_events(date, date),
  public.get_calendar_dashboard() to authenticated;
