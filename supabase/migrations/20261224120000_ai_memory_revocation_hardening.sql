-- Stage 0 Slice 0.2 (C03, C40, C47, F-01): Privacy Revocation, Lock-551 Serialization,
-- Canonical auth.users FOR KEY SHARE Lock Ordering, Revoked Direct DML (No Custom GUC
-- Auth Boundary), VOLATILE Post-Lock Readers, and Safe auth.users ON DELETE CASCADE.
--
-- Security & concurrency invariants:
-- 1. Direct INSERT, UPDATE, DELETE on public.ai_tutor_preferences are revoked from
--    public, anon, authenticated, and service_role; all mutations flow through audited
--    SECURITY DEFINER internals that acquire canonical 1-arg owner lock 551, lock
--    auth.users(id) FOR KEY SHARE before touching any child rows (matching DELETE FROM
--    auth.users lock order -> zero 40P01 deadlocks and zero unhandled 23503 FK errors),
--    check kill switches and memory_enabled post-lock in fresh snapshots, and never
--    trust caller-modifiable GUCs.
-- 2. public.get_ai_tutor_preferences(), public.save_ai_tutor_preferences(...), and
--    public.clear_ai_tutor_preferences() remain SECURITY INVOKER (preserving CI contract).
-- 3. public.is_ai_memory_source_revoked(text) fails closed (returns true) on invalid keys.
-- 4. course_ai.get_owner_memory_enabled(), course_ai.get_live_owner_privacy_epoch(), and
--    course_ai.is_ai_action_blocked(uuid) are VOLATILE so post-lock reads never reuse
--    pre-lock STABLE snapshots under READ COMMITTED.
-- 5. course_ai.bump_privacy_epoch_on_pref_delete() guards against auth.users ON DELETE CASCADE
--    (preventing 23503 FK crashes) and tombstones detected_source_key_hash when the owner still exists.

-- ============================================================================
-- 1. Revoke direct write privileges on public.ai_tutor_preferences (C40 / C47)
-- ============================================================================

revoke insert, update, delete on public.ai_tutor_preferences
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 2. Fail-closed source revocation check
-- ============================================================================

create or replace function public.is_ai_memory_source_revoked(p_source_key text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_key text := btrim(coalesce(p_source_key, ''));
begin
  if v_uid is null then
    return true;
  end if;
  if char_length(v_key) not between 1 and 128 or v_key ~ '[[:cntrl:]]' then
    return true;
  end if;
  return exists (
    select 1
      from course_ai.revoked_memory_sources rms
     where rms.owner_id = v_uid
       and rms.source_key_hash = course_ai.privacy_key_hash(v_key)
  );
end;
$$;

revoke all on function public.is_ai_memory_source_revoked(text) from public, anon, service_role;
grant execute on function public.is_ai_memory_source_revoked(text) to authenticated;

-- ============================================================================
-- 3. Convert post-lock privacy & kill-switch helpers to VOLATILE (C03)
-- ============================================================================

create or replace function course_ai.get_owner_memory_enabled()
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_enabled boolean;
begin
  if v_uid is null then
    return false;
  end if;
  select ops.memory_enabled
    into v_enabled
    from course_ai.owner_privacy_state ops
   where ops.owner_id = v_uid;
  return coalesce(v_enabled, true);
end;
$$;

revoke all on function course_ai.get_owner_memory_enabled() from public, anon, service_role;
grant execute on function course_ai.get_owner_memory_enabled() to authenticated;

create or replace function course_ai.get_live_owner_privacy_epoch()
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_epoch bigint;
begin
  if v_uid is null then
    return 0;
  end if;
  select ops.privacy_epoch
    into v_epoch
    from course_ai.owner_privacy_state ops
   where ops.owner_id = v_uid;
  return coalesce(v_epoch, 0);
end;
$$;

revoke all on function course_ai.get_live_owner_privacy_epoch() from public, anon, service_role;
grant execute on function course_ai.get_live_owner_privacy_epoch() to authenticated;

create or replace function course_ai.is_ai_action_blocked(p_user_id uuid)
returns text
language plpgsql
volatile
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

-- ============================================================================
-- 4. Eliminate custom GUC auth boundary on provenance trigger (C47)
-- ============================================================================

create or replace function course_ai.guard_ai_tutor_preferences_provenance()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Only audited postgres-owned SECURITY DEFINER helpers or postgres superuser maintenance
  -- may write to public.ai_tutor_preferences. Caller-set GUCs are never trusted.
  if current_user = 'postgres' then
    return new;
  end if;

  raise exception 'provenance_write_forbidden' using errcode = '42501';
end;
$$;

revoke all on function course_ai.guard_ai_tutor_preferences_provenance()
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 5. Safe auth.users cascade + source tombstoning on AFTER DELETE trigger
-- ============================================================================

create or replace function course_ai.bump_privacy_epoch_on_pref_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_next_epoch bigint;
begin
  if current_setting('course_ai.suppress_pref_delete_epoch_bump', true) = '1' then
    return null;
  end if;

  -- Guard ON DELETE CASCADE from auth.users deletion so we never violate owner_privacy_state FK (23503).
  if not exists (select 1 from auth.users where id = old.owner_id) then
    return null;
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (old.owner_id, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  if old.detected_source_key_hash is not null then
    insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
    values (old.owner_id, old.detected_source_key_hash, v_next_epoch)
    on conflict (owner_id, source_key_hash) do update set
      revoked_at_epoch = excluded.revoked_at_epoch,
      revoked_at = clock_timestamp();
  end if;

  return null;
end;
$$;

revoke all on function course_ai.bump_privacy_epoch_on_pref_delete()
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 6. All 10 memory mutation RPCs with canonical lock order:
--    advisory lock 551 -> auth.users(id) FOR KEY SHARE -> child privacy tables
-- ============================================================================

create or replace function course_ai._save_ai_tutor_preferences_impl(
  p_language text,
  p_depth text,
  p_course_first boolean,
  p_study_goal text default '',
  p_study_notes text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_goal text := btrim(coalesce(p_study_goal, ''));
  v_notes text := btrim(coalesce(p_study_notes, ''));
  v_block text;
  v_memory_enabled boolean;
  v_privacy_epoch bigint;
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if p_language is null or p_language not in ('auto', 'fr', 'en', 'ar') then
    return jsonb_build_object('error', 'invalid_language');
  end if;
  if p_depth is null or p_depth not in ('auto', 'concise', 'standard', 'detailed') then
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

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  select ops.memory_enabled, ops.privacy_epoch
    into v_memory_enabled, v_privacy_epoch
    from course_ai.owner_privacy_state ops
   where ops.owner_id = v_uid;

  if coalesce(v_memory_enabled, true) is false then
    return jsonb_build_object('error', 'memory_disabled');
  end if;
  v_privacy_epoch := coalesce(v_privacy_epoch, 0);

  begin
    insert into public.ai_tutor_preferences (
      owner_id, language, depth, course_first, study_goal, study_notes
    )
    values (
      v_uid, p_language, p_depth, p_course_first, v_goal, v_notes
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
      if sqlerrm in ('global_ai_disabled', 'account_ai_paused', 'memory_disabled') then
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
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', v_row.teaching_mode,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or v_row.teaching_mode <> 'exam_rigor'
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function course_ai._save_ai_tutor_preferences_impl(text, text, boolean, text, text)
  from public, anon, service_role;
grant execute on function course_ai._save_ai_tutor_preferences_impl(text, text, boolean, text, text)
  to authenticated;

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
begin
  return course_ai._save_ai_tutor_preferences_impl(
    p_language,
    p_depth,
    p_course_first,
    p_study_goal,
    p_study_notes
  );
end;
$$;

revoke all on function public.save_ai_tutor_preferences(text, text, boolean, text, text)
  from public, anon, service_role;
grant execute on function public.save_ai_tutor_preferences(text, text, boolean, text, text)
  to authenticated;

create or replace function course_ai.purge_owner_scoped_memory_on_clear()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
begin
  if v_uid is null then
    return null;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return null;
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  insert into course_ai.revoked_memory_events (owner_id, event_key_hash, revoked_at_epoch)
  select v_uid, sp.event_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, event_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select distinct v_uid, sp.source_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select v_uid, tp.detected_source_key_hash, v_next_epoch
    from public.ai_tutor_preferences tp
   where tp.owner_id = v_uid
     and tp.detected_source_key_hash is not null
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  delete from course_ai.scoped_preferences
   where owner_id = v_uid;

  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
  begin
    delete from public.ai_tutor_preferences
     where owner_id = v_uid;
  exception when others then
    perform set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);
    raise;
  end;
  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);

  return v_next_epoch;
end;
$$;

revoke all on function course_ai.purge_owner_scoped_memory_on_clear() from public, anon, service_role;
grant execute on function course_ai.purge_owner_scoped_memory_on_clear() to authenticated;

create or replace function public.clear_ai_tutor_preferences()
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
begin
  if v_uid is null then
    return null;
  end if;

  v_next_epoch := course_ai.purge_owner_scoped_memory_on_clear();
  if v_next_epoch is null then
    return null;
  end if;

  return jsonb_build_object(
    'cleared', true,
    'privacyEpoch', v_next_epoch
  );
end;
$$;

revoke all on function public.clear_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.clear_ai_tutor_preferences() to authenticated;

create or replace function public.disable_ai_memory_privacy()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, false, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    memory_enabled = false,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  insert into course_ai.revoked_memory_events (owner_id, event_key_hash, revoked_at_epoch)
  select v_uid, sp.event_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, event_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select distinct v_uid, sp.source_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select v_uid, tp.detected_source_key_hash, v_next_epoch
    from public.ai_tutor_preferences tp
   where tp.owner_id = v_uid
     and tp.detected_source_key_hash is not null
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  delete from course_ai.scoped_preferences where owner_id = v_uid;

  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
  begin
    delete from public.ai_tutor_preferences where owner_id = v_uid;
  exception when others then
    perform set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);
    raise;
  end;
  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);

  return jsonb_build_object(
    'status', 'disabled',
    'privacyEpoch', v_next_epoch,
    'memoryEnabled', false
  );
end;
$$;

revoke all on function public.disable_ai_memory_privacy() from public, anon, service_role;
grant execute on function public.disable_ai_memory_privacy() to authenticated;

create or replace function public.save_ai_tutor_profile_v2(
  p_academic_level text,
  p_teaching_mode text,
  p_rigor_habits text[],
  p_auto_learn boolean default true,
  p_reset_level_auto boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_habits text[] := coalesce(p_rigor_habits, array[]::text[]);
  v_reset boolean := coalesce(p_reset_level_auto, false);
  v_block text;
  v_memory_enabled boolean;
  v_privacy_epoch bigint;
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if p_academic_level is null or p_academic_level not in ('lycee', 'bac', 'prepa', 'licence', 'master', 'ingenieur') then
    return jsonb_build_object('error', 'invalid_academic_level');
  end if;
  if p_teaching_mode is null or p_teaching_mode not in ('exam_rigor', 'guided_hints', 'concept_first', 'direct') then
    return jsonb_build_object('error', 'invalid_teaching_mode');
  end if;
  if cardinality(v_habits) > 4
     or not (v_habits <@ array['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation']::text[]) then
    return jsonb_build_object('error', 'invalid_rigor_habits');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  select ops.memory_enabled, ops.privacy_epoch
    into v_memory_enabled, v_privacy_epoch
    from course_ai.owner_privacy_state ops
   where ops.owner_id = v_uid;

  if coalesce(v_memory_enabled, true) is false then
    return jsonb_build_object('error', 'memory_disabled');
  end if;
  v_privacy_epoch := coalesce(v_privacy_epoch, 0);

  begin
    if v_reset then
      insert into public.ai_tutor_preferences (
        owner_id, language, depth, course_first,
        academic_level, academic_level_source, detected_track, detected_source, detected_confidence, detected_source_key_hash,
        teaching_mode, rigor_habits, auto_learn
      )
      values (
        v_uid, 'fr', 'standard', true,
        'licence', 'default', '', '', 0, null,
        p_teaching_mode, v_habits, coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = 'fr',
        depth = 'standard',
        course_first = true,
        academic_level = 'licence',
        academic_level_source = 'default',
        detected_track = '',
        detected_source = '',
        detected_confidence = 0,
        detected_source_key_hash = null,
        teaching_mode = excluded.teaching_mode,
        rigor_habits = excluded.rigor_habits,
        auto_learn = excluded.auto_learn
      returning * into v_row;
    else
      insert into public.ai_tutor_preferences (
        owner_id, language, depth, course_first,
        academic_level, academic_level_source, detected_track, detected_source, detected_confidence, detected_source_key_hash,
        teaching_mode, rigor_habits, auto_learn
      )
      values (
        v_uid, 'auto', 'auto', true,
        p_academic_level, 'user_override', '', '', 0, null,
        p_teaching_mode, v_habits, coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = 'auto',
        depth = 'auto',
        course_first = true,
        academic_level = excluded.academic_level,
        academic_level_source = 'user_override',
        detected_track = '',
        detected_source = '',
        detected_confidence = 0,
        detected_source_key_hash = null,
        teaching_mode = excluded.teaching_mode,
        rigor_habits = excluded.rigor_habits,
        auto_learn = excluded.auto_learn
      returning * into v_row;
    end if;
  exception
    when insufficient_privilege then
      if sqlerrm in ('global_ai_disabled', 'account_ai_paused', 'memory_disabled') then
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
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', v_row.teaching_mode,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or v_row.teaching_mode <> 'exam_rigor'
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function public.save_ai_tutor_profile_v2(text, text, text[], boolean, boolean)
  from public, anon, service_role;
grant execute on function public.save_ai_tutor_profile_v2(text, text, text[], boolean, boolean)
  to authenticated;

create or replace function public.apply_detected_student_context(
  p_academic_level text,
  p_detected_track text,
  p_detected_source text,
  p_confidence numeric,
  p_expected_epoch bigint,
  p_source_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_track text := btrim(coalesce(p_detected_track, ''));
  v_source text := btrim(coalesce(p_detected_source, ''));
  v_source_key text := btrim(coalesce(p_source_key, ''));
  v_conf numeric(3,2);
  v_source_hash bytea;
  v_block text;
  v_existing public.ai_tutor_preferences;
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if p_academic_level is null or p_academic_level not in ('lycee', 'bac', 'prepa', 'licence', 'master', 'ingenieur') then
    return jsonb_build_object('error', 'invalid_academic_level');
  end if;
  if v_source not in ('chat', 'timetable', 'documents', 'subjects') then
    return jsonb_build_object('error', 'invalid_detected_source');
  end if;
  if char_length(v_track) > 120 or v_track ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_detected_track');
  end if;
  if p_confidence is null or p_confidence < 0 or p_confidence > 1 then
    return jsonb_build_object('error', 'invalid_confidence');
  end if;
  if char_length(v_source_key) not between 1 and 128 or v_source_key ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_source_key');
  end if;
  if p_expected_epoch is null or p_expected_epoch < 0 then
    return jsonb_build_object('error', 'invalid_privacy_epoch');
  end if;

  v_conf := round(p_confidence::numeric, 2);
  v_source_hash := course_ai.privacy_key_hash(v_source_key);

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('applied', false, 'skipped', v_block);
  end if;

  if not course_ai.can_publish_for_privacy_epoch(v_uid, p_expected_epoch) then
    return jsonb_build_object('applied', false, 'skipped', 'privacy_epoch_mismatch');
  end if;

  if exists (
    select 1 from course_ai.revoked_memory_sources rms
     where rms.owner_id = v_uid
       and rms.source_key_hash = v_source_hash
  ) then
    return jsonb_build_object('applied', false, 'skipped', 'source_revoked');
  end if;

  select * into v_existing
    from public.ai_tutor_preferences
   where owner_id = v_uid
   for update;

  if found then
    if v_existing.academic_level_source = 'user_override' then
      return jsonb_build_object('applied', false, 'skipped', 'user_override');
    end if;
    if v_existing.academic_level_source = 'auto_detected' and v_conf < v_existing.detected_confidence then
      return jsonb_build_object('applied', false, 'skipped', 'lower_confidence');
    end if;
  end if;

  begin
    insert into public.ai_tutor_preferences (
      owner_id, academic_level, academic_level_source,
      detected_track, detected_source, detected_confidence, detected_source_key_hash,
      auto_learn
    )
    values (
      v_uid, p_academic_level, 'auto_detected',
      v_track, v_source, v_conf, v_source_hash,
      true
    )
    on conflict (owner_id) do update set
      academic_level = excluded.academic_level,
      academic_level_source = 'auto_detected',
      detected_track = excluded.detected_track,
      detected_source = excluded.detected_source,
      detected_confidence = excluded.detected_confidence,
      detected_source_key_hash = excluded.detected_source_key_hash
    returning * into v_row;
  exception
    when insufficient_privilege then
      return jsonb_build_object('applied', false, 'skipped', sqlerrm);
  end;

  return jsonb_build_object(
    'applied', true,
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'privacyEpoch', p_expected_epoch
  );
end;
$$;

revoke all on function public.apply_detected_student_context(text, text, text, numeric, bigint, text)
  from public, anon, service_role;
grant execute on function public.apply_detected_student_context(text, text, text, numeric, bigint, text)
  to authenticated;

create or replace function public.set_student_memory_enabled(p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
begin
  if v_uid is null then
    return jsonb_build_object('error', 'unauthenticated');
  end if;
  if p_enabled is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if p_enabled is false then
    return public.disable_ai_memory_privacy();
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('error', 'unauthenticated');
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    memory_enabled = true,
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  return jsonb_build_object(
    'status', 'enabled',
    'memoryEnabled', true,
    'privacyEpoch', v_next_epoch
  );
end;
$$;

revoke all on function public.set_student_memory_enabled(boolean) from public, anon, service_role;
grant execute on function public.set_student_memory_enabled(boolean) to authenticated;

create or replace function public.save_student_scoped_memory(
  p_pref_key text,
  p_summary text,
  p_subject_id uuid default null,
  p_subject_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_key text := btrim(coalesce(p_pref_key, ''));
  v_val text := btrim(coalesce(p_summary, ''));
  v_label text := nullif(btrim(coalesce(p_subject_label, '')), '');
  v_state record;
  v_next_seq bigint;
  v_event_key text;
  v_source_key text;
  v_event_hash bytea;
  v_source_hash bytea;
  v_digest bytea;
  v_subject_ok boolean;
  v_block text;
begin
  if v_uid is null then
    return jsonb_build_object('error', 'unauthenticated');
  end if;
  if char_length(v_key) not between 1 and 64 then
    return jsonb_build_object('error', 'invalid_pref_key');
  end if;
  if char_length(v_val) not between 2 and 140 or v_val ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_summary');
  end if;
  if v_label is not null and char_length(v_label) > 120 then
    return jsonb_build_object('error', 'invalid_subject_label');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('error', 'unauthenticated');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  if p_subject_id is not null then
    select exists(
      select 1 from public.subjects s
       where s.id = p_subject_id and s.owner_id = v_uid
    ) into v_subject_ok;
    if not v_subject_ok then
      return jsonb_build_object('error', 'subject_not_found');
    end if;
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 0, true, clock_timestamp())
  on conflict (owner_id) do nothing;

  select privacy_epoch, memory_enabled
    into v_state
    from course_ai.owner_privacy_state
   where owner_id = v_uid
   for update;

  if v_state.memory_enabled is false then
    return jsonb_build_object('error', 'memory_disabled');
  end if;

  select greatest(
    coalesce((select max(seq) from course_ai.scoped_preferences where owner_id = v_uid and pref_key = v_key), 0),
    coalesce((select max_seq from course_ai.preference_key_watermarks where owner_id = v_uid and pref_key = v_key), 0)
  ) + 1 into v_next_seq;

  v_event_key := 'student-mem:' || v_key || ':' || v_next_seq::text || ':' || extract(epoch from clock_timestamp())::text;
  v_source_key := 'student-explicit:' || v_key || ':' || v_next_seq::text;
  v_event_hash := course_ai.privacy_key_hash(v_event_key);
  v_source_hash := course_ai.privacy_key_hash(v_source_key);
  v_digest := sha256(convert_to(jsonb_build_array(v_key, v_val, v_next_seq, v_state.privacy_epoch)::text, 'UTF8'));

  delete from course_ai.revoked_preference_keys
   where owner_id = v_uid and pref_key = v_key;

  insert into course_ai.scoped_preferences (
    owner_id, event_key_hash, payload_digest, pref_key, pref_value,
    source_key_hash, seq, privacy_epoch, explicit_consent, subject_id, subject_label
  )
  values (
    v_uid, v_event_hash, v_digest, v_key, v_val,
    v_source_hash, v_next_seq, v_state.privacy_epoch, true, p_subject_id, v_label
  );

  insert into course_ai.preference_key_watermarks (owner_id, pref_key, max_seq)
  values (v_uid, v_key, v_next_seq)
  on conflict (owner_id, pref_key) do update set
    max_seq = greatest(course_ai.preference_key_watermarks.max_seq, excluded.max_seq);

  return jsonb_build_object(
    'status', 'saved',
    'prefKey', v_key,
    'summary', v_val,
    'subjectId', p_subject_id,
    'subjectLabel', v_label,
    'seq', v_next_seq,
    'privacyEpoch', v_state.privacy_epoch
  );
end;
$$;

revoke all on function public.save_student_scoped_memory(text, text, uuid, text) from public, anon, service_role;
grant execute on function public.save_student_scoped_memory(text, text, uuid, text) to authenticated;

create or replace function public.save_auto_detected_scoped_memory(
  p_pref_key text,
  p_summary text,
  p_subject_id uuid default null,
  p_subject_label text default null,
  p_expected_epoch bigint default 0,
  p_source_key text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_key text := btrim(coalesce(p_pref_key, ''));
  v_val text := btrim(coalesce(p_summary, ''));
  v_label text := nullif(btrim(coalesce(p_subject_label, '')), '');
  v_source_key text := btrim(coalesce(p_source_key, ''));
  v_next_seq bigint;
  v_event_key text;
  v_event_hash bytea;
  v_source_hash bytea;
  v_digest bytea;
  v_subject_ok boolean;
  v_block text;
begin
  if v_uid is null then
    return jsonb_build_object('error', 'unauthenticated');
  end if;
  if char_length(v_key) not between 1 and 64 then
    return jsonb_build_object('error', 'invalid_pref_key');
  end if;
  if char_length(v_val) not between 2 and 140 or v_val ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_summary');
  end if;
  if v_label is not null and char_length(v_label) > 120 then
    return jsonb_build_object('error', 'invalid_subject_label');
  end if;
  if char_length(v_source_key) not between 1 and 128 or v_source_key ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_source_key');
  end if;
  if p_expected_epoch is null or p_expected_epoch < 0 then
    return jsonb_build_object('error', 'invalid_privacy_epoch');
  end if;

  v_source_hash := course_ai.privacy_key_hash(v_source_key);

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('error', 'unauthenticated');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('status', 'skipped', 'skipped', v_block);
  end if;

  if not course_ai.can_publish_for_privacy_epoch(v_uid, p_expected_epoch) then
    return jsonb_build_object('status', 'skipped', 'skipped', 'privacy_epoch_mismatch');
  end if;

  if exists (
    select 1 from course_ai.revoked_preference_keys rpk
     where rpk.owner_id = v_uid
       and rpk.pref_key = v_key
  ) then
    return jsonb_build_object('status', 'skipped', 'skipped', 'key_revoked');
  end if;

  if exists (
    select 1 from course_ai.revoked_memory_sources rms
     where rms.owner_id = v_uid
       and rms.source_key_hash = v_source_hash
  ) then
    return jsonb_build_object('status', 'skipped', 'skipped', 'source_revoked');
  end if;

  if p_subject_id is not null then
    select exists(
      select 1 from public.subjects s
       where s.id = p_subject_id and s.owner_id = v_uid
    ) into v_subject_ok;
    if not v_subject_ok then
      return jsonb_build_object('error', 'subject_not_found');
    end if;
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 0, true, clock_timestamp())
  on conflict (owner_id) do nothing;

  select greatest(
    coalesce((select max(seq) from course_ai.scoped_preferences where owner_id = v_uid and pref_key = v_key), 0),
    coalesce((select max_seq from course_ai.preference_key_watermarks where owner_id = v_uid and pref_key = v_key), 0)
  ) + 1 into v_next_seq;

  v_event_key := 'auto-mem:' || v_key || ':' || v_next_seq::text || ':' || extract(epoch from clock_timestamp())::text;
  v_event_hash := course_ai.privacy_key_hash(v_event_key);
  v_digest := sha256(convert_to(jsonb_build_array(v_key, v_val, v_next_seq, p_expected_epoch)::text, 'UTF8'));

  insert into course_ai.scoped_preferences (
    owner_id, event_key_hash, payload_digest, pref_key, pref_value,
    source_key_hash, seq, privacy_epoch, explicit_consent, subject_id, subject_label
  )
  values (
    v_uid, v_event_hash, v_digest, v_key, v_val,
    v_source_hash, v_next_seq, p_expected_epoch, false, p_subject_id, v_label
  );

  insert into course_ai.preference_key_watermarks (owner_id, pref_key, max_seq)
  values (v_uid, v_key, v_next_seq)
  on conflict (owner_id, pref_key) do update set
    max_seq = greatest(course_ai.preference_key_watermarks.max_seq, excluded.max_seq);

  return jsonb_build_object(
    'status', 'saved',
    'prefKey', v_key,
    'summary', v_val,
    'subjectId', p_subject_id,
    'subjectLabel', v_label,
    'seq', v_next_seq,
    'privacyEpoch', p_expected_epoch
  );
end;
$$;

revoke all on function public.save_auto_detected_scoped_memory(text, text, uuid, text, bigint, text)
  from public, anon, service_role;
grant execute on function public.save_auto_detected_scoped_memory(text, text, uuid, text, bigint, text)
  to authenticated;

create or replace function public.write_scoped_ai_preference(
  p_event_key text,
  p_pref_key text,
  p_pref_value text,
  p_seq bigint,
  p_expected_epoch bigint,
  p_source_key text,
  p_explicit_fresh boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_state course_ai.owner_privacy_state;
  v_event_hash bytea;
  v_source_hash bytea;
  v_payload_digest bytea;
  v_existing course_ai.scoped_preferences;
  v_max_seq bigint;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  if p_event_key is null or char_length(btrim(p_event_key)) not between 1 and 128
     or p_pref_key is null or char_length(btrim(p_pref_key)) not between 1 and 64
     or p_pref_value is null or char_length(p_pref_value) not between 1 and 500
     or p_source_key is null or char_length(btrim(p_source_key)) not between 1 and 128
     or p_seq is null or p_seq < 1
     or p_expected_epoch is null or p_expected_epoch < 0 then
    return jsonb_build_object('status', 'denied', 'error', 'invalid_request');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('status', 'denied', 'error', v_block);
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled)
  values (v_uid, 0, true)
  on conflict (owner_id) do nothing;

  select * into v_state
    from course_ai.owner_privacy_state
   where owner_id = v_uid
     for update;

  if not v_state.memory_enabled then
    return jsonb_build_object('status', 'denied', 'error', 'memory_disabled');
  end if;
  if p_expected_epoch <> v_state.privacy_epoch then
    return jsonb_build_object('status', 'denied', 'error', 'privacy_epoch_mismatch', 'currentEpoch', v_state.privacy_epoch);
  end if;

  v_event_hash := course_ai.privacy_key_hash(btrim(p_event_key));
  v_source_hash := course_ai.privacy_key_hash(btrim(p_source_key));

  if exists (
    select 1 from course_ai.revoked_memory_events
     where owner_id = v_uid and event_key_hash = v_event_hash
  ) then
    return jsonb_build_object('status', 'denied', 'error', 'event_revoked');
  end if;

  if exists (
    select 1 from course_ai.revoked_memory_sources
     where owner_id = v_uid and source_key_hash = v_source_hash
  ) then
    return jsonb_build_object('status', 'denied', 'error', 'source_revoked');
  end if;

  v_payload_digest := sha256(
    convert_to(
      jsonb_build_array(btrim(p_pref_key), p_pref_value, p_seq, p_expected_epoch, btrim(p_source_key), coalesce(p_explicit_fresh, false))::text,
      'UTF8'
    )
  );

  select * into v_existing
    from course_ai.scoped_preferences
   where owner_id = v_uid and event_key_hash = v_event_hash;
  if found then
    if v_existing.payload_digest = v_payload_digest then
      return jsonb_build_object('status', 'duplicate', 'privacyEpoch', v_state.privacy_epoch);
    end if;
    return jsonb_build_object('status', 'collision', 'error', 'idempotency_payload_mismatch');
  end if;

  if exists (
    select 1 from course_ai.revoked_preference_keys
     where owner_id = v_uid and pref_key = btrim(p_pref_key)
  ) and coalesce(p_explicit_fresh, false) is not true then
    return jsonb_build_object('status', 'denied', 'error', 'key_revoked_reconsent_required');
  end if;

  select greatest(
    coalesce((select max(seq) from course_ai.scoped_preferences where owner_id = v_uid and pref_key = btrim(p_pref_key)), 0),
    coalesce((select max_seq from course_ai.preference_key_watermarks where owner_id = v_uid and pref_key = btrim(p_pref_key)), 0)
  ) into v_max_seq;
  if p_seq <= v_max_seq then
    return jsonb_build_object('status', 'stale', 'latestSeq', v_max_seq);
  end if;

  if coalesce(p_explicit_fresh, false) is true then
    delete from course_ai.revoked_preference_keys
     where owner_id = v_uid and pref_key = btrim(p_pref_key);
  end if;

  insert into course_ai.scoped_preferences (
    owner_id, event_key_hash, payload_digest, pref_key, pref_value,
    source_key_hash, seq, privacy_epoch, explicit_consent
  )
  values (
    v_uid, v_event_hash, v_payload_digest, btrim(p_pref_key), p_pref_value,
    v_source_hash, p_seq, v_state.privacy_epoch, coalesce(p_explicit_fresh, false)
  );

  insert into course_ai.preference_key_watermarks (owner_id, pref_key, max_seq)
  values (v_uid, btrim(p_pref_key), p_seq)
  on conflict (owner_id, pref_key) do update set
    max_seq = greatest(course_ai.preference_key_watermarks.max_seq, excluded.max_seq);

  return jsonb_build_object(
    'status', 'committed',
    'privacyEpoch', v_state.privacy_epoch,
    'prefKey', btrim(p_pref_key),
    'seq', p_seq
  );
end;
$$;

revoke all on function public.write_scoped_ai_preference(text, text, text, bigint, bigint, text, boolean)
  from public, anon, service_role;
grant execute on function public.write_scoped_ai_preference(text, text, text, bigint, bigint, text, boolean)
  to authenticated;

create or replace function public.revoke_ai_preference_key(
  p_pref_key text,
  p_source_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
  v_deleted integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;
  if p_pref_key is null or char_length(btrim(p_pref_key)) not between 1 and 64 then
    return jsonb_build_object('status', 'denied', 'error', 'invalid_request');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  insert into course_ai.revoked_memory_events (owner_id, event_key_hash, revoked_at_epoch)
  select v_uid, sp.event_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid and sp.pref_key = btrim(p_pref_key)
  on conflict (owner_id, event_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select distinct v_uid, sp.source_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid and sp.pref_key = btrim(p_pref_key)
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  if p_source_key is not null and char_length(btrim(p_source_key)) between 1 and 128 then
    insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
    values (v_uid, course_ai.privacy_key_hash(btrim(p_source_key)), v_next_epoch)
    on conflict (owner_id, source_key_hash) do update set
      revoked_at_epoch = excluded.revoked_at_epoch,
      revoked_at = clock_timestamp();
  end if;

  insert into course_ai.revoked_preference_keys (owner_id, pref_key, revoked_at_epoch)
  values (v_uid, btrim(p_pref_key), v_next_epoch)
  on conflict (owner_id, pref_key) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  delete from course_ai.scoped_preferences
   where owner_id = v_uid and pref_key = btrim(p_pref_key);
  get diagnostics v_deleted = row_count;

  return jsonb_build_object(
    'status', 'revoked',
    'privacyEpoch', v_next_epoch,
    'purgedRows', v_deleted
  );
end;
$$;

revoke all on function public.revoke_ai_preference_key(text, text) from public, anon, service_role;
grant execute on function public.revoke_ai_preference_key(text, text) to authenticated;
