-- Sprint 4 (T4.8 / F01, F49, F52): Real Confirmable Workspace Workflows
-- Adds end-to-end confirmable proposals for:
--   - refine_task (updates an existing owner task with targetTaskId ownership re-check at commit)
--   - decompose_task (inserts 1..8 validated child tasks atomically, every child requiring explicit dueDate)
--   - create_exam (inserts calendar_events with kind = 'exam' unconditionally)
-- Explicitly locks unsupported operations (e.g. revision_plan / workspace.revision_plan) with operation_disabled.
-- Preserves 100% of create_task, create_session, create_flashcard, live_account_actor(), and T1.9 kill switches.

alter table public.ai_action_proposals
  drop constraint if exists ai_action_proposals_kind_valid;

alter table public.ai_action_proposals
  add constraint ai_action_proposals_kind_valid check (
    action_kind in (
      'create_task',
      'refine_task',
      'decompose_task',
      'create_session',
      'create_exam',
      'create_flashcard'
    )
  );

create or replace function course_ai._create_ai_action_proposal_impl(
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
  v_target_task_id uuid;
  v_target_task_text text;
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
  v_sub jsonb;
  v_sub_title text;
  v_sub_due_text text;
  v_sub_due date;
  v_sub_priority text;
  v_sub_desc text;
  v_sub_subj_text text;
  v_sub_subj_id uuid;
  v_sub_canon_arr jsonb := '[]'::jsonb;
  v_sub_row_text text;
  v_row public.ai_action_proposals;
begin
  if v_uid is null then
    return null;
  end if;

  if p_action_kind in ('revision_plan', 'workspace.revision_plan', 'create_revision_plan') then
    return jsonb_build_object('error', 'operation_disabled');
  end if;

  if p_action_kind is null or p_action_kind not in (
    'create_task', 'refine_task', 'decompose_task', 'create_session', 'create_exam', 'create_flashcard'
  ) then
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

  elsif p_action_kind = 'refine_task' then
    v_target_task_text := nullif(btrim(coalesce(p_payload->>'targetTaskId', '')), '');
    if v_target_task_text is null
       or v_target_task_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'invalid_target_task_id');
    end if;
    v_target_task_id := v_target_task_text::uuid;
    if not exists (
      select 1 from public.tasks where id = v_target_task_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'task_not_found');
    end if;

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
          v_target_task_id as "targetTaskId",
          v_title as "title"
      ) sub;

  elsif p_action_kind = 'decompose_task' then
    v_target_task_text := nullif(btrim(coalesce(p_payload->>'parentTaskId', '')), '');
    if v_target_task_text is null
       or v_target_task_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'invalid_parent_task_id');
    end if;
    v_target_task_id := v_target_task_text::uuid;
    if not exists (
      select 1 from public.tasks where id = v_target_task_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'task_not_found');
    end if;

    if not (p_payload ? 'subtasks')
       or jsonb_typeof(p_payload->'subtasks') <> 'array'
       or jsonb_array_length(p_payload->'subtasks') not between 1 and 8 then
      return jsonb_build_object('error', 'invalid_subtasks');
    end if;

    v_sub_canon_arr := '[]'::jsonb;
    for v_sub in select value from jsonb_array_elements(p_payload->'subtasks') loop
      if jsonb_typeof(v_sub) <> 'object' then
        return jsonb_build_object('error', 'invalid_subtasks');
      end if;
      v_sub_title := btrim(coalesce(v_sub->>'title', ''));
      if char_length(v_sub_title) < 1 or char_length(v_sub_title) > 240 then
        return jsonb_build_object('error', 'invalid_task_title');
      end if;

      v_sub_due_text := btrim(coalesce(v_sub->>'dueDate', ''));
      if v_sub_due_text !~ '^\d{4}-\d{2}-\d{2}$' then
        return jsonb_build_object('error', 'invalid_due_date');
      end if;
      begin
        v_sub_due := v_sub_due_text::date;
      exception when others then
        return jsonb_build_object('error', 'invalid_due_date');
      end;
      if to_char(v_sub_due, 'YYYY-MM-DD') <> v_sub_due_text
         or v_sub_due < date '2000-01-01'
         or v_sub_due > date '2100-12-31' then
        return jsonb_build_object('error', 'invalid_due_date');
      end if;

      v_sub_priority := coalesce(v_sub->>'priority', 'medium');
      if v_sub_priority not in ('high', 'medium', 'low') then
        return jsonb_build_object('error', 'invalid_priority');
      end if;

      v_sub_desc := nullif(btrim(coalesce(v_sub->>'description', '')), '');
      if v_sub_desc is not null and char_length(v_sub_desc) > 2000 then
        return jsonb_build_object('error', 'invalid_description');
      end if;

      v_sub_subj_text := nullif(btrim(coalesce(v_sub->>'subjectId', '')), '');
      if v_sub_subj_text is not null then
        if v_sub_subj_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
          return jsonb_build_object('error', 'invalid_subject_id');
        end if;
        v_sub_subj_id := v_sub_subj_text::uuid;
        if not exists (
          select 1 from public.subjects where id = v_sub_subj_id and owner_id = v_uid
        ) then
          return jsonb_build_object('error', 'subject_not_found');
        end if;
      else
        v_sub_subj_id := null;
      end if;

      select row_to_json(s)::text into v_sub_row_text
        from (
          select
            v_sub_desc as "description",
            v_sub_due_text as "dueDate",
            v_sub_priority as "priority",
            v_sub_subj_id as "subjectId",
            v_sub_title as "title"
        ) s;
      v_sub_canon_arr := v_sub_canon_arr || jsonb_build_array(v_sub_row_text::jsonb);
    end loop;

    -- Build exact RFC 8259 sorted-key JSON string matching TypeScript canonicalSnapshotJson
    select '{"parentTaskId":' || to_json(v_target_task_id)::text || ',"subtasks":' ||
           (
             select '[' || string_agg(
               (
                 select row_to_json(s)::text
                   from (
                     select
                       elem->>'description' as "description",
                       elem->>'dueDate' as "dueDate",
                       elem->>'priority' as "priority",
                       nullif(elem->>'subjectId', '')::uuid as "subjectId",
                       elem->>'title' as "title"
                   ) s
               ),
               ',' order by ord
             ) || ']'
             from jsonb_array_elements(v_sub_canon_arr) with ordinality as t(elem, ord)
           ) || '}'
      into v_canonical_text;

  elsif p_action_kind in ('create_session', 'create_exam') then
    v_title := btrim(coalesce(p_payload->>'title', ''));
    if char_length(v_title) < 1 or char_length(v_title) > 240 then
      return jsonb_build_object('error', 'invalid_session_title');
    end if;

    if p_action_kind = 'create_exam' then
      v_kind := 'exam';
      if p_payload ? 'kind' and coalesce(p_payload->>'kind', 'exam') <> 'exam' then
        return jsonb_build_object('error', 'invalid_session_kind');
      end if;
    else
      v_kind := coalesce(p_payload->>'kind', 'revision');
      if v_kind not in ('revision', 'university', 'exam') then
        return jsonb_build_object('error', 'invalid_session_kind');
      end if;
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

  update public.ai_action_proposals
     set status = 'expired'
   where owner_id = v_uid
     and status = 'pending'
     and expires_at <= v_now;

  select count(*)::integer into v_pending_count
    from public.ai_action_proposals
   where owner_id = v_uid
     and status = 'pending'
     and expires_at > v_now;

  if v_pending_count >= 25 then
    return jsonb_build_object('error', 'too_many_pending_proposals');
  end if;

  insert into public.ai_action_proposals (
    owner_id,
    action_kind,
    status,
    payload,
    payload_sha256,
    summary,
    client_request_id,
    expires_at
  )
  values (
    v_uid,
    p_action_kind,
    'pending',
    v_canonical_json,
    v_payload_sha,
    v_summary,
    v_req_id,
    v_now + interval '15 minutes'
  )
  returning * into v_row;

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

revoke all on function course_ai._create_ai_action_proposal_impl(text, jsonb, text, text)
  from public, anon, authenticated, service_role;

create or replace function course_ai._confirm_ai_action_proposal_impl(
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
  v_target_task_id uuid;
  v_entity_type text;
  v_entity_id uuid;
  v_tags text[];
  v_sub jsonb;
  v_sub_subj_id uuid;
  v_child_id uuid;
  v_created_ids uuid[] := array[]::uuid[];
begin
  if v_uid is null then
    return null;
  end if;
  if p_proposal_id is null
     or p_expected_payload_sha256 is null
     or p_expected_payload_sha256 !~ '^[0-9a-f]{64}$' then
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

  elsif v_prop.action_kind = 'refine_task' then
    v_target_task_id := (v_prop.payload->>'targetTaskId')::uuid;
    update public.tasks
       set title = v_prop.payload->>'title',
           due_date = (v_prop.payload->>'dueDate')::date,
           priority = v_prop.payload->>'priority',
           description = v_prop.payload->>'description',
           subject_id = v_subject_id
     where id = v_target_task_id
       and owner_id = v_uid
     returning id into v_entity_id;
    if not found then
      return jsonb_build_object('error', 'task_not_found');
    end if;
    v_entity_type := 'task';

  elsif v_prop.action_kind = 'decompose_task' then
    v_target_task_id := (v_prop.payload->>'parentTaskId')::uuid;
    if not exists (
      select 1 from public.tasks where id = v_target_task_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'task_not_found');
    end if;

    -- S4-F1: Pre-validate ALL subtask subject ownerships BEFORE inserting any child row
    -- so a failure on subtask #k never leaves orphaned partial inserts from subtasks 1..k-1.
    for v_sub in select value from jsonb_array_elements(v_prop.payload->'subtasks') loop
      if v_sub ? 'subjectId' and jsonb_typeof(v_sub->'subjectId') = 'string' then
        v_sub_subj_id := (v_sub->>'subjectId')::uuid;
        if not exists (
          select 1 from public.subjects where id = v_sub_subj_id and owner_id = v_uid
        ) then
          return jsonb_build_object('error', 'subject_not_found');
        end if;
      end if;
    end loop;

    for v_sub in select value from jsonb_array_elements(v_prop.payload->'subtasks') loop
      if v_sub ? 'subjectId' and jsonb_typeof(v_sub->'subjectId') = 'string' then
        v_sub_subj_id := (v_sub->>'subjectId')::uuid;
      else
        v_sub_subj_id := null;
      end if;

      insert into public.tasks (owner_id, subject_id, title, due_date, priority, description)
      values (
        v_uid,
        v_sub_subj_id,
        v_sub->>'title',
        (v_sub->>'dueDate')::date,
        v_sub->>'priority',
        v_sub->>'description'
      )
      returning id into v_child_id;
      v_created_ids := array_append(v_created_ids, v_child_id);
    end loop;

    v_entity_type := 'task';
    v_entity_id := v_target_task_id;

  elsif v_prop.action_kind in ('create_session', 'create_exam') then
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
      case when v_prop.action_kind = 'create_exam' then 'exam' else v_prop.payload->>'kind' end,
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
      case when v_prop.payload ? 'chapterNumber' and jsonb_typeof(v_prop.payload->'chapterNumber') = 'number'
           then (v_prop.payload->>'chapterNumber')::integer
           else null end,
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
     and owner_id = v_uid
     and status = 'pending';

  return jsonb_build_object(
    'status', 'confirmed',
    'alreadyConfirmed', false,
    'proposalId', v_prop.id,
    'actionKind', v_prop.action_kind,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'createdTaskIds', case when v_prop.action_kind = 'decompose_task' then to_jsonb(v_created_ids) else null end,
    'payloadSha256', v_prop.payload_sha256,
    'confirmedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function course_ai._confirm_ai_action_proposal_impl(uuid, text)
  from public, anon, authenticated, service_role;
