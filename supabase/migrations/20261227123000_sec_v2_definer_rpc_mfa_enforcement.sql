-- Security Remediation v2.0 (Option 1 / Cloudflare run-2 O-009 closure):
-- Close remaining pre-MFA (aal1) bypasses on authenticated SECURITY DEFINER RPCs:
--   1. assistant_internal.live_actor() -> delegates to course_ai.live_account_actor()
--      so all 6 assistant_internal SECURITY DEFINER RPCs (consume_query, get_crop_source,
--      get_documents_index_status, get_index_status, get_page_evidence, retry_document_index)
--      plus course_ai.actor() and legacy search helpers enforce verified MFA -> aal2.
--   2. public.save_session_notes() -> requires public.session_assurance_valid().
--   3. study_internal.refresh_for_current_student() -> requires public.session_assurance_valid().

-- 1. Harden assistant_internal.live_actor() to enforce verified-MFA -> aal2 & non-anonymous checks.
create or replace function assistant_internal.live_actor() returns uuid
language sql stable security definer set search_path = '' as $$
  select course_ai.live_account_actor()
$$;

revoke all on function assistant_internal.live_actor() from public, anon, authenticated, service_role;
grant execute on function assistant_internal.live_actor() to authenticated;

-- 2. Harden public.save_session_notes() with public.session_assurance_valid().
create or replace function public.save_session_notes(
  p_event_id uuid,
  p_notes text[],
  p_expected_version integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_owner uuid := (select auth.uid());
  v_current_notes text[];
  v_current_version integer;
begin
  if v_owner is null or not public.session_assurance_valid() then
    raise exception using errcode = '42501', message = 'Authentication required';
  end if;

  if p_event_id is null or p_expected_version is null or p_expected_version < 0 then
    raise exception using errcode = '22023', message = 'Invalid session note save parameters';
  end if;

  if not public.calendar_notes_valid(p_notes) then
    raise exception using errcode = '23514', message = 'Invalid session notes payload';
  end if;

  select notes, notes_version
    into v_current_notes, v_current_version
  from public.calendar_events
  where id = p_event_id
    and owner_id = v_owner
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_current_version <> p_expected_version then
    return jsonb_build_object(
      'status', 'conflict',
      'notes', to_jsonb(v_current_notes),
      'notesVersion', v_current_version
    );
  end if;

  update public.calendar_events
     set notes = p_notes,
         notes_version = v_current_version + 1
   where id = p_event_id
     and owner_id = v_owner
     and notes_version = p_expected_version
  returning notes, notes_version
    into v_current_notes, v_current_version;

  return jsonb_build_object(
    'status', 'saved',
    'notes', to_jsonb(v_current_notes),
    'notesVersion', v_current_version
  );
end;
$$;

revoke all on function public.save_session_notes(uuid, text[], integer) from public, anon, authenticated;
grant execute on function public.save_session_notes(uuid, text[], integer) to authenticated;

-- 3. Harden study_internal.refresh_for_current_student() with public.session_assurance_valid().
create or replace function study_internal.refresh_for_current_student()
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
  if student_id is null or not public.session_assurance_valid() then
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
