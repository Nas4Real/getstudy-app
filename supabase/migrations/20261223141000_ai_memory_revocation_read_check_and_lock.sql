-- Follow-up hardening from independent rigorous review:
-- 1. Read-only `public.is_ai_memory_source_revoked(p_source_key text)` so GET /api/assistant/preferences
--    never resurrects cleared or paused workspace/timetable sources in read-only UI previews.
-- 2. Serialize `public.save_ai_tutor_profile_v2` under per-owner advisory lock 551 so concurrent
--    disable_ai_memory_privacy() and save_ai_tutor_profile_v2() cannot interleave under READ COMMITTED.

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
    return false;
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

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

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
