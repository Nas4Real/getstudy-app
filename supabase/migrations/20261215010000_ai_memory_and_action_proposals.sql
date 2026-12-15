-- Phase 5 Slice 7: Student-editable AI tutor memory/preferences and confirm-before-write
-- account action proposals (create_task, create_session, create_flashcard).
--
-- Security & isolation invariants:
-- 1. Forced RLS on both public tables (owner_id = course_ai.live_account_actor()), zero cross-tenant access.
-- 2. Read/memory RPCs run as SECURITY INVOKER while proposal write RPCs run as SECURITY DEFINER
--    (with search_path = '', direct table INSERT/UPDATE/DELETE revoked from authenticated, and explicit
--    v_uid := course_ai.live_account_actor() + owner_id = v_uid checks) so anonymous, revoked, expired,
--    banned, or deleted sessions fail closed and direct PostgREST writes cannot bypass proposal guards.
-- 3. Creating a proposal NEVER writes to tasks, calendar_events, or flashcards.
-- 4. Confirming a proposal requires both proposal_id and the exact previewed payload_sha256,
--    serializes via FOR UPDATE for idempotent single-execution commit, enforces expiry/cancellation,
--    and re-verifies subject ownership before writing.
-- 5. Keeps course_ai table grants untouched (0 exposed grants, 0 unprotected tables).

create table public.ai_tutor_preferences (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  language text not null default 'fr',
  depth text not null default 'standard',
  course_first boolean not null default true,
  study_goal text not null default '',
  study_notes text not null default '',
  updated_at timestamptz not null default now(),
  constraint ai_tutor_preferences_language_valid check (language in ('fr', 'en', 'ar')),
  constraint ai_tutor_preferences_depth_valid check (depth in ('concise', 'standard', 'detailed')),
  constraint ai_tutor_preferences_goal_valid check (char_length(study_goal) <= 400),
  constraint ai_tutor_preferences_notes_valid check (char_length(study_notes) <= 1200)
);

alter table public.ai_tutor_preferences enable row level security;
alter table public.ai_tutor_preferences force row level security;

create policy ai_tutor_preferences_owner on public.ai_tutor_preferences
  for all to authenticated
  using (owner_id = (select course_ai.live_account_actor()))
  with check (owner_id = (select course_ai.live_account_actor()));

revoke all on public.ai_tutor_preferences from public, anon, authenticated;
grant select, delete on public.ai_tutor_preferences to authenticated;
grant insert (language, depth, course_first, study_goal, study_notes)
  on public.ai_tutor_preferences to authenticated;
grant update (language, depth, course_first, study_goal, study_notes)
  on public.ai_tutor_preferences to authenticated;

create function public.touch_ai_tutor_preferences_timestamp()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := statement_timestamp();
  return new;
end;
$$;

revoke all on function public.touch_ai_tutor_preferences_timestamp() from public, anon, authenticated;
create trigger touch_ai_tutor_preferences_timestamp
  before update on public.ai_tutor_preferences
  for each row execute function public.touch_ai_tutor_preferences_timestamp();

create function public.get_ai_tutor_preferences()
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  select * into v_row
    from public.ai_tutor_preferences
   where owner_id = v_uid;

  if not found then
    return jsonb_build_object(
      'language', 'fr',
      'depth', 'standard',
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'hasCustomMemory', false,
      'updatedAt', null
    );
  end if;

  return jsonb_build_object(
    'language', v_row.language,
    'depth', v_row.depth,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function public.get_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.get_ai_tutor_preferences() to authenticated;

create function public.save_ai_tutor_preferences(
  p_language text,
  p_depth text,
  p_course_first boolean,
  p_study_goal text default '',
  p_study_notes text default ''
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_goal text := btrim(coalesce(p_study_goal, ''));
  v_notes text := btrim(coalesce(p_study_notes, ''));
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if p_language is null or p_language not in ('fr', 'en', 'ar') then
    return jsonb_build_object('error', 'invalid_language');
  end if;
  if p_depth is null or p_depth not in ('concise', 'standard', 'detailed') then
    return jsonb_build_object('error', 'invalid_depth');
  end if;
  if p_course_first is null then
    return jsonb_build_object('error', 'invalid_course_first');
  end if;
  if char_length(v_goal) > 400 then
    return jsonb_build_object('error', 'invalid_study_goal');
  end if;
  if char_length(v_notes) > 1200 then
    return jsonb_build_object('error', 'invalid_study_notes');
  end if;

  insert into public.ai_tutor_preferences (
    language, depth, course_first, study_goal, study_notes
  )
  values (
    p_language, p_depth, p_course_first, v_goal, v_notes
  )
  on conflict (owner_id) do update set
    language = excluded.language,
    depth = excluded.depth,
    course_first = excluded.course_first,
    study_goal = excluded.study_goal,
    study_notes = excluded.study_notes
  returning * into v_row;

  return jsonb_build_object(
    'language', v_row.language,
    'depth', v_row.depth,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function public.save_ai_tutor_preferences(text, text, boolean, text, text) from public, anon, service_role;
grant execute on function public.save_ai_tutor_preferences(text, text, boolean, text, text) to authenticated;

create function public.clear_ai_tutor_preferences()
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
begin
  if v_uid is null then
    return null;
  end if;

  delete from public.ai_tutor_preferences where owner_id = v_uid;

  return jsonb_build_object(
    'cleared', true,
    'preferences', jsonb_build_object(
      'language', 'fr',
      'depth', 'standard',
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'hasCustomMemory', false,
      'updatedAt', null
    )
  );
end;
$$;

revoke all on function public.clear_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.clear_ai_tutor_preferences() to authenticated;

-- ============================================================================
-- Confirm-before-write account action proposals
-- ============================================================================

create table public.ai_action_proposals (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  action_kind text not null,
  status text not null default 'pending',
  payload jsonb not null,
  payload_sha256 text not null,
  summary text not null,
  client_request_id text not null,
  result_entity_type text,
  result_entity_id uuid,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  constraint ai_action_proposals_kind_valid check (
    action_kind in ('create_task', 'create_session', 'create_flashcard')
  ),
  constraint ai_action_proposals_status_valid check (
    status in ('pending', 'confirmed', 'cancelled', 'expired')
  ),
  constraint ai_action_proposals_payload_object check (jsonb_typeof(payload) = 'object'),
  constraint ai_action_proposals_sha_valid check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  constraint ai_action_proposals_summary_valid check (char_length(btrim(summary)) between 1 and 240),
  constraint ai_action_proposals_req_id_valid check (
    char_length(btrim(client_request_id)) between 8 and 128
    and client_request_id ~ '^[A-Za-z0-9._:-]+$'
  ),
  constraint ai_action_proposals_result_valid check (
    (status = 'confirmed' and result_entity_type in ('task', 'calendar_event', 'flashcard') and result_entity_id is not null and confirmed_at is not null and cancelled_at is null)
    or (status = 'cancelled' and result_entity_type is null and result_entity_id is null and confirmed_at is null and cancelled_at is not null)
    or (status in ('pending', 'expired') and result_entity_type is null and result_entity_id is null and confirmed_at is null and cancelled_at is null)
  ),
  constraint ai_action_proposals_expiry_valid check (
    isfinite(expires_at) and expires_at > created_at
  ),
  unique (owner_id, client_request_id)
);

create index ai_action_proposals_owner_created_idx
  on public.ai_action_proposals (owner_id, created_at desc, id desc);
create index ai_action_proposals_owner_pending_idx
  on public.ai_action_proposals (owner_id, expires_at)
  where status = 'pending';

alter table public.ai_action_proposals enable row level security;
alter table public.ai_action_proposals force row level security;

create policy ai_action_proposals_owner on public.ai_action_proposals
  for all to authenticated
  using (owner_id = (select course_ai.live_account_actor()))
  with check (owner_id = (select course_ai.live_account_actor()));

-- Authenticated callers may only read their own proposals directly; all proposal creation,
-- confirmation, and cancellation MUST flow through the validated SECURITY DEFINER RPCs below.
revoke all on public.ai_action_proposals from public, anon, authenticated;
grant select on public.ai_action_proposals to authenticated;

-- Prevent mutating terminal proposals or skipping state transitions even via direct PostgREST calls.
create function public.guard_ai_action_proposal_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status <> 'pending' then
    raise exception 'proposal_already_terminal' using errcode = '22023';
  end if;
  if new.status not in ('confirmed', 'cancelled', 'expired') then
    raise exception 'invalid_proposal_transition' using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_ai_action_proposal_transition() from public, anon, authenticated;
create trigger guard_ai_action_proposal_transition
  before update on public.ai_action_proposals
  for each row execute function public.guard_ai_action_proposal_transition();

create function public.create_ai_action_proposal(
  p_action_kind text,
  p_payload jsonb,
  p_summary text,
  p_client_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := statement_timestamp();
  v_summary text := btrim(coalesce(p_summary, ''));
  v_req_id text := btrim(coalesce(p_client_request_id, ''));
  v_pending_count integer := 0;
  v_canonical_text text;
  v_canonical_json jsonb;
  v_payload_sha text;
  v_subject_id uuid;
  v_subject_text text;
  v_title text;
  v_due_date_text text;
  v_due_date date;
  v_priority text;
  v_description text;
  v_kind text;
  v_starts_text text;
  v_ends_text text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_time_zone text;
  v_room text;
  v_front text;
  v_back text;
  v_formula text;
  v_tags text[];
  v_chapter_number integer;
  v_note text;
  v_row public.ai_action_proposals;
begin
  if v_uid is null then
    return null;
  end if;

  if p_action_kind is null or p_action_kind not in ('create_task', 'create_session', 'create_flashcard') then
    return jsonb_build_object('error', 'invalid_action_kind');
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('error', 'invalid_payload');
  end if;
  if char_length(v_summary) < 1 or char_length(v_summary) > 240 then
    return jsonb_build_object('error', 'invalid_summary');
  end if;
  if char_length(v_req_id) < 8 or char_length(v_req_id) > 128 or v_req_id !~ '^[A-Za-z0-9._:-]+$' then
    return jsonb_build_object('error', 'invalid_client_request_id');
  end if;

  -- Validate and canonicalize payload per action_kind with alphabetical JSON keys matching TypeScript.
  if p_action_kind = 'create_task' then
    v_title := btrim(coalesce(p_payload->>'title', ''));
    if char_length(v_title) < 1 or char_length(v_title) > 240 then
      return jsonb_build_object('error', 'invalid_task_title');
    end if;

    v_due_date_text := btrim(coalesce(p_payload->>'dueDate', ''));
    if v_due_date_text !~ '^\d{4}-\d{2}-\d{2}$' then
      return jsonb_build_object('error', 'invalid_due_date');
    end if;
    begin
      v_due_date := v_due_date_text::date;
    exception when others then
      return jsonb_build_object('error', 'invalid_due_date');
    end;
    if to_char(v_due_date, 'YYYY-MM-DD') <> v_due_date_text
       or v_due_date < date '2000-01-01'
       or v_due_date > date '2100-12-31' then
      return jsonb_build_object('error', 'invalid_due_date');
    end if;

    v_priority := coalesce(p_payload->>'priority', 'medium');
    if v_priority not in ('high', 'medium', 'low') then
      return jsonb_build_object('error', 'invalid_priority');
    end if;

    v_description := nullif(btrim(coalesce(p_payload->>'description', '')), '');
    if v_description is not null and char_length(v_description) > 2000 then
      return jsonb_build_object('error', 'invalid_description');
    end if;

    v_subject_text := nullif(btrim(coalesce(p_payload->>'subjectId', '')), '');
    if v_subject_text is not null then
      if v_subject_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        return jsonb_build_object('error', 'invalid_subject_id');
      end if;
      v_subject_id := v_subject_text::uuid;
      if not exists (
        select 1 from public.subjects where id = v_subject_id and owner_id = v_uid
      ) then
        return jsonb_build_object('error', 'subject_not_found');
      end if;
    else
      v_subject_id := null;
    end if;

    select row_to_json(sub)::text into v_canonical_text
      from (
        select
          v_description as "description",
          v_due_date_text as "dueDate",
          v_priority as "priority",
          v_subject_id as "subjectId",
          v_title as "title"
      ) sub;

  elsif p_action_kind = 'create_session' then
    v_title := btrim(coalesce(p_payload->>'title', ''));
    if char_length(v_title) < 1 or char_length(v_title) > 240 then
      return jsonb_build_object('error', 'invalid_session_title');
    end if;

    v_kind := coalesce(p_payload->>'kind', 'revision');
    if v_kind not in ('revision', 'university', 'exam') then
      return jsonb_build_object('error', 'invalid_session_kind');
    end if;

    v_subject_text := nullif(btrim(coalesce(p_payload->>'subjectId', '')), '');
    if v_subject_text is null
       or v_subject_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'subject_required_for_session');
    end if;
    v_subject_id := v_subject_text::uuid;
    if not exists (
      select 1 from public.subjects where id = v_subject_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'subject_not_found');
    end if;

    v_starts_text := btrim(coalesce(p_payload->>'startsAt', ''));
    v_ends_text := btrim(coalesce(p_payload->>'endsAt', ''));
    if v_starts_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$'
       or v_ends_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$' then
      return jsonb_build_object('error', 'invalid_session_times');
    end if;
    begin
      v_starts_at := date_trunc('second', v_starts_text::timestamptz);
      v_ends_at := date_trunc('second', v_ends_text::timestamptz);
    exception when others then
      return jsonb_build_object('error', 'invalid_session_times');
    end;
    if not isfinite(v_starts_at) or not isfinite(v_ends_at)
       or v_ends_at <= v_starts_at
       or (v_ends_at - v_starts_at) < interval '1 minute'
       or (v_ends_at - v_starts_at) > interval '24 hours'
       or v_starts_at < timestamptz '2000-01-01T00:00:00Z'
       or v_ends_at > timestamptz '2100-12-31T23:59:59Z' then
      return jsonb_build_object('error', 'invalid_session_times');
    end if;

    v_time_zone := btrim(coalesce(p_payload->>'timeZone', 'UTC'));
    if v_time_zone !~ '^[A-Za-z][A-Za-z0-9_/+-]{0,63}$' then
      return jsonb_build_object('error', 'invalid_time_zone');
    end if;
    begin
      if timezone(v_time_zone, v_starts_at) is null then
        return jsonb_build_object('error', 'invalid_time_zone');
      end if;
    exception when others then
      return jsonb_build_object('error', 'invalid_time_zone');
    end;

    v_room := nullif(btrim(coalesce(p_payload->>'room', '')), '');
    if v_room is not null and char_length(v_room) > 240 then
      return jsonb_build_object('error', 'invalid_room');
    end if;

    v_description := nullif(btrim(coalesce(p_payload->>'description', '')), '');
    if v_description is not null and char_length(v_description) > 2000 then
      return jsonb_build_object('error', 'invalid_description');
    end if;

    select row_to_json(sub)::text into v_canonical_text
      from (
        select
          v_description as "description",
          to_char(v_ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "endsAt",
          v_kind as "kind",
          v_room as "room",
          to_char(v_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "startsAt",
          v_subject_id as "subjectId",
          v_time_zone as "timeZone",
          v_title as "title"
      ) sub;

  else
    -- create_flashcard
    v_front := btrim(coalesce(p_payload->>'front', ''));
    v_back := btrim(coalesce(p_payload->>'back', ''));
    if char_length(v_front) < 1 or char_length(v_front) > 2000 then
      return jsonb_build_object('error', 'invalid_flashcard_front');
    end if;
    if char_length(v_back) < 1 or char_length(v_back) > 4000 then
      return jsonb_build_object('error', 'invalid_flashcard_back');
    end if;

    v_formula := nullif(btrim(coalesce(p_payload->>'formula', '')), '');
    if v_formula is not null and char_length(v_formula) > 500 then
      return jsonb_build_object('error', 'invalid_flashcard_formula');
    end if;

    v_note := btrim(coalesce(p_payload->>'note', ''));
    if char_length(v_note) > 4000 then
      return jsonb_build_object('error', 'invalid_flashcard_note');
    end if;

    v_subject_text := nullif(btrim(coalesce(p_payload->>'subjectId', '')), '');
    if v_subject_text is not null then
      if v_subject_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        return jsonb_build_object('error', 'invalid_subject_id');
      end if;
      v_subject_id := v_subject_text::uuid;
      if not exists (
        select 1 from public.subjects where id = v_subject_id and owner_id = v_uid
      ) then
        return jsonb_build_object('error', 'subject_not_found');
      end if;
    else
      v_subject_id := null;
    end if;

    if p_payload ? 'chapterNumber' and jsonb_typeof(p_payload->'chapterNumber') <> 'null' then
      if jsonb_typeof(p_payload->'chapterNumber') <> 'number'
         or (p_payload->>'chapterNumber') !~ '^\d+$' then
        return jsonb_build_object('error', 'invalid_chapter_number');
      end if;
      v_chapter_number := (p_payload->>'chapterNumber')::integer;
      if v_chapter_number < 1 or v_chapter_number > 999 then
        return jsonb_build_object('error', 'invalid_chapter_number');
      end if;
    else
      v_chapter_number := null;
    end if;

    if p_payload ? 'tags' and jsonb_typeof(p_payload->'tags') <> 'null' then
      if jsonb_typeof(p_payload->'tags') <> 'array' then
        return jsonb_build_object('error', 'invalid_flashcard_tags');
      end if;
      if exists (
        select 1 from jsonb_array_elements(p_payload->'tags') as e(val)
        where jsonb_typeof(e.val) <> 'string'
      ) then
        return jsonb_build_object('error', 'invalid_flashcard_tags');
      end if;
      select coalesce(array_agg(btrim(val)), array[]::text[])
        into v_tags
        from jsonb_array_elements_text(p_payload->'tags') as val;
      if coalesce(array_length(v_tags, 1), 0) = 0 then
        v_tags := array['Active Recall']::text[];
      end if;
    else
      v_tags := array['Active Recall']::text[];
    end if;

    if not public.flashcard_tags_valid(v_tags) then
      return jsonb_build_object('error', 'invalid_flashcard_tags');
    end if;

    select row_to_json(sub)::text into v_canonical_text
      from (
        select
          v_back as "back",
          v_chapter_number as "chapterNumber",
          v_formula as "formula",
          v_front as "front",
          v_note as "note",
          v_subject_id as "subjectId",
          v_tags as "tags"
      ) sub;
  end if;

  v_canonical_json := v_canonical_text::jsonb;
  v_payload_sha := encode(sha256(convert_to(v_canonical_text, 'UTF8')), 'hex');

  -- Check existing proposal for idempotent client_request_id before enforcing pending cap.
  select * into v_row
    from public.ai_action_proposals
   where owner_id = v_uid
     and client_request_id = v_req_id;

  if found then
    if v_row.action_kind = p_action_kind and v_row.payload_sha256 = v_payload_sha then
      return jsonb_build_object(
        'proposalId', v_row.id,
        'actionKind', v_row.action_kind,
        'status', case when v_row.status = 'pending' and v_row.expires_at <= v_now then 'expired' else v_row.status end,
        'summary', v_row.summary,
        'payload', v_row.payload,
        'payloadSha256', v_row.payload_sha256,
        'clientRequestId', v_row.client_request_id,
        'resultEntityType', v_row.result_entity_type,
        'resultEntityId', v_row.result_entity_id,
        'expiresAt', to_char(v_row.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt', to_char(v_row.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'reused', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  -- Expire stale pending rows for this user and enforce bounded pending queue size.
  update public.ai_action_proposals
     set status = 'expired'
   where owner_id = v_uid
     and status = 'pending'
     and expires_at <= v_now;

  select count(*)::integer into v_pending_count
    from public.ai_action_proposals
   where owner_id = v_uid
     and status = 'pending';

  if v_pending_count >= 50 then
    return jsonb_build_object('error', 'too_many_pending_proposals');
  end if;

  insert into public.ai_action_proposals (
    owner_id, action_kind, payload, payload_sha256, summary, client_request_id, expires_at
  )
  values (
    v_uid, p_action_kind, v_canonical_json, v_payload_sha, v_summary, v_req_id, v_now + interval '15 minutes'
  )
  on conflict (owner_id, client_request_id) do nothing
  returning * into v_row;

  if not found then
    select * into v_row
      from public.ai_action_proposals
     where owner_id = v_uid
       and client_request_id = v_req_id;
    if v_row.action_kind = p_action_kind and v_row.payload_sha256 = v_payload_sha then
      return jsonb_build_object(
        'proposalId', v_row.id,
        'actionKind', v_row.action_kind,
        'status', v_row.status,
        'summary', v_row.summary,
        'payload', v_row.payload,
        'payloadSha256', v_row.payload_sha256,
        'clientRequestId', v_row.client_request_id,
        'resultEntityType', v_row.result_entity_type,
        'resultEntityId', v_row.result_entity_id,
        'expiresAt', to_char(v_row.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt', to_char(v_row.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'reused', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  return jsonb_build_object(
    'proposalId', v_row.id,
    'actionKind', v_row.action_kind,
    'status', v_row.status,
    'summary', v_row.summary,
    'payload', v_row.payload,
    'payloadSha256', v_row.payload_sha256,
    'clientRequestId', v_row.client_request_id,
    'resultEntityType', v_row.result_entity_type,
    'resultEntityId', v_row.result_entity_id,
    'expiresAt', to_char(v_row.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(v_row.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reused', false
  );
end;
$$;

revoke all on function public.create_ai_action_proposal(text, jsonb, text, text) from public, anon, service_role;
grant execute on function public.create_ai_action_proposal(text, jsonb, text, text) to authenticated;

create function public.list_ai_action_proposals(p_limit integer default 20)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := statement_timestamp();
  v_items jsonb;
begin
  if v_uid is null then
    return null;
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    return jsonb_build_object('error', 'invalid_limit');
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'proposalId', sub.id,
        'actionKind', sub.action_kind,
        'status', case when sub.status = 'pending' and sub.expires_at <= v_now then 'expired' else sub.status end,
        'summary', sub.summary,
        'payload', sub.payload,
        'payloadSha256', sub.payload_sha256,
        'clientRequestId', sub.client_request_id,
        'resultEntityType', sub.result_entity_type,
        'resultEntityId', sub.result_entity_id,
        'expiresAt', to_char(sub.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt', to_char(sub.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'confirmedAt', case when sub.confirmed_at is not null then to_char(sub.confirmed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') else null end,
        'cancelledAt', case when sub.cancelled_at is not null then to_char(sub.cancelled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') else null end
      )
      order by sub.created_at desc, sub.id desc
    ),
    '[]'::jsonb
  )
    into v_items
    from (
      select *
        from public.ai_action_proposals
       where owner_id = v_uid
       order by created_at desc, id desc
       limit p_limit
    ) sub;

  return jsonb_build_object('items', v_items);
end;
$$;

revoke all on function public.list_ai_action_proposals(integer) from public, anon, service_role;
grant execute on function public.list_ai_action_proposals(integer) to authenticated;

create function public.confirm_ai_action_proposal(
  p_proposal_id uuid,
  p_expected_payload_sha256 text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := statement_timestamp();
  v_prop public.ai_action_proposals;
  v_subject_id uuid;
  v_entity_type text;
  v_entity_id uuid;
  v_tags text[];
begin
  if v_uid is null then
    return null;
  end if;
  if p_proposal_id is null
     or p_expected_payload_sha256 is null
     or p_expected_payload_sha256 !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Lock the proposal row to serialize concurrent confirmation attempts.
  select * into v_prop
    from public.ai_action_proposals
   where id = p_proposal_id
     and owner_id = v_uid
   for update;

  if not found then
    return jsonb_build_object('error', 'proposal_not_found');
  end if;

  if v_prop.payload_sha256 <> p_expected_payload_sha256 then
    return jsonb_build_object('error', 'payload_digest_mismatch');
  end if;

  if v_prop.status = 'confirmed' then
    return jsonb_build_object(
      'status', 'confirmed',
      'alreadyConfirmed', true,
      'proposalId', v_prop.id,
      'actionKind', v_prop.action_kind,
      'entityType', v_prop.result_entity_type,
      'entityId', v_prop.result_entity_id,
      'payloadSha256', v_prop.payload_sha256,
      'confirmedAt', to_char(v_prop.confirmed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  end if;

  if v_prop.status = 'cancelled' then
    return jsonb_build_object('error', 'proposal_cancelled');
  end if;

  if v_prop.status = 'expired' or v_prop.expires_at <= v_now then
    if v_prop.status = 'pending' then
      update public.ai_action_proposals
         set status = 'expired'
       where id = v_prop.id and owner_id = v_uid;
    end if;
    return jsonb_build_object('error', 'proposal_expired');
  end if;

  -- Re-verify subject ownership at commit time in case the subject was deleted after preview.
  if v_prop.payload ? 'subjectId' and jsonb_typeof(v_prop.payload->'subjectId') = 'string' then
    v_subject_id := (v_prop.payload->>'subjectId')::uuid;
    if not exists (
      select 1 from public.subjects where id = v_subject_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'subject_not_found');
    end if;
  else
    v_subject_id := null;
  end if;

  if v_prop.action_kind = 'create_task' then
    insert into public.tasks (owner_id, subject_id, title, due_date, priority, description)
    values (
      v_uid,
      v_subject_id,
      v_prop.payload->>'title',
      (v_prop.payload->>'dueDate')::date,
      v_prop.payload->>'priority',
      v_prop.payload->>'description'
    )
    returning id into v_entity_id;
    v_entity_type := 'task';

  elsif v_prop.action_kind = 'create_session' then
    if v_subject_id is null then
      return jsonb_build_object('error', 'subject_required_for_session');
    end if;
    insert into public.calendar_events (
      owner_id, subject_id, title, kind, starts_at, ends_at, time_zone, room, description
    )
    values (
      v_uid,
      v_subject_id,
      v_prop.payload->>'title',
      v_prop.payload->>'kind',
      (v_prop.payload->>'startsAt')::timestamptz,
      (v_prop.payload->>'endsAt')::timestamptz,
      v_prop.payload->>'timeZone',
      v_prop.payload->>'room',
      v_prop.payload->>'description'
    )
    returning id into v_entity_id;
    v_entity_type := 'calendar_event';

  else
    select coalesce(array_agg(val), array['Active Recall']::text[])
      into v_tags
      from jsonb_array_elements_text(v_prop.payload->'tags') as val;

    insert into public.flashcards (
      owner_id, subject_id, front, back, formula, tags, chapter_number, note
    )
    values (
      v_uid,
      v_subject_id,
      v_prop.payload->>'front',
      v_prop.payload->>'back',
      v_prop.payload->>'formula',
      v_tags,
      case when jsonb_typeof(v_prop.payload->'chapterNumber') = 'number'
           then (v_prop.payload->>'chapterNumber')::integer else null end,
      coalesce(v_prop.payload->>'note', '')
    )
    returning id into v_entity_id;
    v_entity_type := 'flashcard';
  end if;

  update public.ai_action_proposals
     set status = 'confirmed',
         result_entity_type = v_entity_type,
         result_entity_id = v_entity_id,
         confirmed_at = v_now
   where id = v_prop.id
     and owner_id = v_uid;

  return jsonb_build_object(
    'status', 'confirmed',
    'alreadyConfirmed', false,
    'proposalId', v_prop.id,
    'actionKind', v_prop.action_kind,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'payloadSha256', v_prop.payload_sha256,
    'confirmedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function public.confirm_ai_action_proposal(uuid, text) from public, anon, service_role;
grant execute on function public.confirm_ai_action_proposal(uuid, text) to authenticated;

create function public.cancel_ai_action_proposal(p_proposal_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := statement_timestamp();
  v_prop public.ai_action_proposals;
begin
  if v_uid is null then
    return null;
  end if;
  if p_proposal_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_prop
    from public.ai_action_proposals
   where id = p_proposal_id
     and owner_id = v_uid
   for update;

  if not found then
    return jsonb_build_object('error', 'proposal_not_found');
  end if;

  if v_prop.status = 'confirmed' then
    return jsonb_build_object('error', 'proposal_already_confirmed');
  end if;

  if v_prop.status = 'cancelled' then
    return jsonb_build_object(
      'status', 'cancelled',
      'alreadyCancelled', true,
      'proposalId', v_prop.id
    );
  end if;

  if v_prop.status = 'expired' or v_prop.expires_at <= v_now then
    if v_prop.status = 'pending' then
      update public.ai_action_proposals
         set status = 'expired'
       where id = v_prop.id and owner_id = v_uid;
    end if;
    return jsonb_build_object('error', 'proposal_expired');
  end if;

  update public.ai_action_proposals
     set status = 'cancelled',
         cancelled_at = v_now
   where id = v_prop.id
     and owner_id = v_uid;

  return jsonb_build_object(
    'status', 'cancelled',
    'alreadyCancelled', false,
    'proposalId', v_prop.id,
    'cancelledAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function public.cancel_ai_action_proposal(uuid) from public, anon, service_role;
grant execute on function public.cancel_ai_action_proposal(uuid) to authenticated;
