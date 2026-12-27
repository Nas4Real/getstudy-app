-- Proactive Contextual Study Coach (PR #6, Stage 1 — v3.1 Hardened Specification)
--
-- Security & Concurrency Invariants:
-- 1. Server-issued offer ledger in internal `course_ai.proactive_coach_offers` (FORCE RLS, REVOKE ALL).
--    Issued ONLY via `service_role`-only `public.course_ai_issue_proactive_offer` which independently
--    verifies live `auth.sessions` + verified MFA `aal2` (both session.aal and JWT aal) + kill switches.
-- 2. `public.accept_proactive_coach_offer(p_offer_id, p_include_attachment)` accepts ZERO payload,
--    action-kind, buffer, or document-ID arguments; verifies canonical `offer_digest_sha256` at the
--    mutation boundary under `course_ai.live_account_actor()`.
-- 3. Immutable `receipt_json` persisted atomically enables post-expiry lost-response recovery for
--    already-accepted offers while strictly forbidding new mutations after `expires_at`.
-- 4. Owner-scoped 64-bit `pg_advisory_xact_lock` trigger on `public.calendar_events` serializes
--    calendar writes per owner (manual overlaps stay allowed; proactive bookings never overlap
--    committed events + fixed 15-min buffer at acceptance).
-- 5. Deterministic lock hierarchy: offer lock -> offer row FOR UPDATE -> cal:<uid> (or tasks FOR UPDATE)
--    -> post-lock revalidation -> documents FOR SHARE -> storage.objects FOR SHARE.
-- 6. Reuses existing `public.ai_action_proposals_owner_pending_idx` (zero redundant index).
-- 7. Scheduled retention wired into `security_internal.prune_expired_telemetry_step` (ordinal 7).
-- 8. Disabling suggestions and dismissing offers remain exempt from the global AI kill switch.

-- ============================================================================
-- 1. Owner-scoped calendar serialization trigger
-- ============================================================================

create or replace function course_ai.serialize_owner_calendar_write_tg()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.owner_id is not null then
    perform pg_advisory_xact_lock(
      pg_catalog.hashtextextended('cal:' || new.owner_id::text, 7151601)
    );
  end if;
  return new;
end;
$$;

revoke all on function course_ai.serialize_owner_calendar_write_tg()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_calendar_events_serialize_owner_write on public.calendar_events;
create trigger trg_calendar_events_serialize_owner_write
  before insert or update of starts_at, ends_at
  on public.calendar_events
  for each row
  execute function course_ai.serialize_owner_calendar_write_tg();

-- ============================================================================
-- 2. Data-minimized account-scoped coach tables (internal course_ai schema)
-- ============================================================================

create table if not exists course_ai.proactive_coach_preferences (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default true,
  quiet_until timestamptz,
  dismissals_24h_count integer not null default 0 check (dismissals_24h_count >= 0),
  dismissals_window_started_at timestamptz,
  last_offer_at timestamptz,
  last_navigation_offer_id uuid,
  last_navigation_situation_kind text check (
    last_navigation_situation_kind is null
    or last_navigation_situation_kind in (
      'pause_and_resume',
      'casual_exam_mention',
      'forgetting_material',
      'assignment_overwhelm',
      'falling_behind'
    )
  ),
  last_navigation_dismissed boolean not null default false,
  updated_at timestamptz not null default clock_timestamp()
);

alter table course_ai.proactive_coach_preferences enable row level security;
alter table course_ai.proactive_coach_preferences force row level security;
revoke all on table course_ai.proactive_coach_preferences
  from public, anon, authenticated, service_role;

create table if not exists course_ai.proactive_coach_kind_cooldowns (
  owner_id uuid not null references auth.users(id) on delete cascade,
  situation_kind text not null check (
    situation_kind in (
      'pause_and_resume',
      'casual_exam_mention',
      'forgetting_material',
      'assignment_overwhelm',
      'falling_behind'
    )
  ),
  dismissed_until timestamptz not null,
  primary key (owner_id, situation_kind)
);

alter table course_ai.proactive_coach_kind_cooldowns enable row level security;
alter table course_ai.proactive_coach_kind_cooldowns force row level security;
revoke all on table course_ai.proactive_coach_kind_cooldowns
  from public, anon, authenticated, service_role;

create table if not exists course_ai.proactive_coach_offers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  situation_kind text not null check (
    situation_kind in (
      'pause_and_resume',
      'casual_exam_mention',
      'forgetting_material',
      'assignment_overwhelm',
      'falling_behind'
    )
  ),
  coach_action_kind text not null check (
    coach_action_kind in (
      'create_session',
      'create_exam',
      'add_task_subtasks',
      'create_task_with_subtasks',
      'create_subject'
    )
  ),
  summary text not null check (char_length(btrim(summary)) between 1 and 200),
  payload_json jsonb not null,
  buffer_minutes integer not null default 15 check (buffer_minutes = 15),
  attach_document_id uuid,
  attach_storage_object_id uuid,
  attach_storage_version text,
  offer_digest_sha256 text not null check (offer_digest_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'issued' check (
    status in ('issued', 'accepted', 'dismissed', 'expired', 'conflicted')
  ),
  replacement_depth smallint not null default 0 check (replacement_depth between 0 and 2),
  replaces_offer_id uuid references course_ai.proactive_coach_offers(id) on delete set null,
  replaced_by_offer_id uuid references course_ai.proactive_coach_offers(id) on delete set null,
  receipt_json jsonb,
  issued_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  dismissed_at timestamptz,
  constraint proactive_coach_offers_expiry_valid check (
    isfinite(expires_at) and expires_at > issued_at
  ),
  constraint proactive_coach_offers_dismissed_at_valid check (
    status <> 'dismissed' or dismissed_at is not null
  ),
  constraint proactive_coach_offers_accepted_at_valid check (
    status <> 'accepted' or accepted_at is not null
  ),
  constraint proactive_coach_offers_attach_triplet check (
    (attach_document_id is null and attach_storage_object_id is null and attach_storage_version is null)
    or (attach_document_id is not null and attach_storage_object_id is not null and attach_storage_version is not null)
  )
);

create index if not exists proactive_coach_offers_owner_status_idx
  on course_ai.proactive_coach_offers (owner_id, status, expires_at);

create index if not exists proactive_coach_offers_prune_ephemeral_idx
  on course_ai.proactive_coach_offers (expires_at)
  where status in ('issued', 'expired', 'conflicted');

create index if not exists proactive_coach_offers_prune_dismissed_idx
  on course_ai.proactive_coach_offers (dismissed_at)
  where status = 'dismissed';

create index if not exists proactive_coach_offers_prune_accepted_idx
  on course_ai.proactive_coach_offers (accepted_at)
  where status = 'accepted';

alter table course_ai.proactive_coach_offers enable row level security;
alter table course_ai.proactive_coach_offers force row level security;
revoke all on table course_ai.proactive_coach_offers
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 3. Internal shared verification & canonical digest helpers
-- ============================================================================

create or replace function course_ai.verify_service_actor_session(
  p_owner_id uuid,
  p_session_id uuid,
  p_jwt_aal text
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_session_aal text;
  v_has_verified_mfa boolean;
begin
  if p_owner_id is null or p_session_id is null then
    return false;
  end if;

  select coalesce(s.aal::text, '')
    into v_session_aal
    from auth.sessions s
    join auth.users u on u.id = s.user_id
   where s.id = p_session_id
     and s.user_id = p_owner_id
     and (s.not_after is null or s.not_after > statement_timestamp())
     and u.is_anonymous is false
     and u.deleted_at is null
     and (u.banned_until is null or u.banned_until <= statement_timestamp());

  if not found then
    return false;
  end if;

  select exists (
    select 1
      from auth.mfa_factors f
     where f.user_id = p_owner_id
       and f.status::text = 'verified'
  ) into v_has_verified_mfa;

  if v_has_verified_mfa then
    if coalesce(p_jwt_aal, '') <> 'aal2' or v_session_aal <> 'aal2' then
      return false;
    end if;
  end if;

  return true;
end;
$$;

revoke all on function course_ai.verify_service_actor_session(uuid, uuid, text)
  from public, anon, authenticated, service_role;

create or replace function course_ai.compute_proactive_offer_digest(
  p_owner_id uuid,
  p_situation_kind text,
  p_coach_action_kind text,
  p_summary text,
  p_payload_json jsonb,
  p_buffer_minutes integer,
  p_attach_document_id uuid,
  p_attach_storage_object_id uuid,
  p_attach_storage_version text,
  p_expires_at timestamptz
) returns text
language sql
immutable
set search_path = ''
as $$
  select encode(
    extensions.digest(
      convert_to(
        concat_ws(
          '|',
          'proactive-offer-v3',
          p_owner_id::text,
          p_situation_kind,
          p_coach_action_kind,
          p_summary,
          p_payload_json::text,
          p_buffer_minutes::text,
          coalesce(p_attach_document_id::text, ''),
          coalesce(p_attach_storage_object_id::text, ''),
          coalesce(p_attach_storage_version, ''),
          to_char(p_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        ),
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  );
$$;

revoke all on function course_ai.compute_proactive_offer_digest(
  uuid, text, text, text, jsonb, integer, uuid, uuid, text, timestamptz
) from public, anon, authenticated, service_role;

-- Internal atomic governor check helper (must be called under coach_gov:<owner> lock)
create or replace function course_ai._check_proactive_governor_locked(
  p_owner_id uuid,
  p_situation_kind text,
  p_is_replacement boolean
) returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_pref course_ai.proactive_coach_preferences%rowtype;
  v_now timestamptz := clock_timestamp();
  v_pending_count integer := 0;
begin
  select * into v_pref
    from course_ai.proactive_coach_preferences
   where owner_id = p_owner_id;

  if found then
    if v_pref.enabled is false then
      return 'disabled';
    end if;
    if v_pref.quiet_until is not null and v_pref.quiet_until > v_now then
      return 'quiet_mode';
    end if;
    if not p_is_replacement and v_pref.last_offer_at is not null
       and v_pref.last_offer_at > v_now - interval '90 seconds' then
      return 'pacing_cooldown';
    end if;
  end if;

  if not p_is_replacement then
    if exists (
      select 1
        from course_ai.proactive_coach_kind_cooldowns k
       where k.owner_id = p_owner_id
         and k.situation_kind = p_situation_kind
         and k.dismissed_until > v_now
    ) then
      return 'kind_cooldown';
    end if;

    -- Reuses existing public.ai_action_proposals_owner_pending_idx (status = 'pending', expires_at)
    select count(*) into v_pending_count
      from public.ai_action_proposals p
     where p.owner_id = p_owner_id
       and p.status = 'pending'
       and p.expires_at > v_now;

    if v_pending_count >= 3 then
      return 'pending_proposals_saturated';
    end if;
  end if;

  return null;
end;
$$;

revoke all on function course_ai._check_proactive_governor_locked(uuid, text, boolean)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 4. Server-only issuance & navigation claim RPCs (service_role ONLY)
-- ============================================================================

create or replace function course_ai.issue_proactive_offer(
  p_owner_id uuid,
  p_session_id uuid,
  p_jwt_aal text,
  p_situation_kind text,
  p_coach_action_kind text,
  p_summary text,
  p_payload jsonb,
  p_attach_document_id uuid default null,
  p_replaces_offer_id uuid default null
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
declare
  v_block text;
  v_suppress text;
  v_now timestamptz := clock_timestamp();
  v_expires_at timestamptz := date_trunc('second', v_now + interval '15 minutes');
  v_summary text := btrim(coalesce(p_summary, ''));
  v_depth smallint := 0;
  v_prev course_ai.proactive_coach_offers%rowtype;
  v_norm_payload jsonb;
  v_subject_id uuid;
  v_title text;
  v_kind text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_time_zone text;
  v_room text;
  v_description text;
  v_parent_task_id uuid;
  v_due_date date;
  v_priority text;
  v_steps_norm jsonb;
  v_step_elem jsonb;
  v_step_text text;
  v_steps_arr text[] := '{}';
  v_subj_name text;
  v_subj_color text;
  v_subj_coeff numeric;
  v_subj_prof text;
  v_att_doc_id uuid := null;
  v_att_obj_id uuid := null;
  v_att_ver text := null;
  v_att_file_name text := null;
  v_digest text;
  v_offer_id uuid;
begin
  -- 1. Independent live session + MFA aal2 verification + kill switch
  if not course_ai.verify_service_actor_session(p_owner_id, p_session_id, p_jwt_aal) then
    return jsonb_build_object('status', 'denied', 'error', 'session_assurance_failed');
  end if;

  v_block := course_ai.is_ai_action_blocked(p_owner_id);
  if v_block is not null then
    return jsonb_build_object('status', 'denied', 'error', v_block);
  end if;

  -- 2. Validate closed enums & summary
  if p_situation_kind not in (
    'pause_and_resume', 'casual_exam_mention', 'forgetting_material',
    'assignment_overwhelm', 'falling_behind'
  ) then
    return jsonb_build_object('status', 'invalid', 'error', 'invalid_situation_kind');
  end if;

  if p_coach_action_kind not in (
    'create_session', 'create_exam', 'add_task_subtasks',
    'create_task_with_subtasks', 'create_subject'
  ) then
    return jsonb_build_object('status', 'invalid', 'error', 'invalid_coach_action_kind');
  end if;

  if char_length(v_summary) < 1 or char_length(v_summary) > 200 or v_summary ~ E'[\\x00-\\x1f\\x7f]' then
    return jsonb_build_object('status', 'invalid', 'error', 'invalid_summary');
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('status', 'invalid', 'error', 'invalid_payload');
  end if;

  -- 3. Serialize per-owner governor state & check suppression atomically
  perform pg_advisory_xact_lock(
    pg_catalog.hashtextextended('coach_gov:' || p_owner_id::text, 7151603)
  );

  v_suppress := course_ai._check_proactive_governor_locked(
    p_owner_id,
    p_situation_kind,
    p_replaces_offer_id is not null
  );
  if v_suppress is not null then
    return jsonb_build_object('status', 'suppressed', 'reason', v_suppress);
  end if;

  -- 4. Validate bounded conflict-recovery replacement chain (max depth 2)
  if p_replaces_offer_id is not null then
    select * into v_prev
      from course_ai.proactive_coach_offers
     where id = p_replaces_offer_id
       and owner_id = p_owner_id
     for update;

    if not found then
      return jsonb_build_object('status', 'invalid', 'error', 'replaced_offer_not_found');
    end if;
    if v_prev.status <> 'conflicted'
       or v_prev.replaced_by_offer_id is not null
       or v_prev.expires_at <= v_now then
      return jsonb_build_object('status', 'suppressed', 'reason', 'replacement_not_eligible');
    end if;
    if v_prev.replacement_depth >= 2 then
      return jsonb_build_object('status', 'suppressed', 'reason', 'replacement_depth_exceeded');
    end if;
    v_depth := v_prev.replacement_depth + 1;
  end if;

  -- 5. Strict per-kind payload validation & canonical normalization
  if p_coach_action_kind in ('create_session', 'create_exam') then
    begin
      v_subject_id := nullif(btrim(coalesce(p_payload->>'subjectId', '')), '')::uuid;
    exception when invalid_text_representation then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_subject_id');
    end;
    if v_subject_id is null or not exists (
      select 1 from public.subjects s where s.id = v_subject_id and s.owner_id = p_owner_id
    ) then
      return jsonb_build_object('status', 'invalid', 'error', 'subject_not_found');
    end if;

    v_title := btrim(coalesce(p_payload->>'title', ''));
    if char_length(v_title) < 1 or char_length(v_title) > 240 or v_title ~ E'[\\x00-\\x1f\\x7f]' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_title');
    end if;

    v_kind := case
      when p_coach_action_kind = 'create_exam' then 'exam'
      else coalesce(nullif(btrim(p_payload->>'kind'), ''), 'revision')
    end;
    if v_kind not in ('revision', 'university', 'exam') then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_session_kind');
    end if;
    if p_coach_action_kind = 'create_exam' and v_kind <> 'exam' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_session_kind');
    end if;

    begin
      v_starts_at := date_trunc('second', (p_payload->>'startsAt')::timestamptz);
      v_ends_at := date_trunc('second', (p_payload->>'endsAt')::timestamptz);
    exception when others then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_session_times');
    end;
    if v_starts_at is null or v_ends_at is null or not isfinite(v_starts_at) or not isfinite(v_ends_at)
       or v_ends_at <= v_starts_at
       or (v_ends_at - v_starts_at) < interval '5 minutes'
       or (v_ends_at - v_starts_at) > interval '24 hours' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_session_times');
    end if;

    v_time_zone := btrim(coalesce(p_payload->>'timeZone', 'UTC'));
    if v_time_zone !~ '^[A-Za-z][A-Za-z0-9_/+-]{0,63}$' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_time_zone');
    end if;
    begin
      if timezone(v_time_zone, v_starts_at) is null then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_time_zone');
      end if;
    exception when others then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_time_zone');
    end;

    v_room := nullif(btrim(coalesce(p_payload->>'room', '')), '');
    if v_room is not null and (char_length(v_room) > 240 or v_room ~ E'[\\x00-\\x1f\\x7f]') then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_room');
    end if;
    v_description := nullif(btrim(coalesce(p_payload->>'description', '')), '');
    if v_description is not null and char_length(v_description) > 2000 then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_description');
    end if;

    v_norm_payload := jsonb_build_object(
      'subjectId', v_subject_id,
      'title', v_title,
      'kind', v_kind,
      'startsAt', to_char(v_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'endsAt', to_char(v_ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'timeZone', v_time_zone,
      'room', v_room,
      'description', v_description
    );

    -- Resolve authoritative storage object + version for optional subject-compatible PDF attachment
    if p_attach_document_id is not null then
      select d.id, o.id, o.version, d.file_name
        into v_att_doc_id, v_att_obj_id, v_att_ver, v_att_file_name
        from public.documents d
        join storage.objects o
          on o.bucket_id = 'study-documents'
         and o.name = d.storage_path
         and o.archived_at is null
         and o.is_delete_marker is false
       where d.id = p_attach_document_id
         and d.owner_id = p_owner_id
         and d.subject_id = v_subject_id
         and course_ai.workspace_visible(d.storage_path);
      if not found or v_att_ver is null then
        v_att_doc_id := null;
        v_att_obj_id := null;
        v_att_ver := null;
        v_att_file_name := null;
      end if;
    end if;

  elsif p_coach_action_kind = 'add_task_subtasks' then
    begin
      v_parent_task_id := nullif(btrim(coalesce(p_payload->>'parentTaskId', '')), '')::uuid;
    exception when invalid_text_representation then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_parent_task_id');
    end;
    if v_parent_task_id is null or not exists (
      select 1 from public.tasks t
       where t.id = v_parent_task_id
         and t.owner_id = p_owner_id
         and t.completed is false
    ) then
      return jsonb_build_object('status', 'invalid', 'error', 'target_task_unavailable');
    end if;

    if jsonb_typeof(p_payload->'steps') <> 'array'
       or jsonb_array_length(p_payload->'steps') not between 1 and 6 then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
    end if;
    for v_step_elem in select value from jsonb_array_elements(p_payload->'steps') loop
      if jsonb_typeof(v_step_elem) <> 'string' then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
      end if;
      v_step_text := btrim(v_step_elem #>> '{}');
      if char_length(v_step_text) < 1 or char_length(v_step_text) > 500 or v_step_text ~ E'[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]' then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
      end if;
      v_steps_arr := array_append(v_steps_arr, v_step_text);
    end loop;
    v_steps_norm := to_jsonb(v_steps_arr);

    v_norm_payload := jsonb_build_object(
      'parentTaskId', v_parent_task_id,
      'steps', v_steps_norm
    );

  elsif p_coach_action_kind = 'create_task_with_subtasks' then
    v_title := btrim(coalesce(p_payload->>'title', ''));
    if char_length(v_title) < 1 or char_length(v_title) > 240 or v_title ~ E'[\\x00-\\x1f\\x7f]' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_title');
    end if;
    begin
      v_due_date := (p_payload->>'dueDate')::date;
    exception when others then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_due_date');
    end;
    if v_due_date is null or v_due_date < date '2000-01-01' or v_due_date > date '2100-12-31' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_due_date');
    end if;

    v_priority := coalesce(nullif(btrim(p_payload->>'priority'), ''), 'medium');
    if v_priority not in ('high', 'medium', 'low') then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_priority');
    end if;

    if nullif(btrim(coalesce(p_payload->>'subjectId', '')), '') is not null then
      begin
        v_subject_id := btrim(p_payload->>'subjectId')::uuid;
      exception when invalid_text_representation then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_subject_id');
      end;
      if not exists (
        select 1 from public.subjects s where s.id = v_subject_id and s.owner_id = p_owner_id
      ) then
        return jsonb_build_object('status', 'invalid', 'error', 'subject_not_found');
      end if;
    else
      v_subject_id := null;
    end if;

    v_description := nullif(btrim(coalesce(p_payload->>'description', '')), '');
    if v_description is not null and char_length(v_description) > 2000 then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_description');
    end if;

    if jsonb_typeof(p_payload->'steps') <> 'array'
       or jsonb_array_length(p_payload->'steps') not between 1 and 6 then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
    end if;
    for v_step_elem in select value from jsonb_array_elements(p_payload->'steps') loop
      if jsonb_typeof(v_step_elem) <> 'string' then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
      end if;
      v_step_text := btrim(v_step_elem #>> '{}');
      if char_length(v_step_text) < 1 or char_length(v_step_text) > 500 or v_step_text ~ E'[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]' then
        return jsonb_build_object('status', 'invalid', 'error', 'invalid_steps');
      end if;
      v_steps_arr := array_append(v_steps_arr, v_step_text);
    end loop;

    v_norm_payload := jsonb_build_object(
      'title', v_title,
      'dueDate', to_char(v_due_date, 'YYYY-MM-DD'),
      'priority', v_priority,
      'subjectId', v_subject_id,
      'description', v_description,
      'steps', to_jsonb(v_steps_arr)
    );

  elsif p_coach_action_kind = 'create_subject' then
    v_subj_name := btrim(coalesce(p_payload->>'name', ''));
    if char_length(v_subj_name) < 1 or char_length(v_subj_name) > 120 or v_subj_name ~ E'[\\x00-\\x1f\\x7f]' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_subject_name');
    end if;
    v_subj_color := btrim(coalesce(p_payload->>'color', '#38BDF8'));
    if v_subj_color !~ '^#[0-9a-fA-F]{6}$' then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_subject_color');
    end if;
    begin
      v_subj_coeff := coalesce((p_payload->>'coefficient')::numeric, 1);
    exception when others then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_coefficient');
    end;
    if v_subj_coeff <= 0 or v_subj_coeff >= 1000 then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_coefficient');
    end if;
    v_subj_prof := nullif(btrim(coalesce(p_payload->>'professor', '')), '');
    if v_subj_prof is not null and (char_length(v_subj_prof) > 240 or v_subj_prof ~ E'[\\x00-\\x1f\\x7f]') then
      return jsonb_build_object('status', 'invalid', 'error', 'invalid_professor');
    end if;

    v_norm_payload := jsonb_build_object(
      'name', v_subj_name,
      'color', v_subj_color,
      'coefficient', v_subj_coeff,
      'professor', v_subj_prof
    );
  end if;

  -- 6. Compute canonical digest & persist immutable server-issued offer atomically
  v_digest := course_ai.compute_proactive_offer_digest(
    p_owner_id,
    p_situation_kind,
    p_coach_action_kind,
    v_summary,
    v_norm_payload,
    15,
    v_att_doc_id,
    v_att_obj_id,
    v_att_ver,
    v_expires_at
  );

  insert into course_ai.proactive_coach_offers (
    owner_id,
    situation_kind,
    coach_action_kind,
    summary,
    payload_json,
    buffer_minutes,
    attach_document_id,
    attach_storage_object_id,
    attach_storage_version,
    offer_digest_sha256,
    status,
    replacement_depth,
    replaces_offer_id,
    issued_at,
    expires_at
  ) values (
    p_owner_id,
    p_situation_kind,
    p_coach_action_kind,
    v_summary,
    v_norm_payload,
    15,
    v_att_doc_id,
    v_att_obj_id,
    v_att_ver,
    v_digest,
    'issued',
    v_depth,
    p_replaces_offer_id,
    v_now,
    v_expires_at
  )
  returning id into v_offer_id;

  if p_replaces_offer_id is not null then
    update course_ai.proactive_coach_offers
       set replaced_by_offer_id = v_offer_id
     where id = p_replaces_offer_id
       and owner_id = p_owner_id;
  end if;

  insert into course_ai.proactive_coach_preferences (owner_id, last_offer_at, updated_at)
  values (p_owner_id, v_now, v_now)
  on conflict (owner_id) do update
    set last_offer_at = excluded.last_offer_at,
        updated_at = excluded.updated_at;

  return jsonb_build_object(
    'status', 'issued',
    'offerId', v_offer_id,
    'offerDigestSha256', v_digest,
    'expiresAt', to_char(v_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'replacementDepth', v_depth,
    'attachmentBound', (v_att_doc_id is not null),
    'attachmentFileName', v_att_file_name
  );
end;
$$;

revoke all on function course_ai.issue_proactive_offer(
  uuid, uuid, text, text, text, text, jsonb, uuid, uuid
) from public, anon, authenticated, service_role;
grant execute on function course_ai.issue_proactive_offer(
  uuid, uuid, text, text, text, text, jsonb, uuid, uuid
) to service_role;

create or replace function public.course_ai_issue_proactive_offer(
  p_owner_id uuid,
  p_session_id uuid,
  p_jwt_aal text,
  p_situation_kind text,
  p_coach_action_kind text,
  p_summary text,
  p_payload jsonb,
  p_attach_document_id uuid default null,
  p_replaces_offer_id uuid default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
  select course_ai.issue_proactive_offer(
    p_owner_id,
    p_session_id,
    p_jwt_aal,
    p_situation_kind,
    p_coach_action_kind,
    p_summary,
    p_payload,
    p_attach_document_id,
    p_replaces_offer_id
  );
$$;

revoke all on function public.course_ai_issue_proactive_offer(
  uuid, uuid, text, text, text, text, jsonb, uuid, uuid
) from public, anon, authenticated, service_role;
grant execute on function public.course_ai_issue_proactive_offer(
  uuid, uuid, text, text, text, text, jsonb, uuid, uuid
) to service_role;

create or replace function course_ai.claim_navigation_offer(
  p_owner_id uuid,
  p_session_id uuid,
  p_jwt_aal text,
  p_situation_kind text
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
declare
  v_block text;
  v_suppress text;
  v_now timestamptz := clock_timestamp();
  v_nav_id uuid := gen_random_uuid();
begin
  if not course_ai.verify_service_actor_session(p_owner_id, p_session_id, p_jwt_aal) then
    return jsonb_build_object('status', 'denied', 'error', 'session_assurance_failed');
  end if;

  v_block := course_ai.is_ai_action_blocked(p_owner_id);
  if v_block is not null then
    return jsonb_build_object('status', 'denied', 'error', v_block);
  end if;

  if p_situation_kind not in (
    'pause_and_resume', 'casual_exam_mention', 'forgetting_material',
    'assignment_overwhelm', 'falling_behind'
  ) then
    return jsonb_build_object('status', 'invalid', 'error', 'invalid_situation_kind');
  end if;

  perform pg_advisory_xact_lock(
    pg_catalog.hashtextextended('coach_gov:' || p_owner_id::text, 7151603)
  );

  v_suppress := course_ai._check_proactive_governor_locked(p_owner_id, p_situation_kind, false);
  if v_suppress is not null then
    return jsonb_build_object('status', 'suppressed', 'reason', v_suppress);
  end if;

  insert into course_ai.proactive_coach_preferences (
    owner_id,
    last_offer_at,
    last_navigation_offer_id,
    last_navigation_situation_kind,
    last_navigation_dismissed,
    updated_at
  ) values (
    p_owner_id,
    v_now,
    v_nav_id,
    p_situation_kind,
    false,
    v_now
  )
  on conflict (owner_id) do update
    set last_offer_at = excluded.last_offer_at,
        last_navigation_offer_id = excluded.last_navigation_offer_id,
        last_navigation_situation_kind = excluded.last_navigation_situation_kind,
        last_navigation_dismissed = false,
        updated_at = excluded.updated_at;

  return jsonb_build_object(
    'status', 'issued',
    'navigationId', v_nav_id
  );
end;
$$;

revoke all on function course_ai.claim_navigation_offer(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.claim_navigation_offer(uuid, uuid, text, text)
  to service_role;

create or replace function public.course_ai_claim_navigation_offer(
  p_owner_id uuid,
  p_session_id uuid,
  p_jwt_aal text,
  p_situation_kind text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
  select course_ai.claim_navigation_offer(
    p_owner_id,
    p_session_id,
    p_jwt_aal,
    p_situation_kind
  );
$$;

revoke all on function public.course_ai_claim_navigation_offer(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_claim_navigation_offer(uuid, uuid, text, text)
  to service_role;

-- ============================================================================
-- 5. Student-authenticated atomic acceptance, dismissal & preferences RPCs
-- ============================================================================

create or replace function public.accept_proactive_coach_offer(
  p_offer_id uuid,
  p_include_attachment boolean default true
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_offer course_ai.proactive_coach_offers%rowtype;
  v_expected_digest text;
  v_now timestamptz;
  v_include_att boolean := coalesce(p_include_attachment, true);
  v_subject_id uuid;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_time_zone text;
  v_entity_type text;
  v_entity_id uuid;
  v_subtask_ids uuid[] := '{}';
  v_subtask_id uuid;
  v_att_status text := 'none';
  v_doc_subject_id uuid;
  v_doc_path text;
  v_obj_ok uuid;
  v_parent_task_id uuid;
  v_parent_completed boolean;
  v_next_pos integer;
  v_step_count integer;
  v_step_text text;
  v_idx integer := 0;
  v_receipt jsonb;
begin
  if v_uid is null then
    return null;
  end if;

  if p_offer_id is null then
    return jsonb_build_object('error', 'invalid_offer_id');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  -- Lock order step 1 & 2: offer advisory lock -> offer row FOR UPDATE
  perform pg_advisory_xact_lock(
    pg_catalog.hashtextextended('offer:' || v_uid::text || ':' || p_offer_id::text, 7151602)
  );

  select * into v_offer
    from course_ai.proactive_coach_offers
   where id = p_offer_id
     and owner_id = v_uid
   for update;

  if not found then
    return jsonb_build_object('error', 'offer_not_found');
  end if;

  -- Recompute & verify server-owned canonical digest at the DB mutation boundary
  v_expected_digest := course_ai.compute_proactive_offer_digest(
    v_offer.owner_id,
    v_offer.situation_kind,
    v_offer.coach_action_kind,
    v_offer.summary,
    v_offer.payload_json,
    v_offer.buffer_minutes,
    v_offer.attach_document_id,
    v_offer.attach_storage_object_id,
    v_offer.attach_storage_version,
    v_offer.expires_at
  );
  if v_expected_digest <> v_offer.offer_digest_sha256 then
    return jsonb_build_object('error', 'offer_integrity_mismatch');
  end if;

  -- Post-expiry lost-response recovery for already-accepted offers (Guardrail B / Amendment B)
  if v_offer.status = 'accepted' then
    return coalesce(v_offer.receipt_json, '{}'::jsonb)
      || jsonb_build_object('status', 'confirmed', 'alreadyAccepted', true);
  end if;

  if v_offer.status = 'dismissed' then
    return jsonb_build_object('error', 'offer_dismissed');
  end if;

  -- Check expiry BEFORE conflicted branch so expired conflicted offers can NEVER
  -- bypass pacing/cooldown/saturation gates to mint replacement offers!
  v_now := clock_timestamp();
  if v_offer.status = 'expired' or v_offer.expires_at <= v_now then
    update course_ai.proactive_coach_offers
       set status = 'expired'
     where id = v_offer.id
       and owner_id = v_uid;
    return jsonb_build_object('error', 'offer_expired');
  end if;

  if v_offer.status = 'conflicted' then
    return jsonb_build_object(
      'error', 'slot_conflict',
      'situationKind', v_offer.situation_kind,
      'actionKind', v_offer.coach_action_kind,
      'payload', v_offer.payload_json,
      'attachDocumentId', v_offer.attach_document_id,
      'replacementDepth', v_offer.replacement_depth
    );
  end if;

  -- Lock order step 3: target workspace resource lock + POST-LOCK REVALIDATION (Guardrail D)
  if v_offer.coach_action_kind in ('create_session', 'create_exam') then
    v_subject_id := (v_offer.payload_json->>'subjectId')::uuid;
    v_starts_at := (v_offer.payload_json->>'startsAt')::timestamptz;
    v_ends_at := (v_offer.payload_json->>'endsAt')::timestamptz;
    v_time_zone := v_offer.payload_json->>'timeZone';

    perform pg_advisory_xact_lock(
      pg_catalog.hashtextextended('cal:' || v_uid::text, 7151601)
    );

    -- Post-lock revalidation
    v_now := clock_timestamp();
    if course_ai.live_account_actor() is distinct from v_uid then
      return null;
    end if;
    v_block := course_ai.is_ai_action_blocked(v_uid);
    if v_block is not null then
      return jsonb_build_object('error', v_block);
    end if;
    if v_offer.expires_at <= v_now then
      update course_ai.proactive_coach_offers
         set status = 'expired'
       where id = v_offer.id
         and owner_id = v_uid;
      return jsonb_build_object('error', 'offer_expired');
    end if;

    if not exists (
      select 1 from public.subjects s
       where s.id = v_subject_id and s.owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'subject_not_found');
    end if;

    -- Check buffered overlap (fixed 15-min transition buffer)
    if exists (
      select 1
        from public.calendar_events e
       where e.owner_id = v_uid
         and e.starts_at < (v_ends_at + interval '15 minutes')
         and e.ends_at > (v_starts_at - interval '15 minutes')
    ) then
      update course_ai.proactive_coach_offers
         set status = 'conflicted'
       where id = v_offer.id
         and owner_id = v_uid;
      return jsonb_build_object(
        'error', 'slot_conflict',
        'situationKind', v_offer.situation_kind,
        'actionKind', v_offer.coach_action_kind,
        'payload', v_offer.payload_json,
        'attachDocumentId', v_offer.attach_document_id,
        'replacementDepth', v_offer.replacement_depth
      );
    end if;

    -- Guardrail D: semantic same-local-day exam duplicate protection
    if v_offer.coach_action_kind = 'create_exam' then
      if exists (
        select 1
          from public.calendar_events e
         where e.owner_id = v_uid
           and e.subject_id = v_subject_id
           and e.kind = 'exam'
           and (e.starts_at at time zone e.time_zone)::date = (v_starts_at at time zone v_time_zone)::date
      ) then
        return jsonb_build_object('error', 'duplicate_exam_same_day');
      end if;
    end if;

    insert into public.calendar_events (
      owner_id,
      subject_id,
      title,
      kind,
      starts_at,
      ends_at,
      time_zone,
      room,
      description
    ) values (
      v_uid,
      v_subject_id,
      v_offer.payload_json->>'title',
      v_offer.payload_json->>'kind',
      v_starts_at,
      v_ends_at,
      v_time_zone,
      v_offer.payload_json->>'room',
      v_offer.payload_json->>'description'
    )
    returning id into v_entity_id;

    v_entity_type := 'calendar_event';

    -- Lock order step 4 & 5: documents FOR SHARE -> storage.objects FOR SHARE (Guardrail D)
    if v_offer.attach_document_id is not null then
      if not v_include_att then
        v_att_status := 'opted_out';
      else
        select d.subject_id, d.storage_path
          into v_doc_subject_id, v_doc_path
          from public.documents d
         where d.id = v_offer.attach_document_id
           and d.owner_id = v_uid
         for share;

        if found
           and v_doc_subject_id = v_subject_id
           and course_ai.workspace_visible(v_doc_path) then
          select o.id
            into v_obj_ok
            from storage.objects o
           where o.id = v_offer.attach_storage_object_id
             and o.bucket_id = 'study-documents'
             and o.name = v_doc_path
             and o.version = v_offer.attach_storage_version
             and o.archived_at is null
             and o.is_delete_marker is false
           for share;

          if found and v_obj_ok is not null then
            insert into public.event_documents (owner_id, event_id, document_id)
            values (v_uid, v_entity_id, v_offer.attach_document_id)
            on conflict do nothing;
            v_att_status := 'attached';
          else
            v_att_status := 'skipped_changed';
          end if;
        else
          v_att_status := 'skipped_changed';
        end if;
      end if;
    end if;

  elsif v_offer.coach_action_kind = 'add_task_subtasks' then
    v_parent_task_id := (v_offer.payload_json->>'parentTaskId')::uuid;

    -- Lock parent task FOR UPDATE to serialize against save_task / manual subtask reordering
    select t.completed into v_parent_completed
      from public.tasks t
     where t.id = v_parent_task_id
       and t.owner_id = v_uid
     for update;

    -- Post-lock revalidation
    v_now := clock_timestamp();
    if course_ai.live_account_actor() is distinct from v_uid then
      return null;
    end if;
    v_block := course_ai.is_ai_action_blocked(v_uid);
    if v_block is not null then
      return jsonb_build_object('error', v_block);
    end if;
    if v_offer.expires_at <= v_now then
      update course_ai.proactive_coach_offers
         set status = 'expired'
       where id = v_offer.id
         and owner_id = v_uid;
      return jsonb_build_object('error', 'offer_expired');
    end if;

    if v_parent_completed is null or v_parent_completed is true then
      return jsonb_build_object('error', 'target_task_unavailable');
    end if;

    select coalesce(max(s.position) + 1, 0)
      into v_next_pos
      from public.subtasks s
     where s.owner_id = v_uid
       and s.task_id = v_parent_task_id;

    v_step_count := jsonb_array_length(v_offer.payload_json->'steps');
    if v_next_pos + v_step_count > 100 then
      return jsonb_build_object('error', 'subtask_limit_exceeded');
    end if;

    v_idx := 0;
    for v_step_text in select jsonb_array_elements_text(v_offer.payload_json->'steps') loop
      insert into public.subtasks (owner_id, task_id, position, text, completed)
      values (v_uid, v_parent_task_id, v_next_pos + v_idx, v_step_text, false)
      returning id into v_subtask_id;
      v_subtask_ids := array_append(v_subtask_ids, v_subtask_id);
      v_idx := v_idx + 1;
    end loop;

    v_entity_type := 'task';
    v_entity_id := v_parent_task_id;

  elsif v_offer.coach_action_kind = 'create_task_with_subtasks' then
    v_subject_id := nullif(coalesce(v_offer.payload_json->>'subjectId', ''), '')::uuid;
    if v_subject_id is not null and not exists (
      select 1 from public.subjects s where s.id = v_subject_id and s.owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'subject_not_found');
    end if;

    insert into public.tasks (
      owner_id,
      subject_id,
      title,
      due_date,
      priority,
      description,
      completed
    ) values (
      v_uid,
      v_subject_id,
      v_offer.payload_json->>'title',
      (v_offer.payload_json->>'dueDate')::date,
      v_offer.payload_json->>'priority',
      v_offer.payload_json->>'description',
      false
    )
    returning id into v_entity_id;

    v_idx := 0;
    for v_step_text in select jsonb_array_elements_text(v_offer.payload_json->'steps') loop
      insert into public.subtasks (owner_id, task_id, position, text, completed)
      values (v_uid, v_entity_id, v_idx, v_step_text, false)
      returning id into v_subtask_id;
      v_subtask_ids := array_append(v_subtask_ids, v_subtask_id);
      v_idx := v_idx + 1;
    end loop;

    v_entity_type := 'task';

  elsif v_offer.coach_action_kind = 'create_subject' then
    insert into public.subjects (owner_id, name, color, coefficient, professor)
    values (
      v_uid,
      v_offer.payload_json->>'name',
      v_offer.payload_json->>'color',
      (v_offer.payload_json->>'coefficient')::numeric,
      v_offer.payload_json->>'professor'
    )
    returning id into v_entity_id;

    v_entity_type := 'subject';
  end if;

  v_now := clock_timestamp();
  v_receipt := jsonb_build_object(
    'offerId', v_offer.id,
    'offerDigestSha256', v_offer.offer_digest_sha256,
    'actionKind', v_offer.coach_action_kind,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'createdSubtaskIds', to_jsonb(v_subtask_ids),
    'attachmentStatus', v_att_status,
    'acceptedIncludeAttachment', v_include_att,
    'confirmedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );

  update course_ai.proactive_coach_offers
     set status = 'accepted',
         accepted_at = v_now,
         receipt_json = v_receipt
   where id = v_offer.id
     and owner_id = v_uid;

  return v_receipt || jsonb_build_object(
    'status', 'confirmed',
    'alreadyAccepted', false
  );
end;
$$;

revoke all on function public.accept_proactive_coach_offer(uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.accept_proactive_coach_offer(uuid, boolean)
  to authenticated;

-- Dismiss offer (idempotent per offer_id / navigation_id) or opt out globally.
-- Intentionally EXEMPT from global AI kill switch (Guardrail B).
create or replace function public.dismiss_proactive_coach_offer(
  p_offer_id uuid default null,
  p_navigation_id uuid default null,
  p_disable_all boolean default false
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '5000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := clock_timestamp();
  v_offer course_ai.proactive_coach_offers%rowtype;
  v_pref course_ai.proactive_coach_preferences%rowtype;
  v_situation_kind text := null;
  v_already_dismissed boolean := false;
  v_new_count integer := 0;
  v_window_start timestamptz := v_now;
  v_quiet_until timestamptz := null;
begin
  if v_uid is null then
    return null;
  end if;

  perform pg_advisory_xact_lock(
    pg_catalog.hashtextextended('coach_gov:' || v_uid::text, 7151603)
  );

  insert into course_ai.proactive_coach_preferences (owner_id, updated_at)
  values (v_uid, v_now)
  on conflict (owner_id) do nothing;

  select * into v_pref
    from course_ai.proactive_coach_preferences
   where owner_id = v_uid
   for update;

  if coalesce(p_disable_all, false) then
    update course_ai.proactive_coach_preferences
       set enabled = false,
           last_navigation_dismissed = case
             when p_navigation_id is not null and last_navigation_offer_id = p_navigation_id then true
             else last_navigation_dismissed
           end,
           updated_at = v_now
     where owner_id = v_uid;

    if p_offer_id is not null then
      update course_ai.proactive_coach_offers
         set status = 'dismissed',
             dismissed_at = coalesce(dismissed_at, v_now)
       where id = p_offer_id
         and owner_id = v_uid
         and status = 'issued';
    end if;

    return jsonb_build_object(
      'ok', true,
      'enabled', false,
      'alreadyDismissed', false
    );
  end if;

  if p_offer_id is not null then
    select * into v_offer
      from course_ai.proactive_coach_offers
     where id = p_offer_id
       and owner_id = v_uid
     for update;

    if not found then
      return jsonb_build_object('error', 'offer_not_found');
    end if;

    if v_offer.status = 'dismissed' then
      return jsonb_build_object(
        'ok', true,
        'enabled', v_pref.enabled,
        'alreadyDismissed', true,
        'quietUntil', case when v_pref.quiet_until is not null
          then to_char(v_pref.quiet_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end
      );
    end if;

    if v_offer.status = 'issued' then
      update course_ai.proactive_coach_offers
         set status = 'dismissed',
             dismissed_at = v_now
       where id = v_offer.id
         and owner_id = v_uid;
      v_situation_kind := v_offer.situation_kind;
    else
      v_already_dismissed := true;
    end if;

  elsif p_navigation_id is not null then
    if v_pref.last_navigation_offer_id = p_navigation_id then
      if v_pref.last_navigation_dismissed then
        return jsonb_build_object(
          'ok', true,
          'enabled', v_pref.enabled,
          'alreadyDismissed', true,
          'quietUntil', case when v_pref.quiet_until is not null
            then to_char(v_pref.quiet_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end
        );
      end if;
      v_situation_kind := v_pref.last_navigation_situation_kind;
      update course_ai.proactive_coach_preferences
         set last_navigation_dismissed = true,
             updated_at = v_now
       where owner_id = v_uid;
    else
      return jsonb_build_object('ok', true, 'enabled', v_pref.enabled, 'alreadyDismissed', true);
    end if;
  else
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if v_situation_kind is not null and not v_already_dismissed then
    insert into course_ai.proactive_coach_kind_cooldowns (owner_id, situation_kind, dismissed_until)
    values (v_uid, v_situation_kind, v_now + interval '60 minutes')
    on conflict (owner_id, situation_kind) do update
      set dismissed_until = greatest(
        course_ai.proactive_coach_kind_cooldowns.dismissed_until,
        excluded.dismissed_until
      );

    if v_pref.dismissals_window_started_at is not null
       and v_pref.dismissals_window_started_at > v_now - interval '24 hours' then
      v_window_start := v_pref.dismissals_window_started_at;
      v_new_count := v_pref.dismissals_24h_count + 1;
    else
      v_window_start := v_now;
      v_new_count := 1;
    end if;

    v_quiet_until := v_pref.quiet_until;
    if v_new_count >= 2 then
      v_quiet_until := greatest(coalesce(v_pref.quiet_until, v_now), v_now + interval '24 hours');
    end if;

    update course_ai.proactive_coach_preferences
       set dismissals_24h_count = v_new_count,
           dismissals_window_started_at = v_window_start,
           quiet_until = v_quiet_until,
           updated_at = v_now
     where owner_id = v_uid;
  else
    v_quiet_until := v_pref.quiet_until;
  end if;

  return jsonb_build_object(
    'ok', true,
    'enabled', v_pref.enabled,
    'alreadyDismissed', v_already_dismissed,
    'quietUntil', case when v_quiet_until is not null
      then to_char(v_quiet_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end
  );
end;
$$;

revoke all on function public.dismiss_proactive_coach_offer(uuid, uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.dismiss_proactive_coach_offer(uuid, uuid, boolean)
  to authenticated;

create or replace function public.get_proactive_coach_preferences()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '3000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_pref course_ai.proactive_coach_preferences%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if v_uid is null then
    return null;
  end if;

  select * into v_pref
    from course_ai.proactive_coach_preferences
   where owner_id = v_uid;

  if not found then
    return jsonb_build_object(
      'enabled', true,
      'quietUntil', null,
      'updatedAt', null
    );
  end if;

  return jsonb_build_object(
    'enabled', v_pref.enabled,
    'quietUntil', case when v_pref.quiet_until is not null and v_pref.quiet_until > v_now
      then to_char(v_pref.quiet_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end,
    'updatedAt', to_char(v_pref.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end;
$$;

revoke all on function public.get_proactive_coach_preferences()
  from public, anon, authenticated, service_role;
grant execute on function public.get_proactive_coach_preferences()
  to authenticated;

-- Disabling is kill-switch exempt (Guardrail B); re-enabling also resets quiet mode.
create or replace function public.set_proactive_coach_enabled(
  p_enabled boolean
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set lock_timeout = '1500ms'
set statement_timeout = '3000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_now timestamptz := clock_timestamp();
  v_enabled boolean := coalesce(p_enabled, true);
begin
  if v_uid is null then
    return null;
  end if;

  perform pg_advisory_xact_lock(
    pg_catalog.hashtextextended('coach_gov:' || v_uid::text, 7151603)
  );

  if v_enabled then
    insert into course_ai.proactive_coach_preferences (
      owner_id, enabled, quiet_until, dismissals_24h_count, dismissals_window_started_at, updated_at
    ) values (
      v_uid, true, null, 0, null, v_now
    )
    on conflict (owner_id) do update
      set enabled = true,
          quiet_until = null,
          dismissals_24h_count = 0,
          dismissals_window_started_at = null,
          updated_at = v_now;

    delete from course_ai.proactive_coach_kind_cooldowns
     where owner_id = v_uid;
  else
    insert into course_ai.proactive_coach_preferences (owner_id, enabled, updated_at)
    values (v_uid, false, v_now)
    on conflict (owner_id) do update
      set enabled = false,
          updated_at = v_now;
  end if;

  return jsonb_build_object(
    'enabled', v_enabled,
    'quietUntil', null,
    'updatedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end;
$$;

revoke all on function public.set_proactive_coach_enabled(boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_proactive_coach_enabled(boolean)
  to authenticated;

-- ============================================================================
-- 6. Scheduled telemetry pruner expansion (ordinal 7: proactive_coach_offers)
-- ============================================================================

alter table document_internal.prune_cursor
  drop constraint if exists prune_cursor_next_table_index_check;
alter table document_internal.prune_cursor
  add constraint prune_cursor_next_table_index_check
  check (next_table_index between 0 and 7);

create or replace function security_internal.advance_prune_telemetry_cursor(
  p_next_index integer
) returns integer
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_next smallint;
begin
  if p_next_index is null or p_next_index not between 0 and 7 then
    raise exception using errcode = '22023', message = 'Invalid prune cursor index';
  end if;
  v_next := p_next_index::smallint;
  insert into document_internal.prune_cursor (id, next_table_index, updated_at)
  values (1, v_next, clock_timestamp())
  on conflict (id) do update
    set next_table_index = excluded.next_table_index,
        updated_at = excluded.updated_at;
  return v_next::integer;
end $$;

revoke all on function security_internal.advance_prune_telemetry_cursor(integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.advance_prune_telemetry_cursor(integer)
  to service_role;

create or replace function security_internal.prune_expired_telemetry_step(
  p_table text,
  p_batch_size integer default 5000
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '8000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_limit integer := greatest(100, least(coalesce(p_batch_size, 5000), 5000));
  v_ordinal integer;
  v_rows integer := 0;
begin
  v_ordinal := case p_table
    when 'session_metadata' then 0
    when 'run_stage_metrics' then 1
    when 'safety_events' then 2
    when 'worker_heartbeats' then 3
    when 'index_job_metrics' then 4
    when 'staged_pdf_batches' then 5
    when 'ai_action_proposals' then 6
    when 'proactive_coach_offers' then 7
    else null
  end;

  if v_ordinal is null then
    raise exception using errcode = '22023', message = 'Invalid telemetry pruning target';
  end if;

  if not pg_try_advisory_xact_lock(7151301, v_ordinal) then
    return jsonb_build_object(
      'table', p_table,
      'deleted', 0,
      'hasMore', false,
      'skipped', 'busy'
    );
  end if;

  case p_table
    when 'session_metadata' then
      with doomed as (
        select ctid from security_internal.session_metadata
         where last_seen_at < now() - interval '30 days'
         limit v_limit
      )
      delete from security_internal.session_metadata t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'run_stage_metrics' then
      with doomed as (
        select ctid from course_ai.run_stage_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.run_stage_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'safety_events' then
      with doomed as (
        select ctid from course_ai.safety_events
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.safety_events t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'worker_heartbeats' then
      with doomed as (
        select ctid from document_internal.worker_heartbeats
         where last_heartbeat_at < now() - interval '7 days'
         limit v_limit
      )
      delete from document_internal.worker_heartbeats t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'index_job_metrics' then
      with doomed as (
        select ctid from document_internal.index_job_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from document_internal.index_job_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'staged_pdf_batches' then
      with doomed as (
        select ctid from document_internal.staged_pdf_batches
         where created_at < now() - interval '24 hours'
         limit v_limit
      )
      delete from document_internal.staged_pdf_batches t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'ai_action_proposals' then
      with batch as (
        select id from public.ai_action_proposals
         where status = 'pending' and expires_at < now()
         order by expires_at
         limit v_limit
         for update skip locked
      )
      update public.ai_action_proposals p
         set status = 'expired'
        from batch b
       where p.id = b.id
         and p.status = 'pending';
      get diagnostics v_rows = row_count;

    when 'proactive_coach_offers' then
      with doomed as (
        select id from course_ai.proactive_coach_offers
         where (status in ('issued', 'expired', 'conflicted') and expires_at < now() - interval '24 hours')
            or (status = 'dismissed' and dismissed_at < now() - interval '7 days')
            or (status = 'accepted' and accepted_at < now() - interval '30 days')
         limit v_limit
         for update skip locked
      )
      delete from course_ai.proactive_coach_offers o
       using doomed d
       where o.id = d.id;
      get diagnostics v_rows = row_count;
  end case;

  return jsonb_build_object(
    'table', p_table,
    'deleted', v_rows,
    'hasMore', (v_rows >= v_limit),
    'skipped', null
  );
end $$;

revoke all on function security_internal.prune_expired_telemetry_step(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.prune_expired_telemetry_step(text, integer)
  to service_role;

-- ============================================================================
-- 7. GDPR course_ai.account_export coverage (backward-compatible cursors)
-- ============================================================================

create or replace function course_ai.account_export(p_after text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  actor_id uuid := course_ai.actor();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  sections constant text[] := array[
    'subjects','chapters','tasks','subtasks','calendar_events',
    'exam_chapters','notifications','document_folders','documents',
    'chapter_documents','event_documents','runs','run_jobs',
    'flashcards','scoped_preferences','proactive_coach_offers'
  ];
  section_name text;
  start_at integer := 1;
  key_id uuid;
  link_id uuid;
  cursor_parts text[];
  last_key text;
  more boolean := false;
  account jsonb;
  prefs jsonb;
  tutor_prefs jsonb;
  privacy_consent jsonb;
  proactive_prefs jsonb;
  memory_allowed boolean := true;
  records jsonb := '{}';
  page refcursor;
  item record;
  rows_json jsonb[];
  page_limit integer;
  row_data jsonb;
  row_count integer := 0;
  used_bytes integer;
begin
  if actor_id is null then return null; end if;
  if p_after is not null then
    if octet_length(p_after)>96 then return '{"error":"invalid_request"}'; end if;
    cursor_parts := string_to_array(p_after,':');
    start_at := array_position(sections,cursor_parts[1]);
    if start_at is null or cardinality(cursor_parts) <>
      (case when cursor_parts[1] in ('exam_chapters','chapter_documents','event_documents') then 3 else 2 end)
      then return '{"error":"invalid_request"}'; end if;
    begin
      key_id := cursor_parts[2]::uuid;
      link_id := cursor_parts[3]::uuid;
    exception when invalid_text_representation then return '{"error":"invalid_request"}';
    end;
    if p_after<>concat_ws(':',cursor_parts[1],key_id,link_id)
      then return '{"error":"invalid_request"}'; end if;
  end if;

  select jsonb_build_object('id',u.id,'email',u.email,'time_zone',p.time_zone,
    'full_name',case when jsonb_typeof(u.raw_user_meta_data->'full_name')='string'
      then u.raw_user_meta_data->>'full_name' end)
    into account from auth.users u left join public.profiles p on p.id=u.id where u.id=actor_id;

  select to_jsonb(pref) into prefs from (
    select exam_48h,exam_morning,class_15m,assignment_24h,assignment_2h,ai_digest,drive_sync,sound_effects
    from public.notification_preferences where owner_id=actor_id
  ) pref;

  select to_jsonb(consent) into privacy_consent from (
    select memory_enabled, updated_at
    from course_ai.owner_privacy_state
    where owner_id=actor_id
  ) consent;

  select to_jsonb(pc) into proactive_prefs from (
    select enabled, quiet_until, updated_at
    from course_ai.proactive_coach_preferences
    where owner_id=actor_id
  ) pc;

  memory_allowed := coalesce((privacy_consent->>'memory_enabled')::boolean, true);

  if memory_allowed then
    select to_jsonb(tp) into tutor_prefs from (
      select language, depth, course_first, study_goal, study_notes,
             academic_level, teaching_mode, rigor_habits, auto_learn,
             academic_level_source, detected_track, detected_source, detected_confidence,
             updated_at
      from public.ai_tutor_preferences
      where owner_id=actor_id
    ) tp;
  end if;

  used_bytes := octet_length(account::text)
    + coalesce(octet_length(prefs::text),0)
    + coalesce(octet_length(tutor_prefs::text),0)
    + coalesce(octet_length(privacy_consent::text),0)
    + coalesce(octet_length(proactive_prefs::text),0);
  if used_bytes>1048576 then return '{"error":"record_too_large"}'; end if;

  for i in start_at..cardinality(sections) loop
    section_name := sections[i];
    page_limit := 101-row_count;
    rows_json := '{}';
    case section_name
      when 'subjects' then open page for
        select id,name,color,code,professor,coefficient from public.subjects
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'chapters' then open page for
        select id,subject_id,number,title,description,level,difficulty,estimated_hours,last_studied_at
        from public.chapters where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'tasks' then open page for
        select id,subject_id,title,due_date,priority,description,completed,created_at,updated_at
        from public.tasks where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'subtasks' then open page for
        select id,task_id,position,text,completed from public.subtasks
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'calendar_events' then open page for
        select id,subject_id,title,kind,starts_at,ends_at,time_zone,room,professor,description,
          notes,attended,coefficient,allowed_material,format_guidelines
        from public.calendar_events where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'exam_chapters' then open page for
        select subject_id,exam_id,chapter_id from public.exam_chapters
        where owner_id=actor_id and (key_id is null or (exam_id,chapter_id)>(key_id,link_id))
        order by exam_id,chapter_id limit page_limit;
      when 'notifications' then open page for
        select id,category,reminder_kind,source_id,subject_id,title,message,target_at,created_at,is_read,dismissed
        from public.notifications where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'document_folders' then open page for
        select id,parent_id,name from public.document_folders
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'documents' then open page for
        select l.id,l.subject_id,l.folder_id,l.title,l.file_name,l.category,l.created_at,l.size_bytes,l.mime_type,
          coalesce(u.mode,'saved') as mode,
          case when s.id is not null then jsonb_build_object(
            'documentId',l.id,'sourceVersion',s.id,'sha256',s.digest) end as file
        from public.library_documents l
        left join course_ai.uploads u on u.document_id=l.id and u.owner_id=actor_id
        left join course_ai.sources s on s.document_id=l.id and s.owner_id=actor_id
          and course_ai.source(l.id)->>'sourceVersion'=s.id::text
        where l.owner_id=actor_id and (key_id is null or l.id>key_id) and course_ai.evidence_allowed(l.id,sid)
          and (course_ai.workspace_visible(l.storage_path) or s.id is not null)
        order by l.id limit page_limit;
      when 'chapter_documents' then open page for
        select c.chapter_id,c.document_id from public.chapter_documents c
        join public.library_documents d on d.owner_id=c.owner_id and d.id=c.document_id
        where c.owner_id=actor_id and (key_id is null or (c.chapter_id,c.document_id)>(key_id,link_id))
          and course_ai.workspace_visible(d.storage_path)
        order by c.chapter_id,c.document_id limit page_limit;
      when 'event_documents' then open page for
        select e.event_id,e.document_id from public.event_documents e
        join public.library_documents d on d.owner_id=e.owner_id and d.id=e.document_id
        where e.owner_id=actor_id and (key_id is null or (e.event_id,e.document_id)>(key_id,link_id))
          and course_ai.workspace_visible(d.storage_path)
        order by e.event_id,e.document_id limit page_limit;
      when 'runs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",'completed'::text as state,j.outcome
        from course_ai.runs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
      when 'run_jobs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",j.state,j.outcome
        from course_ai.run_jobs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
      when 'flashcards' then open page for
        select id,subject_id,front,back,formula,tags,chapter_number,mastery,streak,
          review_count,correct_count,next_review_date,note,created_at,updated_at
        from public.flashcards
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'scoped_preferences' then open page for
        select sp.id,sp.pref_key,sp.pref_value,sp.explicit_consent,sp.created_at
        from course_ai.scoped_preferences sp
        where sp.owner_id=actor_id
          and memory_allowed
          and (key_id is null or sp.id>key_id)
          and not exists (
            select 1 from course_ai.revoked_memory_events rme
            where rme.owner_id = sp.owner_id and rme.event_key_hash = sp.event_key_hash
          )
          and not exists (
            select 1 from course_ai.revoked_memory_sources rms
            where rms.owner_id = sp.owner_id and rms.source_key_hash = sp.source_key_hash
          )
          and not exists (
            select 1 from course_ai.revoked_preference_keys rpk
            where rpk.owner_id = sp.owner_id
              and rpk.pref_key = sp.pref_key
              and sp.privacy_epoch < rpk.revoked_at_epoch
          )
        order by sp.id limit page_limit;
      when 'proactive_coach_offers' then open page for
        select id,situation_kind,coach_action_kind,summary,status,issued_at,expires_at,
          accepted_at,dismissed_at,receipt_json
        from course_ai.proactive_coach_offers
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
    end case;

    loop
      fetch page into item;
      exit when not found;
      if row_count=100 then
        more := true;
        exit;
      end if;
      row_data := to_jsonb(item);
      if section_name='runs' then
        row_data := row_data || jsonb_build_object('citations',course_ai.snapshot(item."runId")->'citations');
        if row_data->>'citations' is null then close page; return null; end if;
      end if;
      used_bytes := used_bytes+octet_length(row_data::text);
      if used_bytes>1048576 then
        if row_count=0 then close page; return '{"error":"record_too_large"}'; end if;
        more := true;
        exit;
      end if;
      rows_json := array_append(rows_json,row_data);
      row_count := row_count+1;
      case section_name
        when 'exam_chapters' then last_key := concat_ws(':',section_name,item.exam_id,item.chapter_id);
        when 'chapter_documents' then last_key := concat_ws(':',section_name,item.chapter_id,item.document_id);
        when 'event_documents' then last_key := concat_ws(':',section_name,item.event_id,item.document_id);
        when 'runs','run_jobs' then last_key := concat_ws(':',section_name,item."runId");
        else last_key := concat_ws(':',section_name,item.id);
      end case;
    end loop;
    close page;
    if cardinality(rows_json)>0 then
      records := jsonb_set(records,array[section_name],to_jsonb(rows_json));
    end if;
    exit when more;
    key_id := null;
    link_id := null;
  end loop;
  return jsonb_build_object(
    'format','getstudy-account-v1',
    'account',account,
    'notification_preferences',prefs,
    'ai_tutor_preferences',tutor_prefs,
    'privacy_consent',privacy_consent,
    'proactive_coach_preferences',proactive_prefs,
    'records',records,
    'next',case when more then last_key end
  );
end $$;
