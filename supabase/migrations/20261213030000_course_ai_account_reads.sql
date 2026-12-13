-- Phase L3 Slice 2: Live read-only account tools (tasks & schedule) for the course tutor.
-- Zero writes. Uses a safe live-session helper verifying auth.sessions and auth.users
-- (non-anonymous, non-banned, non-deleted, non-expired session, malformed JWT claims fail closed)
-- plus STABLE SECURITY INVOKER read functions honoring primary-DB RLS and canonical compact JSON digests.

create function course_ai.live_account_actor() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_sid_text text := auth.jwt()->>'session_id';
  v_anon_text text := auth.jwt()->>'is_anonymous';
  v_sid uuid;
  v_actor uuid;
begin
  if v_uid is null
     or v_sid_text is null
     or v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  -- Fail closed on any non-'false' is_anonymous claim (including malformed non-boolean strings).
  if v_anon_text is not null and v_anon_text <> 'false' then
    return null;
  end if;
  v_sid := v_sid_text::uuid;

  select s.user_id into v_actor
    from auth.sessions s
    join auth.users u on u.id = s.user_id
   where s.id = v_sid
     and s.user_id = v_uid
     and (s.not_after is null or s.not_after > statement_timestamp())
     and u.is_anonymous is false
     and u.deleted_at is null
     and (u.banned_until is null or u.banned_until <= statement_timestamp());
  return v_actor;
end $$;
revoke all on function course_ai.live_account_actor() from public, anon, service_role;
grant execute on function course_ai.live_account_actor() to authenticated;

create function course_ai.read_my_tasks(
  p_include_completed boolean default false,
  p_limit integer default 25
) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_canonical_items text;
begin
  if v_uid is null then
    return null;
  end if;
  if p_include_completed is null or p_limit is null or p_limit < 1 or p_limit > 50 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Alphabetical column aliases + row_to_json produce compact RFC 8259 JSON matching TypeScript canonicalSnapshotJson.
  select '[' || coalesce(
    string_agg(row_to_json(sub)::text, ',' order by sub.completed asc, sub."dueDate" asc, sub.id asc),
    ''
  ) || ']'
    into v_canonical_items
    from (
      select
        t.completed as "completed",
        t.due_date as "dueDate",
        t.id as "id",
        t.priority as "priority",
        t.subject_id as "subjectId",
        s.name as "subjectName",
        t.title as "title"
      from public.tasks t
      left join public.subjects s on s.id = t.subject_id and s.owner_id = v_uid
      where t.owner_id = v_uid
        and (p_include_completed or not t.completed)
      order by t.completed asc, t.due_date asc, t.id asc
      limit p_limit
    ) sub;

  return jsonb_build_object(
    'kind', 'tasks',
    'readOnly', true,
    'fetchedAt', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'snapshotSha256', encode(sha256(convert_to(v_canonical_items, 'UTF8')), 'hex'),
    'items', v_canonical_items::jsonb
  );
end $$;
revoke all on function course_ai.read_my_tasks(boolean, integer) from public, anon, service_role;
grant execute on function course_ai.read_my_tasks(boolean, integer) to authenticated;

create function course_ai.read_my_schedule(
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer default 25
) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_canonical_items text;
begin
  if v_uid is null then
    return null;
  end if;
  if p_from is null or p_to is null
     or not isfinite(p_from) or not isfinite(p_to)
     or p_to <= p_from
     or (p_to - p_from) > interval '90 days'
     or p_limit is null or p_limit < 1 or p_limit > 50 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Alphabetical column aliases + row_to_json produce compact RFC 8259 JSON matching TypeScript canonicalSnapshotJson.
  select '[' || coalesce(
    string_agg(row_to_json(sub)::text, ',' order by sub."startsAt" asc, sub.id asc),
    ''
  ) || ']'
    into v_canonical_items
    from (
      select
        to_char(e.ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "endsAt",
        e.id as "id",
        e.kind as "kind",
        e.room as "room",
        to_char(e.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "startsAt",
        e.subject_id as "subjectId",
        s.name as "subjectName",
        e.time_zone as "timeZone",
        e.title as "title"
      from public.calendar_events e
      left join public.subjects s on s.id = e.subject_id and s.owner_id = v_uid
      where e.owner_id = v_uid
        and e.ends_at > p_from
        and e.starts_at < p_to
      order by e.starts_at asc, e.id asc
      limit p_limit
    ) sub;

  return jsonb_build_object(
    'kind', 'schedule',
    'readOnly', true,
    'fetchedAt', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'snapshotSha256', encode(sha256(convert_to(v_canonical_items, 'UTF8')), 'hex'),
    'items', v_canonical_items::jsonb
  );
end $$;
revoke all on function course_ai.read_my_schedule(timestamptz, timestamptz, integer) from public, anon, service_role;
grant execute on function course_ai.read_my_schedule(timestamptz, timestamptz, integer) to authenticated;
