-- Phase 2 Memory v2: Structured Teaching Profile, Subject-Scoped Learning Memory RPCs,
-- and database-enforced privacy hardening (memory_enabled gate + full dual-table Clear All).
--
-- Security & isolation invariants:
-- 1. Additive columns only on public.ai_tutor_preferences (zero destructive edits to old migrations).
-- 2. BEFORE INSERT OR UPDATE trigger enforces course_ai.owner_privacy_state.memory_enabled = true
--    across BOTH RPCs and direct PostgREST writes while preserving existing SECURITY INVOKER contracts.
-- 3. clear_ai_tutor_preferences() atomically purges BOTH public.ai_tutor_preferences AND
--    course_ai.scoped_preferences, records opaque tombstones, and bumps privacy_epoch.
-- 4. New scoped memory RPCs enforce course_ai.live_account_actor(), owner-only subject ownership,
--    closed bounds, and least-privilege REVOKE ALL / GRANT EXECUTE TO authenticated.

alter table public.ai_tutor_preferences
  add column if not exists academic_level text not null default 'licence',
  add column if not exists teaching_mode text not null default 'exam_rigor',
  add column if not exists rigor_habits text[] not null default array[
    'show_all_steps',
    'verify_units_and_domain',
    'flag_common_mistakes',
    'use_course_notation'
  ]::text[],
  add column if not exists auto_learn boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ai_tutor_preferences_academic_level_valid') then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_academic_level_valid
      check (academic_level in ('lycee', 'bac', 'prepa', 'licence', 'master', 'ingenieur'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ai_tutor_preferences_teaching_mode_valid') then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_teaching_mode_valid
      check (teaching_mode in ('exam_rigor', 'guided_hints', 'concept_first', 'direct'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ai_tutor_preferences_rigor_habits_valid') then
    alter table public.ai_tutor_preferences
      add constraint ai_tutor_preferences_rigor_habits_valid
      check (
        cardinality(rigor_habits) <= 4
        and rigor_habits <@ array[
          'show_all_steps',
          'verify_units_and_domain',
          'flag_common_mistakes',
          'use_course_notation'
        ]::text[]
      );
  end if;
end $$;

grant insert (academic_level, teaching_mode, rigor_habits, auto_learn)
  on public.ai_tutor_preferences to authenticated;
grant update (academic_level, teaching_mode, rigor_habits, auto_learn)
  on public.ai_tutor_preferences to authenticated;

-- 1. Privacy-state trigger: blocks inserts/updates into public.ai_tutor_preferences when memory is disabled.
create or replace function course_ai.guard_ai_tutor_preferences_memory_enabled()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  -- Allow direct postgres superuser backup/restore operations while blocking all application roles.
  if coalesce(current_setting('role', true), 'none') in ('none', 'postgres') and session_user = 'postgres' then
    return new;
  end if;

  select ops.memory_enabled
    into v_enabled
    from course_ai.owner_privacy_state ops
   where ops.owner_id = new.owner_id;

  if v_enabled is false then
    raise exception 'memory_disabled' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function course_ai.guard_ai_tutor_preferences_memory_enabled() from public, anon, authenticated, service_role;

drop trigger if exists guard_ai_tutor_preferences_memory_enabled on public.ai_tutor_preferences;
create trigger guard_ai_tutor_preferences_memory_enabled
  before insert or update on public.ai_tutor_preferences
  for each row execute function course_ai.guard_ai_tutor_preferences_memory_enabled();

-- 2. Owner-only privacy helpers called by SECURITY INVOKER preference RPCs
create or replace function course_ai.get_owner_memory_enabled()
returns boolean
language plpgsql
stable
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

  delete from course_ai.scoped_preferences
   where owner_id = v_uid;

  return v_next_epoch;
end;
$$;

revoke all on function course_ai.purge_owner_scoped_memory_on_clear() from public, anon, service_role;
grant execute on function course_ai.purge_owner_scoped_memory_on_clear() to authenticated;

-- 3. Update existing SECURITY INVOKER get / save / clear RPCs (preserving exact signatures & contracts)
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
      'teachingMode', 'exam_rigor',
      'rigorHabits', array['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation']::text[],
      'autoLearn', false,
      'memoryEnabled', false,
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
      'teachingMode', 'exam_rigor',
      'rigorHabits', array['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation']::text[],
      'autoLearn', false,
      'memoryEnabled', true,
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
    'teachingMode', v_row.teaching_mode,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.teaching_mode <> 'exam_rigor'
      or v_row.auto_learn is true
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;
revoke all on function public.get_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.get_ai_tutor_preferences() to authenticated;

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
    'teachingMode', v_row.teaching_mode,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
      or v_row.academic_level <> 'licence'
      or v_row.teaching_mode <> 'exam_rigor'
      or v_row.auto_learn is true
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;
revoke all on function public.save_ai_tutor_preferences(text, text, boolean, text, text) from public, anon, service_role;
grant execute on function public.save_ai_tutor_preferences(text, text, boolean, text, text) to authenticated;

create or replace function public.save_ai_tutor_profile_v2(
  p_academic_level text,
  p_teaching_mode text,
  p_rigor_habits text[],
  p_auto_learn boolean default false
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_habits text[] := coalesce(p_rigor_habits, array[]::text[]);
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

  begin
    insert into public.ai_tutor_preferences (
      language, depth, course_first, academic_level, teaching_mode, rigor_habits, auto_learn
    )
    values (
      'auto', 'auto', true, p_academic_level, p_teaching_mode, v_habits, coalesce(p_auto_learn, false)
    )
    on conflict (owner_id) do update set
      language = 'auto',
      depth = 'auto',
      course_first = true,
      academic_level = excluded.academic_level,
      teaching_mode = excluded.teaching_mode,
      rigor_habits = excluded.rigor_habits,
      auto_learn = excluded.auto_learn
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
    'teachingMode', v_row.teaching_mode,
    'rigorHabits', to_jsonb(v_row.rigor_habits),
    'autoLearn', v_row.auto_learn,
    'memoryEnabled', true,
    'hasCustomMemory', true,
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;
revoke all on function public.save_ai_tutor_profile_v2(text, text, text[], boolean) from public, anon, service_role;
grant execute on function public.save_ai_tutor_profile_v2(text, text, text[], boolean) to authenticated;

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

  delete from public.ai_tutor_preferences
   where owner_id = v_uid;

  v_next_epoch := course_ai.purge_owner_scoped_memory_on_clear();

  return jsonb_build_object(
    'cleared', true,
    'privacyEpoch', v_next_epoch
  );
end;
$$;
revoke all on function public.clear_ai_tutor_preferences() from public, anon, service_role;
grant execute on function public.clear_ai_tutor_preferences() to authenticated;

-- 4. Subject-scoped learning memory RPCs backed by course_ai.scoped_preferences
create or replace function public.list_student_scoped_memory()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_state record;
  v_items jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    return null;
  end if;

  select privacy_epoch, memory_enabled
    into v_state
    from course_ai.owner_privacy_state
   where owner_id = v_uid;

  if coalesce(v_state.memory_enabled, true) is false then
    return jsonb_build_object(
      'memoryEnabled', false,
      'privacyEpoch', coalesce(v_state.privacy_epoch, 0),
      'items', '[]'::jsonb
    );
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'prefKey', t.pref_key,
        'summary', t.pref_value,
        'subjectId', t.subject_id,
        'subjectLabel', t.subject_label,
        'seq', t.seq,
        'updatedAt', to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      order by t.created_at desc
    ),
    '[]'::jsonb
  )
    into v_items
    from (
      select distinct on (sp.pref_key)
        sp.pref_key,
        sp.pref_value,
        sp.subject_id,
        sp.subject_label,
        sp.seq,
        sp.created_at
      from course_ai.scoped_preferences sp
      where sp.owner_id = v_uid
      order by sp.pref_key, sp.seq desc, sp.created_at desc
      limit 30
    ) t;

  return jsonb_build_object(
    'memoryEnabled', true,
    'privacyEpoch', coalesce(v_state.privacy_epoch, 0),
    'items', v_items
  );
end;
$$;
revoke all on function public.list_student_scoped_memory() from public, anon, service_role;
grant execute on function public.list_student_scoped_memory() to authenticated;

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

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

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

create or replace function public.delete_student_scoped_memory(p_pref_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.revoke_ai_preference_key(p_pref_key, null);
end;
$$;
revoke all on function public.delete_student_scoped_memory(text) from public, anon, service_role;
grant execute on function public.delete_student_scoped_memory(text) to authenticated;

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
