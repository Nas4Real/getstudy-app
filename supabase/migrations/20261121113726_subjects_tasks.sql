create table public.profiles (
  id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  time_zone text not null default 'UTC',
  constraint profiles_time_zone_valid check (
    time_zone ~ '^[A-Za-z][A-Za-z0-9_/+-]{0,63}$'
    and timezone(time_zone, timestamptz '2026-01-01 00:00:00+00') is not null
  )
);

create table public.subjects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  color text not null,
  constraint subjects_name_valid check (char_length(btrim(name)) between 1 and 120),
  constraint subjects_color_valid check (color ~ '^#[0-9a-fA-F]{6}$'),
  unique (owner_id, id)
);

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid(),
  subject_id uuid not null,
  title text not null,
  due_date date not null,
  priority text not null,
  description text,
  completed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_subject_owner_fkey foreign key (owner_id, subject_id)
    references public.subjects (owner_id, id) on delete cascade,
  constraint tasks_title_valid check (char_length(btrim(title)) between 1 and 240),
  constraint tasks_due_date_valid check (due_date between date '0001-01-01' and date '9999-12-31'),
  constraint tasks_priority_valid check (priority in ('high', 'medium', 'low')),
  constraint tasks_description_valid check (char_length(description) <= 10000),
  unique (owner_id, id)
);

create index tasks_owner_due_idx on public.tasks (owner_id, due_date, id);
create index tasks_owner_subject_idx on public.tasks (owner_id, subject_id);

create table public.subtasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid(),
  task_id uuid not null,
  position integer not null,
  text text not null,
  completed boolean not null default false,
  constraint subtasks_task_owner_fkey foreign key (owner_id, task_id)
    references public.tasks (owner_id, id) on delete cascade,
  constraint subtasks_position_valid check (position between 0 and 99),
  constraint subtasks_text_valid check (char_length(btrim(text)) between 1 and 500),
  unique (owner_id, task_id, position) deferrable initially deferred
);

alter table public.profiles enable row level security;
alter table public.subjects enable row level security;
alter table public.tasks enable row level security;
alter table public.subtasks enable row level security;

create policy profiles_owner on public.profiles for all to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
create policy subjects_owner on public.subjects for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy tasks_owner on public.tasks for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy subtasks_owner on public.subtasks for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.profiles, public.subjects, public.tasks, public.subtasks
  from public, anon, authenticated;
grant select, insert on public.profiles to authenticated;
grant update (time_zone) on public.profiles to authenticated;
grant select, insert (name, color) on public.subjects to authenticated;
grant select, insert (subject_id, title, due_date, priority, description), delete
  on public.tasks to authenticated;
grant update (subject_id, title, due_date, priority, description, completed)
  on public.tasks to authenticated;
grant select, insert (task_id, position, text, completed), delete
  on public.subtasks to authenticated;
grant update (position, text, completed) on public.subtasks to authenticated;

create function public.touch_task_timestamp()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := statement_timestamp();
  return new;
end;
$$;

revoke all on function public.touch_task_timestamp() from public, anon, authenticated;
create trigger touch_task_timestamp before update on public.tasks
  for each row execute function public.touch_task_timestamp();

create function public.save_task(
  p_subject_id uuid,
  p_title text,
  p_due_date date,
  p_priority text,
  p_subtasks jsonb default null,
  p_description text default null,
  p_task_id uuid default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  saved_task public.tasks;
  item record;
  item_id uuid;
  saved_ids uuid[] := array[]::uuid[];
begin
  if p_task_id is null then
    p_subtasks := coalesce(p_subtasks, '[]'::jsonb);
  end if;
  if p_subtasks is null or jsonb_typeof(p_subtasks) <> 'array' then
    raise exception using errcode = '22023', message = 'subtasks must be an array';
  end if;
  if jsonb_array_length(p_subtasks) > 100 then
    raise exception using errcode = '22023', message = 'subtasks supports up to 100 entries';
  end if;

  if p_task_id is null then
    insert into public.tasks (subject_id, title, due_date, priority, description)
      values (p_subject_id, btrim(p_title), p_due_date, p_priority, p_description)
      returning * into saved_task;
  else
    update public.tasks
      set subject_id = p_subject_id, title = btrim(p_title), due_date = p_due_date,
          priority = p_priority, description = p_description
      where id = p_task_id returning * into saved_task;
    if not found then
      return null;
    end if;
  end if;

  for item in
    select value, (ordinality - 1)::integer as position
    from jsonb_array_elements(p_subtasks) with ordinality
  loop
    if jsonb_typeof(item.value) <> 'object'
      or jsonb_typeof(item.value -> 'text') is distinct from 'string'
      or (item.value ? 'completed' and jsonb_typeof(item.value -> 'completed') <> 'boolean') then
      raise exception using errcode = '22023', message = 'Invalid subtask';
    end if;

    item_id := (item.value ->> 'id')::uuid;
    if item_id is null then
      insert into public.subtasks (task_id, position, text, completed)
        values (
          saved_task.id, item.position, btrim(item.value ->> 'text'),
          coalesce((item.value ->> 'completed')::boolean, false)
        ) returning id into item_id;
    else
      if item_id = any(saved_ids) then
        raise exception using errcode = '22023', message = 'Duplicate subtask ID';
      end if;
      update public.subtasks
        set position = item.position, text = btrim(item.value ->> 'text'),
            completed = coalesce((item.value ->> 'completed')::boolean, completed)
        where task_id = saved_task.id and id = item_id;
      if not found then
        raise exception using errcode = '22023', message = 'Unknown subtask ID';
      end if;
    end if;
    saved_ids := array_append(saved_ids, item_id);
  end loop;

  delete from public.subtasks where task_id = saved_task.id and not (id = any(saved_ids));

  return to_jsonb(saved_task) || jsonb_build_object(
    'subtasks', (
      select coalesce(jsonb_agg(to_jsonb(s) order by s.position), '[]'::jsonb)
      from public.subtasks s where s.task_id = saved_task.id
    )
  );
end;
$$;

create function public.list_tasks(
  p_subject_id uuid default null,
  p_completed boolean default null,
  p_due_from date default null,
  p_due_through date default null,
  p_limit integer default 50,
  p_after_due_date date default null,
  p_after_id uuid default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if p_limit is null or p_limit not between 1 and 100
    or (p_after_due_date is null) <> (p_after_id is null)
    or p_due_from > p_due_through then
    raise exception using errcode = '22023', message = 'Invalid task filters or cursor';
  end if;

  return (
    with page as (
      select t.*
      from public.tasks t
      where t.owner_id = (select auth.uid())
        and (p_subject_id is null or t.subject_id = p_subject_id)
        and (p_completed is null or t.completed = p_completed)
        and (p_due_from is null or t.due_date >= p_due_from)
        and (p_due_through is null or t.due_date <= p_due_through)
        and (p_after_id is null or (t.due_date, t.id) > (p_after_due_date, p_after_id))
      order by t.due_date, t.id
      limit p_limit + 1
    ), visible as (
      select * from page order by due_date, id limit p_limit
    ), counts as (
      select count(*) filter (where not completed) as pending_count,
             count(*) filter (where completed) as completed_count
      from public.tasks where owner_id = (select auth.uid())
    )
    select jsonb_build_object(
      'items', (select coalesce(jsonb_agg(to_jsonb(v) order by v.due_date, v.id), '[]'::jsonb) from visible v),
      'workspaceDate', (now() at time zone coalesce(
        (select time_zone from public.profiles where id = (select auth.uid())), 'UTC'
      ))::date,
      'pendingCount', counts.pending_count,
      'completedCount', counts.completed_count,
      'nextCursor', case when (select count(*) from page) > p_limit then (
        select jsonb_build_object('dueDate', due_date, 'id', id)
        from visible order by due_date desc, id desc limit 1
      ) end
    )
    from counts
  );
end;
$$;

create function public.get_task_dashboard()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with workspace as (
    select (now() at time zone coalesce(
      (select time_zone from public.profiles where id = (select auth.uid())), 'UTC'
    ))::date as current_date
  )
  select jsonb_build_object(
    'workspaceDate', w.current_date,
    'pendingCount', count(t.id) filter (where not t.completed),
    'completedCount', count(t.id) filter (where t.completed),
    'todayTasks', coalesce(
      jsonb_agg(to_jsonb(t) order by t.id) filter (where t.due_date = w.current_date), '[]'::jsonb
    )
  )
  from workspace w
  left join public.tasks t on t.owner_id = (select auth.uid())
  group by w.current_date;
$$;

revoke all on function public.save_task(uuid, text, date, text, jsonb, text, uuid)
  from public, anon, authenticated;
revoke all on function public.list_tasks(uuid, boolean, date, date, integer, date, uuid)
  from public, anon, authenticated;
revoke all on function public.get_task_dashboard() from public, anon, authenticated;
grant execute on function public.save_task(uuid, text, date, text, jsonb, text, uuid)
  to authenticated;
grant execute on function public.list_tasks(uuid, boolean, date, date, integer, date, uuid)
  to authenticated;
grant execute on function public.get_task_dashboard() to authenticated;
