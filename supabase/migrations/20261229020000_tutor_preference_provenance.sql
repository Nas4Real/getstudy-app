-- GetStudy AI Assistant v2 (Slice 2): Explicit field-level preference provenance
-- and crisp adaptive defaults for new accounts without silently overwriting legacy users.
--
-- Audit Question #8 invariants:
--   1. Existing rows are backfilled with provenance = 'legacy_unknown' and keep their
--      saved teaching_mode / depth / rigor_habits untouched (zero silent overwrites).
--   2. New accounts default to adaptive clarity: depth = 'auto', teaching_mode = 'concept_first',
--      rigor_habits = ARRAY['use_course_notation'], with *_source = 'default'.
--   3. save_ai_tutor_profile_v2 keeps its exact 5-argument signature (schema-drift invariant).

alter table public.ai_tutor_preferences
  add column if not exists teaching_mode_source text not null default 'default',
  add column if not exists depth_source text not null default 'default',
  add column if not exists rigor_habits_source text not null default 'default';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_teaching_mode_source_check'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_teaching_mode_source_check
      check (teaching_mode_source in ('default', 'auto', 'user_selected', 'legacy_unknown'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_depth_source_check'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_depth_source_check
      check (depth_source in ('default', 'auto', 'user_selected', 'legacy_unknown'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'ai_tutor_preferences_rigor_habits_source_check'
  ) then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_rigor_habits_source_check
      check (rigor_habits_source in ('default', 'auto', 'user_selected', 'legacy_unknown'));
  end if;
end $$;

-- Preserve all pre-existing preference rows untouched and mark their field provenance explicitly.
update public.ai_tutor_preferences
set
  teaching_mode_source = 'legacy_unknown',
  depth_source = 'legacy_unknown',
  rigor_habits_source = 'legacy_unknown'
where teaching_mode_source = 'default'
  and depth_source = 'default'
  and rigor_habits_source = 'default';

-- Upgrade column defaults for newly created accounts to crisp, adaptive clarity.
alter table public.ai_tutor_preferences
  alter column depth set default 'auto',
  alter column teaching_mode set default 'concept_first',
  alter column rigor_habits set default array['use_course_notation']::text[];

create or replace function public.get_ai_tutor_preferences()
returns jsonb
language plpgsql
stable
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
      'depth', 'auto',
      'depthSource', 'default',
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', 'concept_first',
      'teachingModeSource', 'default',
      'rigorHabits', array['use_course_notation']::text[],
      'rigorHabitsSource', 'default',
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
      'depth', 'auto',
      'depthSource', 'default',
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', 'concept_first',
      'teachingModeSource', 'default',
      'rigorHabits', array['use_course_notation']::text[],
      'rigorHabitsSource', 'default',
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
    'depthSource', v_row.depth_source,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', v_row.teaching_mode,
    'teachingModeSource', v_row.teaching_mode_source,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'rigorHabitsSource', v_row.rigor_habits_source,
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth_source = 'user_selected'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or v_row.teaching_mode_source = 'user_selected'
      or v_row.rigor_habits_source = 'user_selected'
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

create or replace function course_ai._save_ai_tutor_preferences_impl(
  p_language text,
  p_depth text,
  p_course_first boolean,
  p_study_goal text default ''::text,
  p_study_notes text default ''::text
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
      owner_id, language, depth, depth_source, course_first, study_goal, study_notes
    )
    values (
      v_uid, p_language, p_depth, 'user_selected', p_course_first, v_goal, v_notes
    )
    on conflict (owner_id) do update set
      language = excluded.language,
      depth = excluded.depth,
      depth_source = 'user_selected',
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
    'depthSource', v_row.depth_source,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', v_row.teaching_mode,
    'teachingModeSource', v_row.teaching_mode_source,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'rigorHabitsSource', v_row.rigor_habits_source,
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth_source = 'user_selected'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or v_row.teaching_mode_source = 'user_selected'
      or v_row.rigor_habits_source = 'user_selected'
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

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
        owner_id, language, depth, depth_source, course_first,
        academic_level, academic_level_source, detected_track, detected_source, detected_confidence, detected_source_key_hash,
        teaching_mode, teaching_mode_source, rigor_habits, rigor_habits_source, auto_learn
      )
      values (
        v_uid, 'fr', 'auto', 'default', true,
        'licence', 'default', '', '', 0, null,
        p_teaching_mode, 'default', v_habits, 'default', coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = 'fr',
        depth = 'auto',
        depth_source = 'default',
        course_first = true,
        academic_level = 'licence',
        academic_level_source = 'default',
        detected_track = '',
        detected_source = '',
        detected_confidence = 0,
        detected_source_key_hash = null,
        teaching_mode = excluded.teaching_mode,
        teaching_mode_source = 'default',
        rigor_habits = excluded.rigor_habits,
        rigor_habits_source = 'default',
        auto_learn = excluded.auto_learn
      returning * into v_row;
    else
      insert into public.ai_tutor_preferences (
        owner_id, language, depth, depth_source, course_first,
        academic_level, academic_level_source, detected_track, detected_source, detected_confidence, detected_source_key_hash,
        teaching_mode, teaching_mode_source, rigor_habits, rigor_habits_source, auto_learn
      )
      values (
        v_uid, 'auto', 'auto', 'default', true,
        p_academic_level, 'user_override', '', '', 0, null,
        p_teaching_mode, 'user_selected', v_habits, 'user_selected', coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = 'auto',
        depth = 'auto',
        depth_source = 'default',
        course_first = true,
        academic_level = excluded.academic_level,
        academic_level_source = 'user_override',
        detected_track = '',
        detected_source = '',
        detected_confidence = 0,
        detected_source_key_hash = null,
        teaching_mode = excluded.teaching_mode,
        teaching_mode_source = 'user_selected',
        rigor_habits = excluded.rigor_habits,
        rigor_habits_source = 'user_selected',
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
    'depthSource', v_row.depth_source,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', v_row.teaching_mode,
    'teachingModeSource', v_row.teaching_mode_source,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'rigorHabitsSource', v_row.rigor_habits_source,
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth_source = 'user_selected'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or v_row.teaching_mode_source = 'user_selected'
      or v_row.rigor_habits_source = 'user_selected'
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;
