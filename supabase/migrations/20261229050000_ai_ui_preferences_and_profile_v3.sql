-- GetStudy AI Master Plan v4.2 (PR 1): Separate non-personal UI preferences
-- (`public.ai_ui_preferences`) from revocable learning memory (`public.ai_tutor_preferences`),
-- add rolling-deploy-safe 9-arg `save_ai_tutor_profile_v3`, and preserve untouched fields in `v2`.
--
-- Audit guarantees enforced:
--   A04: UI preferences (language, depth, teaching_mode, examples_frequency) live in
--        `public.ai_ui_preferences`, completely decoupled from `disable_ai_memory_privacy()`
--        and `reconcile_privacy_tombstones()`.
--   F05: `save_ai_tutor_profile_v2` keeps its exact 5-arg single overload and preserves
--        untouched language/depth/auto_detected fields during rolling deploys;
--        `save_ai_tutor_profile_v3` is additive (9 args) and persists `examples_frequency`.

create table if not exists public.ai_ui_preferences (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  language text not null default 'auto'
    check (language in ('auto', 'fr', 'en', 'ar')),
  depth text not null default 'auto'
    check (depth in ('auto', 'concise', 'standard', 'detailed')),
  depth_source text not null default 'default'
    check (depth_source in ('default', 'auto', 'user_selected', 'legacy_unknown')),
  teaching_mode text not null default 'concept_first'
    check (teaching_mode in ('exam_rigor', 'guided_hints', 'concept_first', 'direct')),
  teaching_mode_source text not null default 'default'
    check (teaching_mode_source in ('default', 'auto', 'user_selected', 'legacy_unknown')),
  examples_frequency text not null default 'when_useful'
    check (examples_frequency in ('minimal', 'when_useful', 'always')),
  updated_at timestamptz not null default now()
);

alter table public.ai_ui_preferences enable row level security;
alter table public.ai_ui_preferences force row level security;

-- Force all mutations through security definer RPCs enforcing live_account_actor() + is_ai_action_blocked() (P1).
revoke all on table public.ai_ui_preferences from public, anon, authenticated;
grant select on table public.ai_ui_preferences to authenticated;

drop policy if exists "ai_ui_preferences_owner_select" on public.ai_ui_preferences;
create policy "ai_ui_preferences_owner_select"
  on public.ai_ui_preferences for select
  to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "ai_ui_preferences_owner_insert" on public.ai_ui_preferences;
drop policy if exists "ai_ui_preferences_owner_update" on public.ai_ui_preferences;
drop policy if exists "ai_ui_preferences_owner_delete" on public.ai_ui_preferences;

create or replace function public.touch_ai_ui_preferences_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_ai_ui_preferences_updated_at on public.ai_ui_preferences;
create trigger trg_ai_ui_preferences_updated_at
  before update on public.ai_ui_preferences
  for each row execute function public.touch_ai_ui_preferences_updated_at();

-- Non-destructive backfill of existing non-personal UI settings from ai_tutor_preferences.
insert into public.ai_ui_preferences (
  owner_id, language, depth, depth_source, teaching_mode, teaching_mode_source, examples_frequency
)
select
  owner_id,
  case when language in ('auto', 'fr', 'en', 'ar') then language else 'auto' end,
  case when depth in ('auto', 'concise', 'standard', 'detailed') then depth else 'auto' end,
  case when depth_source in ('default', 'auto', 'user_selected', 'legacy_unknown') then depth_source else 'default' end,
  case when teaching_mode in ('exam_rigor', 'guided_hints', 'concept_first', 'direct') then teaching_mode else 'concept_first' end,
  case when teaching_mode_source in ('default', 'auto', 'user_selected', 'legacy_unknown') then teaching_mode_source else 'default' end,
  'when_useful'
from public.ai_tutor_preferences
on conflict (owner_id) do nothing;

create or replace function public.get_ai_ui_preferences_v1()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_ui public.ai_ui_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  select * into v_ui
    from public.ai_ui_preferences
   where owner_id = v_uid;

  if not found then
    return jsonb_build_object(
      'language', 'auto',
      'depth', 'auto',
      'depthSource', 'default',
      'teachingMode', 'concept_first',
      'teachingModeSource', 'default',
      'examplesFrequency', 'when_useful',
      'updatedAt', null
    );
  end if;

  return jsonb_build_object(
    'language', v_ui.language,
    'depth', v_ui.depth,
    'depthSource', v_ui.depth_source,
    'teachingMode', v_ui.teaching_mode,
    'teachingModeSource', v_ui.teaching_mode_source,
    'examplesFrequency', v_ui.examples_frequency,
    'updatedAt', to_char(v_ui.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

create or replace function public.save_ai_ui_preferences_v1(
  p_language text default null,
  p_depth text default null,
  p_teaching_mode text default null,
  p_examples_frequency text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_existing public.ai_ui_preferences;
  v_has_existing boolean := false;
  v_row public.ai_ui_preferences;
  v_lang text;
  v_depth text;
  v_depth_source text;
  v_mode text;
  v_mode_source text;
  v_examples text;
begin
  if v_uid is null then
    return null;
  end if;

  if p_language is not null and p_language not in ('auto', 'fr', 'en', 'ar') then
    return jsonb_build_object('error', 'invalid_language');
  end if;
  if p_depth is not null and p_depth not in ('auto', 'concise', 'standard', 'detailed') then
    return jsonb_build_object('error', 'invalid_depth');
  end if;
  if p_teaching_mode is not null and p_teaching_mode not in ('exam_rigor', 'guided_hints', 'concept_first', 'direct') then
    return jsonb_build_object('error', 'invalid_teaching_mode');
  end if;
  if p_examples_frequency is not null and p_examples_frequency not in ('minimal', 'when_useful', 'always') then
    return jsonb_build_object('error', 'invalid_examples_frequency');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 552));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return null;
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  select * into v_existing
    from public.ai_ui_preferences
   where owner_id = v_uid;
  v_has_existing := found;

  v_lang := coalesce(p_language, case when v_has_existing then v_existing.language else 'auto' end);
  v_depth := coalesce(p_depth, case when v_has_existing then v_existing.depth else 'auto' end);
  v_depth_source := case
    when p_depth is not null then 'user_selected'
    when v_has_existing then v_existing.depth_source
    else 'default'
  end;
  v_mode := coalesce(p_teaching_mode, case when v_has_existing then v_existing.teaching_mode else 'concept_first' end);
  v_mode_source := case
    when p_teaching_mode is not null then 'user_selected'
    when v_has_existing then v_existing.teaching_mode_source
    else 'default'
  end;
  v_examples := coalesce(p_examples_frequency, case when v_has_existing then v_existing.examples_frequency else 'when_useful' end);

  insert into public.ai_ui_preferences (
    owner_id, language, depth, depth_source, teaching_mode, teaching_mode_source, examples_frequency
  )
  values (
    v_uid, v_lang, v_depth, v_depth_source, v_mode, v_mode_source, v_examples
  )
  on conflict (owner_id) do update set
    language = excluded.language,
    depth = excluded.depth,
    depth_source = excluded.depth_source,
    teaching_mode = excluded.teaching_mode,
    teaching_mode_source = excluded.teaching_mode_source,
    examples_frequency = excluded.examples_frequency
  returning * into v_row;

  -- Mirror UI choices onto ai_tutor_preferences ONLY when memory is currently enabled and a row exists.
  -- Wrap in exception handler so a concurrent disable_ai_memory_privacy() never rolls back UI pref saves (P1).
  if coalesce(course_ai.get_owner_memory_enabled(), true) is true then
    begin
      update public.ai_tutor_preferences
         set language = v_row.language,
             depth = v_row.depth,
             depth_source = v_row.depth_source,
             teaching_mode = v_row.teaching_mode,
             teaching_mode_source = v_row.teaching_mode_source
       where owner_id = v_uid;
    exception
      when insufficient_privilege then
        null;
    end;
  end if;

  return public.get_ai_tutor_preferences();
end;
$$;

-- Update get_ai_tutor_preferences to overlay non-personal UI preferences from
-- public.ai_ui_preferences BOTH when memory is disabled (A04) and when enabled.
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
  v_ui public.ai_ui_preferences;
  v_has_ui boolean := false;
begin
  if v_uid is null then
    return null;
  end if;

  select * into v_ui
    from public.ai_ui_preferences
   where owner_id = v_uid;
  v_has_ui := found;

  if v_memory_enabled is false then
    return jsonb_build_object(
      'language', case when v_has_ui then v_ui.language else 'fr' end,
      'depth', case when v_has_ui then v_ui.depth else 'auto' end,
      'depthSource', case when v_has_ui then v_ui.depth_source else 'default' end,
      'examplesFrequency', case when v_has_ui then v_ui.examples_frequency else 'when_useful' end,
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', case when v_has_ui then v_ui.teaching_mode else 'concept_first' end,
      'teachingModeSource', case when v_has_ui then v_ui.teaching_mode_source else 'default' end,
      'rigorHabits', array['use_course_notation']::text[],
      'rigorHabitsSource', 'default',
      'autoLearn', false,
      'memoryEnabled', false,
      'privacyEpoch', v_privacy_epoch,
      'hasCustomMemory', false,
      'updatedAt', case when v_has_ui then to_char(v_ui.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') else null end
    );
  end if;

  select * into v_row
    from public.ai_tutor_preferences
   where owner_id = v_uid;

  if not found then
    return jsonb_build_object(
      'language', case when v_has_ui then v_ui.language else 'fr' end,
      'depth', case when v_has_ui then v_ui.depth else 'auto' end,
      'depthSource', case when v_has_ui then v_ui.depth_source else 'default' end,
      'examplesFrequency', case when v_has_ui then v_ui.examples_frequency else 'when_useful' end,
      'courseFirst', true,
      'studyGoal', '',
      'studyNotes', '',
      'academicLevel', 'licence',
      'academicLevelSource', 'default',
      'detectedTrack', '',
      'detectedSource', '',
      'detectedConfidence', 0,
      'teachingMode', case when v_has_ui then v_ui.teaching_mode else 'concept_first' end,
      'teachingModeSource', case when v_has_ui then v_ui.teaching_mode_source else 'default' end,
      'rigorHabits', array['use_course_notation']::text[],
      'rigorHabitsSource', 'default',
      'autoLearn', true,
      'memoryEnabled', true,
      'privacyEpoch', v_privacy_epoch,
      'hasCustomMemory', false,
      'updatedAt', case when v_has_ui then to_char(v_ui.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') else null end
    );
  end if;

  return jsonb_build_object(
    'language', case when v_has_ui then v_ui.language else v_row.language end,
    'depth', case when v_has_ui then v_ui.depth else v_row.depth end,
    'depthSource', case when v_has_ui then v_ui.depth_source else v_row.depth_source end,
    'examplesFrequency', case when v_has_ui then v_ui.examples_frequency else 'when_useful' end,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'academicLevel', v_row.academic_level,
    'academicLevelSource', v_row.academic_level_source,
    'detectedTrack', v_row.detected_track,
    'detectedSource', v_row.detected_source,
    'detectedConfidence', v_row.detected_confidence,
    'teachingMode', case when v_has_ui then v_ui.teaching_mode else v_row.teaching_mode end,
    'teachingModeSource', case when v_has_ui then v_ui.teaching_mode_source else v_row.teaching_mode_source end,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'rigorHabitsSource', v_row.rigor_habits_source,
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'privacyEpoch', v_privacy_epoch,
    'hasCustomMemory', (
      (case when v_has_ui then v_ui.language else v_row.language end) <> 'fr'
      or (case when v_has_ui then v_ui.depth_source else v_row.depth_source end) = 'user_selected'
      or (v_has_ui and v_ui.examples_frequency <> 'when_useful')
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.academic_level_source = 'user_override'
      or (case when v_has_ui then v_ui.teaching_mode_source else v_row.teaching_mode_source end) = 'user_selected'
      or v_row.rigor_habits_source = 'user_selected'
    ),
    'updatedAt', to_char(greatest(v_row.updated_at, coalesce(v_ui.updated_at, v_row.updated_at)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

-- Rolling-deploy safe v2 patch (F05): preserves exact 5-arg single overload signature
-- while keeping untouched language, depth, depth_source, examples_frequency, and auto_detected track.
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
  v_block text;
  v_habits text[] := coalesce(p_rigor_habits, array[]::text[]);
  v_reset boolean := coalesce(p_reset_level_auto, false);
  v_memory_enabled boolean;
  v_privacy_epoch bigint;
  v_existing public.ai_tutor_preferences;
  v_has_existing boolean := false;
  v_level_changed boolean := true;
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

  select * into v_existing
    from public.ai_tutor_preferences
   where owner_id = v_uid;
  v_has_existing := found;
  v_level_changed := (not v_has_existing) or (v_existing.academic_level is distinct from p_academic_level);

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
        v_uid,
        case when v_has_existing then v_existing.language else 'auto' end,
        case when v_has_existing then v_existing.depth else 'auto' end,
        case when v_has_existing then v_existing.depth_source else 'default' end,
        true,
        p_academic_level,
        case when v_level_changed then 'user_override' else v_existing.academic_level_source end,
        case when v_level_changed then '' else v_existing.detected_track end,
        case when v_level_changed then '' else v_existing.detected_source end,
        case when v_level_changed then 0 else v_existing.detected_confidence end,
        case when v_level_changed then null else v_existing.detected_source_key_hash end,
        p_teaching_mode, 'user_selected', v_habits, 'user_selected', coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        academic_level = excluded.academic_level,
        academic_level_source = excluded.academic_level_source,
        detected_track = excluded.detected_track,
        detected_source = excluded.detected_source,
        detected_confidence = excluded.detected_confidence,
        detected_source_key_hash = excluded.detected_source_key_hash,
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

  if v_reset then
    insert into public.ai_ui_preferences (
      owner_id, language, depth, depth_source, teaching_mode, teaching_mode_source, examples_frequency
    )
    values (
      v_uid, 'fr', 'auto', 'default', v_row.teaching_mode, 'default', 'when_useful'
    )
    on conflict (owner_id) do update set
      language = 'fr',
      depth = 'auto',
      depth_source = 'default',
      teaching_mode = excluded.teaching_mode,
      teaching_mode_source = 'default',
      examples_frequency = 'when_useful';
  else
    insert into public.ai_ui_preferences (
      owner_id, language, depth, depth_source, teaching_mode, teaching_mode_source
    )
    values (
      v_uid, v_row.language, v_row.depth, v_row.depth_source, v_row.teaching_mode, v_row.teaching_mode_source
    )
    on conflict (owner_id) do update set
      teaching_mode = excluded.teaching_mode,
      teaching_mode_source = excluded.teaching_mode_source;
  end if;

  return public.get_ai_tutor_preferences();
end;
$$;

-- Additive 9-arg profile RPC (F05): persists UI preferences + learning memory safely
-- without overwriting untouched fields or wiping auto_detected track unless overridden.
create or replace function public.save_ai_tutor_profile_v3(
  p_academic_level text,
  p_teaching_mode text,
  p_rigor_habits text[],
  p_auto_learn boolean default true,
  p_reset_level_auto boolean default false,
  p_language text default null,
  p_depth text default null,
  p_examples_frequency text default null,
  p_academic_level_override boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_habits text[] := coalesce(p_rigor_habits, array[]::text[]);
  v_reset boolean := coalesce(p_reset_level_auto, false);
  v_override boolean := coalesce(p_academic_level_override, false);
  v_memory_enabled boolean;
  v_existing public.ai_tutor_preferences;
  v_has_existing boolean := false;
  v_ui public.ai_ui_preferences;
  v_has_ui boolean := false;
  v_level_changed boolean := false;
  v_lang text;
  v_depth text;
  v_depth_source text;
  v_examples text;
  v_mode_source text;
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
  if p_language is not null and p_language not in ('auto', 'fr', 'en', 'ar') then
    return jsonb_build_object('error', 'invalid_language');
  end if;
  if p_depth is not null and p_depth not in ('auto', 'concise', 'standard', 'detailed') then
    return jsonb_build_object('error', 'invalid_depth');
  end if;
  if p_examples_frequency is not null and p_examples_frequency not in ('minimal', 'when_useful', 'always') then
    return jsonb_build_object('error', 'invalid_examples_frequency');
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

  select ops.memory_enabled
    into v_memory_enabled
    from course_ai.owner_privacy_state ops
   where ops.owner_id = v_uid;

  if coalesce(v_memory_enabled, true) is false then
    return jsonb_build_object('error', 'memory_disabled');
  end if;

  select * into v_existing from public.ai_tutor_preferences where owner_id = v_uid;
  v_has_existing := found;
  select * into v_ui from public.ai_ui_preferences where owner_id = v_uid;
  v_has_ui := found;

  v_lang := coalesce(
    p_language,
    case when v_has_ui then v_ui.language when v_has_existing then v_existing.language else 'auto' end
  );
  v_depth := coalesce(
    p_depth,
    case when v_has_ui then v_ui.depth when v_has_existing then v_existing.depth else 'auto' end
  );
  v_depth_source := case
    when p_depth is not null then 'user_selected'
    when v_has_ui then v_ui.depth_source
    when v_has_existing then v_existing.depth_source
    else 'default'
  end;
  v_examples := coalesce(
    p_examples_frequency,
    case when v_has_ui then v_ui.examples_frequency else 'when_useful' end
  );
  v_mode_source := case when v_reset then 'default' else 'user_selected' end;
  v_level_changed := v_override or (v_has_existing and v_existing.academic_level is distinct from p_academic_level);

  begin
    if v_reset then
      insert into public.ai_tutor_preferences (
        owner_id, language, depth, depth_source, course_first,
        academic_level, academic_level_source, detected_track, detected_source, detected_confidence, detected_source_key_hash,
        teaching_mode, teaching_mode_source, rigor_habits, rigor_habits_source, auto_learn
      )
      values (
        v_uid, v_lang, v_depth, v_depth_source, true,
        'licence', 'default', '', '', 0, null,
        p_teaching_mode, 'default', v_habits, 'default', coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = excluded.language,
        depth = excluded.depth,
        depth_source = excluded.depth_source,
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
        v_uid, v_lang, v_depth, v_depth_source, true,
        p_academic_level,
        case when v_level_changed then 'user_override' when v_has_existing then v_existing.academic_level_source else 'default' end,
        case when v_level_changed then '' when v_has_existing then v_existing.detected_track else '' end,
        case when v_level_changed then '' when v_has_existing then v_existing.detected_source else '' end,
        case when v_level_changed then 0 when v_has_existing then v_existing.detected_confidence else 0 end,
        case when v_level_changed then null when v_has_existing then v_existing.detected_source_key_hash else null end,
        p_teaching_mode, 'user_selected', v_habits, 'user_selected', coalesce(p_auto_learn, true)
      )
      on conflict (owner_id) do update set
        language = excluded.language,
        depth = excluded.depth,
        depth_source = excluded.depth_source,
        academic_level = excluded.academic_level,
        academic_level_source = excluded.academic_level_source,
        detected_track = excluded.detected_track,
        detected_source = excluded.detected_source,
        detected_confidence = excluded.detected_confidence,
        detected_source_key_hash = excluded.detected_source_key_hash,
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

  insert into public.ai_ui_preferences (
    owner_id, language, depth, depth_source, teaching_mode, teaching_mode_source, examples_frequency
  )
  values (
    v_uid, v_lang, v_depth, v_depth_source, p_teaching_mode, v_mode_source, v_examples
  )
  on conflict (owner_id) do update set
    language = excluded.language,
    depth = excluded.depth,
    depth_source = excluded.depth_source,
    teaching_mode = excluded.teaching_mode,
    teaching_mode_source = excluded.teaching_mode_source,
    examples_frequency = excluded.examples_frequency;

  return public.get_ai_tutor_preferences();
end;
$$;

revoke all on function public.get_ai_ui_preferences_v1() from public, anon, service_role;
grant execute on function public.get_ai_ui_preferences_v1() to authenticated;

revoke all on function public.save_ai_ui_preferences_v1(text, text, text, text) from public, anon, service_role;
grant execute on function public.save_ai_ui_preferences_v1(text, text, text, text) to authenticated;

revoke all on function public.save_ai_tutor_profile_v3(text, text, text[], boolean, boolean, text, text, text, boolean) from public, anon, service_role;
grant execute on function public.save_ai_tutor_profile_v3(text, text, text[], boolean, boolean, text, text, text, boolean) to authenticated;
