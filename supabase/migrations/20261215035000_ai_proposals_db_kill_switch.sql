-- Sprint 1 (T1.9 / BUG-06 / F42, F60, F66): Enforce live AI kill switches directly
-- inside Postgres proposal RPCs (create_ai_action_proposal, confirm_ai_action_proposal)
-- so direct PostgREST RPC calls cannot bypass HTTP route guards.
-- Preserves clear_ai_tutor_preferences(), manual account settings, and manual Workspace CRUD unconditionally.

create or replace function course_ai.is_ai_action_blocked(p_user_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_period text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
begin
  if not exists (
    select 1
      from course_ai.emergency_controls
     where control_key = 'global_ai_disabled'
       and disabled = false
  ) then
    return 'global_ai_disabled';
  end if;

  if p_user_id is not null and exists (
    select 1
      from course_ai.account_quotas
     where user_id = p_user_id
       and period_key = v_period
       and ai_paused = true
  ) then
    return 'account_ai_paused';
  end if;

  return null;
end;
$$;

revoke all on function course_ai.is_ai_action_blocked(uuid) from public, anon, authenticated, service_role;

-- Move underlying implementations into private course_ai schema without duplicating validation logic.
alter function public.create_ai_action_proposal(text, jsonb, text, text)
  set schema course_ai;
alter function course_ai.create_ai_action_proposal(text, jsonb, text, text)
  rename to _create_ai_action_proposal_impl;
revoke all on function course_ai._create_ai_action_proposal_impl(text, jsonb, text, text)
  from public, anon, authenticated, service_role;

alter function public.confirm_ai_action_proposal(uuid, text)
  set schema course_ai;
alter function course_ai.confirm_ai_action_proposal(uuid, text)
  rename to _confirm_ai_action_proposal_impl;
revoke all on function course_ai._confirm_ai_action_proposal_impl(uuid, text)
  from public, anon, authenticated, service_role;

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
  v_block text;
begin
  if v_uid is null then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  return course_ai._create_ai_action_proposal_impl(
    p_action_kind, p_payload, p_summary, p_client_request_id
  );
end;
$$;

revoke all on function public.create_ai_action_proposal(text, jsonb, text, text) from public, anon, service_role;
grant execute on function public.create_ai_action_proposal(text, jsonb, text, text) to authenticated;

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
  v_block text;
begin
  if v_uid is null then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  return course_ai._confirm_ai_action_proposal_impl(
    p_proposal_id, p_expected_payload_sha256
  );
end;
$$;

revoke all on function public.confirm_ai_action_proposal(uuid, text) from public, anon, service_role;
grant execute on function public.confirm_ai_action_proposal(uuid, text) to authenticated;

-- Guard AI tutor memory/preference writes (both RPC and direct PostgREST INSERT/UPDATE)
-- while keeping DELETE / clear_ai_tutor_preferences() unconditionally available for privacy revocation.
create or replace function course_ai.guard_ai_tutor_preferences_kill_switch()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_block text := course_ai.is_ai_action_blocked(coalesce(new.owner_id, course_ai.live_account_actor()));
begin
  if v_block is not null then
    raise exception '%', v_block using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function course_ai.guard_ai_tutor_preferences_kill_switch() from public, anon, authenticated, service_role;

drop trigger if exists guard_ai_tutor_preferences_kill_switch on public.ai_tutor_preferences;
create trigger guard_ai_tutor_preferences_kill_switch
  before insert or update on public.ai_tutor_preferences
  for each row execute function course_ai.guard_ai_tutor_preferences_kill_switch();

-- Keep save_ai_tutor_preferences SECURITY INVOKER while returning structured kill-switch errors.
create or replace function public.save_ai_tutor_preferences(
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

  begin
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
  exception
    when insufficient_privilege then
      if sqlerrm in ('global_ai_disabled', 'account_ai_paused') then
        return jsonb_build_object('error', sqlerrm);
      end if;
      raise;
  end;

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
