-- Autonomous Context-Aware AI Assistant, Privacy-Fenced Provenance,
-- Onboarding Timetable Category ('schedule'), and Curriculum Proposals (create_subject, create_chapter).
--
-- Security & compatibility invariants:
-- 1. Forward-only CHECK widenings (documents_category_valid, ai_action_proposals_kind_valid,
--    ai_action_proposals_result_valid).
-- 2. Provenance columns on public.ai_tutor_preferences are protected by a BEFORE INSERT OR UPDATE
--    trigger (guard_ai_tutor_preferences_provenance) so direct PostgREST writes cannot spoof
--    auto-detection metadata while get_ai_tutor_preferences / save_ai_tutor_preferences /
--    clear_ai_tutor_preferences remain SECURITY INVOKER.
-- 3. course_ai.get_live_owner_privacy_epoch() is a 0-arg helper that does not collide with
--    internal course_ai.get_owner_privacy_epoch(uuid).
-- 4. clear_ai_tutor_preferences() and disable_ai_memory_privacy() tombstone detected_source_key_hash
--    into course_ai.revoked_memory_sources before deleting ai_tutor_preferences, with single epoch bump
--    and immediate GUC reset.
-- 5. Exact TS <-> PG17 SHA-256 parity, FOR UPDATE subject lock, bigint overflow guard,
--    unique_violation -> chapter_number_conflict, ON CONFLICT DO NOTHING idempotency, and REVOKE ALL.

-- ============================================================================
-- 1. Widen public.documents category constraint for onboarding timetables
-- ============================================================================

alter table public.documents
  drop constraint if exists documents_category_valid;

alter table public.documents
  add constraint documents_category_valid check (
    category in ('course_notes', 'problem_set', 'past_exam', 'summary', 'schedule')
  );

-- ============================================================================
-- 2. Provenance columns & spoof-protection trigger on public.ai_tutor_preferences
-- ============================================================================

alter table public.ai_tutor_preferences
  add column if not exists academic_level_source text not null default 'default',
  add column if not exists detected_track text not null default '',
  add column if not exists detected_source text not null default '',
  add column if not exists detected_confidence numeric(3,2) not null default 0,
  add column if not exists detected_source_key_hash bytea;

alter table public.ai_tutor_preferences
  alter column auto_learn set default true;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_level_source_valid'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_level_source_valid
      check (academic_level_source in ('default', 'auto_detected', 'user_override'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_detected_track_valid'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_detected_track_valid
      check (char_length(detected_track) <= 120);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_detected_source_valid'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_detected_source_valid
      check (char_length(detected_source) <= 64);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_detected_confidence_valid'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_detected_confidence_valid
      check (detected_confidence >= 0 and detected_confidence <= 1);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_detected_source_hash_valid'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_detected_source_hash_valid
      check (detected_source_key_hash is null or octet_length(detected_source_key_hash) = 32);
  end if;
end $$;

create or replace function course_ai.guard_ai_tutor_preferences_provenance()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Allow superuser maintenance/restore operations verbatim (matching guard_ai_tutor_preferences_memory_enabled)
  if coalesce(current_setting('role', true), 'none') in ('none', 'postgres')
     and session_user = 'postgres' then
    return new;
  end if;

  if current_setting('course_ai.allow_provenance_write', true) = '1' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.academic_level_source is distinct from 'default'
       or new.detected_track is distinct from ''
       or new.detected_source is distinct from ''
       or new.detected_confidence is distinct from 0
       or new.detected_source_key_hash is not null then
      raise exception 'provenance_write_forbidden' using errcode = '42501';
    end if;
  elsif tg_op = 'UPDATE' then
    if new.academic_level_source is distinct from old.academic_level_source
       or new.detected_track is distinct from old.detected_track
       or new.detected_source is distinct from old.detected_source
       or new.detected_confidence is distinct from old.detected_confidence
       or new.detected_source_key_hash is distinct from old.detected_source_key_hash then
      raise exception 'provenance_write_forbidden' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function course_ai.guard_ai_tutor_preferences_provenance()
  from public, anon, authenticated, service_role;

drop trigger if exists guard_ai_tutor_preferences_provenance on public.ai_tutor_preferences;
create trigger guard_ai_tutor_preferences_provenance
  before insert or update on public.ai_tutor_preferences
  for each row execute function course_ai.guard_ai_tutor_preferences_provenance();

-- ============================================================================
-- 3. Privacy epoch helper, clear/pause tombstone hardening, and memory RPCs
-- ============================================================================

create or replace function course_ai.get_live_owner_privacy_epoch()
returns bigint
language plpgsql
stable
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

-- Update purge_owner_scoped_memory_on_clear() to tombstone detected_source_key_hash
-- and suppress the duplicate delete-trigger epoch bump before clear_ai_tutor_preferences() deletes the row.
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

  -- Tombstone any auto-detected provenance source key from ai_tutor_preferences BEFORE deletion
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

  -- Prevent duplicate epoch increment when caller immediately deletes public.ai_tutor_preferences
  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);

  return v_next_epoch;
end;
$$;

revoke all on function course_ai.purge_owner_scoped_memory_on_clear() from public, anon, service_role;
grant execute on function course_ai.purge_owner_scoped_memory_on_clear() to authenticated;

-- Update disable_ai_memory_privacy() to also tombstone detected_source_key_hash and reset GUC cleanly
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

  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
  delete from course_ai.scoped_preferences where owner_id = v_uid;
  delete from public.ai_tutor_preferences where owner_id = v_uid;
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

-- Update SECURITY INVOKER get_ai_tutor_preferences() with provenance + privacyEpoch + autoLearn default true
create or replace function public.get_ai_tutor_preferences()
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_memory_enabled boolean := course_ai.get_owner_memory_enabled();
  v_privacy_epoch bigint := course_ai.get_live_owner_privacy_epoch();
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if v_memory_enabled is false then
    return jsonb_build_object(
      'language', 'fr',
      'depth', 'standard',
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', 'exam_rigor',
      'rigorHabits', array['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation']::text[],
      'autoLearn', false,
      'memoryEnabled', false,
      'privacyEpoch', v_privacy_epoch,
      'hasCustomMemory', false,
      'updatedAt', null
    );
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
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', 'exam_rigor',
      'rigorHabits', array['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation']::text[],
      'autoLearn', true,
      'memoryEnabled', true,
      'privacyEpoch', v_privacy_epoch,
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

revoke all on function public.get_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.get_ai_tutor_preferences() to authenticated;

-- Update SECURITY INVOKER save_ai_tutor_preferences() with matching provenance + hasCustomMemory + privacyEpoch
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
  v_privacy_epoch bigint := course_ai.get_live_owner_privacy_epoch();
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

revoke all on function public.save_ai_tutor_preferences(text, text, boolean, text, text) from public, anon, service_role;
grant execute on function public.save_ai_tutor_preferences(text, text, boolean, text, text) to authenticated;

-- Drop old 4-arg overload to prevent PostgREST overload ambiguity, then create single 5-arg SECURITY DEFINER RPC
drop function if exists public.save_ai_tutor_profile_v2(text, text, text[], boolean);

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

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  if course_ai.get_owner_memory_enabled() is false then
    return jsonb_build_object('error', 'memory_disabled');
  end if;

  v_privacy_epoch := course_ai.get_live_owner_privacy_epoch();

  perform set_config('course_ai.allow_provenance_write', '1', true);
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
      perform set_config('course_ai.allow_provenance_write', '0', true);
      if sqlerrm in ('global_ai_disabled', 'account_ai_paused', 'memory_disabled') then
        return jsonb_build_object('error', sqlerrm);
      end if;
      raise;
    when others then
      perform set_config('course_ai.allow_provenance_write', '0', true);
      raise;
  end;
  perform set_config('course_ai.allow_provenance_write', '0', true);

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

-- Update SECURITY INVOKER clear_ai_tutor_preferences(): purge & tombstone FIRST, then delete, then reset GUC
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

  delete from public.ai_tutor_preferences
   where owner_id = v_uid;

  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '0', true);

  return jsonb_build_object(
    'cleared', true,
    'privacyEpoch', v_next_epoch
  );
end;
$$;

revoke all on function public.clear_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.clear_ai_tutor_preferences() to authenticated;

-- Privacy-fenced auto-detected student context persistence (never overwrites user_override or revocations)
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

  perform set_config('course_ai.allow_provenance_write', '1', true);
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
      perform set_config('course_ai.allow_provenance_write', '0', true);
      return jsonb_build_object('applied', false, 'skipped', sqlerrm);
    when others then
      perform set_config('course_ai.allow_provenance_write', '0', true);
      raise;
  end;
  perform set_config('course_ai.allow_provenance_write', '0', true);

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

-- Privacy-fenced auto-detected scoped memory persistence (refuses revoked keys/sources without deleting revocations!)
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

-- ============================================================================
-- 4. Update GDPR account export projection (excluding detected_source_key_hash)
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
    'flashcards','scoped_preferences'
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
    + coalesce(octet_length(privacy_consent::text),0);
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
    'records',records,
    'next',case when more then last_key end
  );
end $$;

-- ============================================================================
-- 5. Widen ai_action_proposals for create_subject & create_chapter
-- ============================================================================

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
      'create_flashcard',
      'create_subject',
      'create_chapter'
    )
  );

alter table public.ai_action_proposals
  drop constraint if exists ai_action_proposals_result_valid;

alter table public.ai_action_proposals
  add constraint ai_action_proposals_result_valid check (
    (
      status = 'confirmed'
      and result_entity_type in ('task', 'calendar_event', 'flashcard', 'subject', 'chapter')
      and result_entity_id is not null
      and confirmed_at is not null
      and cancelled_at is null
    )
    or (
      status = 'cancelled'
      and result_entity_type is null
      and result_entity_id is null
      and confirmed_at is null
      and cancelled_at is not null
    )
    or (
      status in ('pending', 'expired')
      and result_entity_type is null
      and result_entity_id is null
      and confirmed_at is null
      and cancelled_at is null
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
  v_trim_ws constant text := E' \t\r\n\x0b\x0c\u00A0\u202F\uFEFF';
  v_summary text := btrim(coalesce(p_summary, ''), v_trim_ws);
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
  v_name text;
  v_color text;
  v_professor text;
  v_coeff_raw numeric;
  v_coefficient numeric;
  v_level text;
  v_difficulty text;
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
    'create_task', 'refine_task', 'decompose_task',
    'create_session', 'create_exam', 'create_flashcard',
    'create_subject', 'create_chapter'
  ) then
    return jsonb_build_object('error', 'invalid_action_kind');
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    return jsonb_build_object('error', 'invalid_payload');
  end if;
  if char_length(v_summary) < 1 or char_length(v_summary) > 240 or v_summary ~ E'[\x01-\x1f\x7f]' then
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

  elsif p_action_kind = 'create_flashcard' then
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

  elsif p_action_kind = 'create_subject' then
    if not (p_payload ? 'name') or jsonb_typeof(p_payload->'name') <> 'string' then
      return jsonb_build_object('error', 'invalid_subject_name');
    end if;
    v_name := btrim(p_payload->>'name', v_trim_ws);
    if char_length(v_name) < 1 or char_length(v_name) > 120 or v_name ~ E'[\x01-\x1f\x7f]' then
      return jsonb_build_object('error', 'invalid_subject_name');
    end if;

    if p_payload ? 'coefficient' and jsonb_typeof(p_payload->'coefficient') <> 'null' then
      if jsonb_typeof(p_payload->'coefficient') <> 'number' then
        return jsonb_build_object('error', 'invalid_subject_coefficient');
      end if;
      begin
        v_coeff_raw := (p_payload->>'coefficient')::numeric;
      exception when others then
        return jsonb_build_object('error', 'invalid_subject_coefficient');
      end;
      if v_coeff_raw < 0.5 or v_coeff_raw > 20 then
        return jsonb_build_object('error', 'invalid_subject_coefficient');
      end if;
      v_coefficient := pg_catalog.trim_scale(round(v_coeff_raw * 2) / 2.0);
    else
      v_coefficient := 3;
    end if;

    if p_payload ? 'color' and jsonb_typeof(p_payload->'color') <> 'null' then
      if jsonb_typeof(p_payload->'color') <> 'string' then
        return jsonb_build_object('error', 'invalid_subject_color');
      end if;
      v_color := upper(btrim(p_payload->>'color', v_trim_ws));
      if v_color !~ '^#[0-9A-F]{6}$' then
        return jsonb_build_object('error', 'invalid_subject_color');
      end if;
    else
      v_color := '#3B82F6';
    end if;

    if p_payload ? 'professor' and jsonb_typeof(p_payload->'professor') <> 'null' then
      if jsonb_typeof(p_payload->'professor') <> 'string' then
        return jsonb_build_object('error', 'invalid_subject_professor');
      end if;
      v_professor := nullif(btrim(p_payload->>'professor', v_trim_ws), '');
      if v_professor is not null and (char_length(v_professor) > 240 or v_professor ~ E'[\x01-\x1f\x7f]') then
        return jsonb_build_object('error', 'invalid_subject_professor');
      end if;
    else
      v_professor := null;
    end if;

    select row_to_json(sub)::text into v_canonical_text
      from (
        select
          v_coefficient as "coefficient",
          v_color as "color",
          v_name as "name",
          v_professor as "professor"
      ) sub;

  elsif p_action_kind = 'create_chapter' then
    if not (p_payload ? 'subjectId') or jsonb_typeof(p_payload->'subjectId') <> 'string' then
      return jsonb_build_object('error', 'subject_required_for_chapter');
    end if;
    v_subject_text := nullif(btrim(p_payload->>'subjectId', v_trim_ws), '');
    if v_subject_text is null
       or v_subject_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'invalid_subject_id');
    end if;
    v_subject_id := v_subject_text::uuid;
    if not exists (
      select 1 from public.subjects where id = v_subject_id and owner_id = v_uid
    ) then
      return jsonb_build_object('error', 'subject_not_found');
    end if;

    if not (p_payload ? 'title') or jsonb_typeof(p_payload->'title') <> 'string' then
      return jsonb_build_object('error', 'invalid_chapter_title');
    end if;
    v_title := btrim(p_payload->>'title', v_trim_ws);
    if char_length(v_title) < 1 or char_length(v_title) > 240 or v_title ~ E'[\x01-\x1f\x7f]' then
      return jsonb_build_object('error', 'invalid_chapter_title');
    end if;

    if p_payload ? 'number' and jsonb_typeof(p_payload->'number') <> 'null' then
      if jsonb_typeof(p_payload->'number') <> 'number'
         or (p_payload->>'number') !~ '^[1-9][0-9]{0,2}$' then
        return jsonb_build_object('error', 'invalid_chapter_number');
      end if;
      v_chapter_number := (p_payload->>'number')::integer;
    else
      v_chapter_number := null;
    end if;

    if p_payload ? 'level' and jsonb_typeof(p_payload->'level') <> 'null' then
      if jsonb_typeof(p_payload->'level') <> 'string' then
        return jsonb_build_object('error', 'invalid_chapter_level');
      end if;
      v_level := btrim(p_payload->>'level', v_trim_ws);
      if v_level not in ('not_started', 'beginner', 'intermediate', 'mastered') then
        return jsonb_build_object('error', 'invalid_chapter_level');
      end if;
    else
      v_level := 'not_started';
    end if;

    if p_payload ? 'difficulty' and jsonb_typeof(p_payload->'difficulty') <> 'null' then
      if jsonb_typeof(p_payload->'difficulty') <> 'string' then
        return jsonb_build_object('error', 'invalid_chapter_difficulty');
      end if;
      v_difficulty := btrim(p_payload->>'difficulty', v_trim_ws);
      if v_difficulty not in ('easy', 'medium', 'hard') then
        return jsonb_build_object('error', 'invalid_chapter_difficulty');
      end if;
    else
      v_difficulty := null;
    end if;

    if p_payload ? 'description' and jsonb_typeof(p_payload->'description') <> 'null' then
      if jsonb_typeof(p_payload->'description') <> 'string' then
        return jsonb_build_object('error', 'invalid_description');
      end if;
      v_description := nullif(
        btrim(regexp_replace(p_payload->>'description', E'\r\n?', E'\n', 'g'), v_trim_ws),
        ''
      );
      if v_description is not null
         and (char_length(v_description) > 2000 or v_description ~ E'[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]') then
        return jsonb_build_object('error', 'invalid_description');
      end if;
    else
      v_description := null;
    end if;

    select row_to_json(sub)::text into v_canonical_text
      from (
        select
          v_description as "description",
          v_difficulty as "difficulty",
          v_level as "level",
          v_chapter_number as "number",
          v_subject_id as "subjectId",
          v_title as "title"
      ) sub;

  else
    return jsonb_build_object('error', 'invalid_action_kind');
  end if;

  v_canonical_json := v_canonical_text::jsonb;
  v_payload_sha := encode(sha256(convert_to(v_canonical_text, 'UTF8')), 'hex');

  -- Idempotency check BEFORE 25-pending cap so replays always succeed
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
  on conflict (owner_id, client_request_id) do nothing
  returning * into v_row;

  if not found then
    select * into v_row
      from public.ai_action_proposals
     where owner_id = v_uid
       and client_request_id = v_req_id;
    if found and v_row.action_kind = p_action_kind and v_row.payload_sha256 = v_payload_sha then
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
  v_chapter_num_big bigint;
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

  elsif v_prop.action_kind = 'create_flashcard' then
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

  elsif v_prop.action_kind = 'create_subject' then
    insert into public.subjects (owner_id, name, color, coefficient, professor)
    values (
      v_uid,
      v_prop.payload->>'name',
      v_prop.payload->>'color',
      (v_prop.payload->>'coefficient')::numeric,
      v_prop.payload->>'professor'
    )
    returning id into v_entity_id;
    v_entity_type := 'subject';

  elsif v_prop.action_kind = 'create_chapter' then
    if v_subject_id is null then
      return jsonb_build_object('error', 'subject_required_for_chapter');
    end if;

    perform 1
      from public.subjects s
     where s.id = v_subject_id
       and s.owner_id = v_uid
     for update;

    if not found then
      return jsonb_build_object('error', 'subject_not_found');
    end if;

    if v_prop.payload ? 'number' and jsonb_typeof(v_prop.payload->'number') = 'number' then
      v_chapter_num_big := (v_prop.payload->>'number')::bigint;
    else
      select coalesce(max(c.number)::bigint, 0::bigint) + 1::bigint
        into v_chapter_num_big
        from public.chapters c
       where c.owner_id = v_uid
         and c.subject_id = v_subject_id;
    end if;

    if v_chapter_num_big < 1 or v_chapter_num_big > 2147483647 then
      return jsonb_build_object('error', 'chapter_number_conflict');
    end if;

    begin
      insert into public.chapters (
        owner_id, subject_id, number, title, description, level, difficulty
      )
      values (
        v_uid,
        v_subject_id,
        v_chapter_num_big::integer,
        v_prop.payload->>'title',
        v_prop.payload->>'description',
        v_prop.payload->>'level',
        v_prop.payload->>'difficulty'
      )
      returning id into v_entity_id;
    exception when unique_violation then
      return jsonb_build_object('error', 'chapter_number_conflict');
    end;

    v_entity_type := 'chapter';

  else
    return jsonb_build_object('error', 'invalid_action_kind');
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
