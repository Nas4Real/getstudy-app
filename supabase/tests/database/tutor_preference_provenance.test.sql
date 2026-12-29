begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(7);

insert into auth.users (id) values
  ('2e100000-0000-4000-8000-000000000001'),
  ('2e100000-0000-4000-8000-000000000002'),
  ('2e100000-0000-4000-8000-000000000003');
insert into auth.sessions (id, user_id) values
  ('2e100000-00ab-4000-8000-000000000001', '2e100000-0000-4000-8000-000000000001'),
  ('2e100000-00ab-4000-8000-000000000002', '2e100000-0000-4000-8000-000000000002'),
  ('2e100000-00ab-4000-8000-000000000003', '2e100000-0000-4000-8000-000000000003');

-- 1. New account (no row) receives crisp adaptive defaults with field provenance = 'default'.
set local role authenticated;
set local request.jwt.claims = '{"session_id":"2e100000-00ab-4000-8000-000000000001","sub":"2e100000-0000-4000-8000-000000000001"}';

select is(
  (
    select (p->>'depth') = 'auto'
       and (p->>'depthSource') = 'default'
       and (p->>'teachingMode') = 'concept_first'
       and (p->>'teachingModeSource') = 'default'
       and (p->>'rigorHabitsSource') = 'default'
       and (p->'rigorHabits') = '["use_course_notation"]'::jsonb
       and (p->>'hasCustomMemory')::boolean = false
      from (select public.get_ai_tutor_preferences() as p) q
  ),
  true,
  'New account defaults to crisp concept_first + depth=auto + use_course_notation with default provenance'
);

-- 2. Direct table insert without explicit values uses the upgraded column defaults.
reset role;
insert into public.ai_tutor_preferences (owner_id)
values ('2e100000-0000-4000-8000-000000000002');

select is(
  (
    select depth = 'auto'
       and depth_source = 'default'
       and teaching_mode = 'concept_first'
       and teaching_mode_source = 'default'
       and rigor_habits = array['use_course_notation']::text[]
       and rigor_habits_source = 'default'
      from public.ai_tutor_preferences
     where owner_id = '2e100000-0000-4000-8000-000000000002'
  ),
  true,
  'Column defaults on public.ai_tutor_preferences match crisp adaptive clarity defaults'
);

-- 3. Explicit save_ai_tutor_profile_v2 marks teaching_mode_source & rigor_habits_source as user_selected.
set local role authenticated;
set local request.jwt.claims = '{"session_id":"2e100000-00ab-4000-8000-000000000001","sub":"2e100000-0000-4000-8000-000000000001"}';

select is(
  (
    select (res->>'teachingMode') = 'exam_rigor'
       and (res->>'teachingModeSource') = 'user_selected'
       and (res->>'rigorHabitsSource') = 'user_selected'
       and (res->>'hasCustomMemory')::boolean = true
      from (
        select public.save_ai_tutor_profile_v2('prepa', 'exam_rigor', array['show_all_steps','use_course_notation'], true, false) as res
      ) q
  ),
  true,
  'save_ai_tutor_profile_v2 marks explicitly saved teaching mode and habits as user_selected'
);

-- 4. Explicit save_ai_tutor_preferences marks depth_source as user_selected.
select is(
  (
    select (res->>'depth') = 'concise'
       and (res->>'depthSource') = 'user_selected'
      from (
        select public.save_ai_tutor_preferences('fr', 'concise', true, '', '') as res
      ) q
  ),
  true,
  'save_ai_tutor_preferences marks depth_source as user_selected'
);

-- 5. Reset via save_ai_tutor_profile_v2(p_reset_level_auto=true) restores default provenance and hasCustomMemory=false.
select is(
  (
    select (res->>'depth') = 'auto'
       and (res->>'depthSource') = 'default'
       and (res->>'teachingModeSource') = 'default'
       and (res->>'rigorHabitsSource') = 'default'
       and (res->>'hasCustomMemory')::boolean = false
      from (
        select public.save_ai_tutor_profile_v2('licence', 'concept_first', array['use_course_notation'], true, true) as res
      ) q
  ),
  true,
  'save_ai_tutor_profile_v2 reset restores default provenance and clears hasCustomMemory'
);

-- 6. CHECK constraints reject unknown provenance strings.
reset role;
select throws_ok(
  $$update public.ai_tutor_preferences set teaching_mode_source = 'guessed' where owner_id = '2e100000-0000-4000-8000-000000000002'$$,
  '23514',
  null,
  'CHECK constraint rejects invalid teaching_mode_source values'
);

-- 7. Legacy pre-migration rows tagged legacy_unknown preserve their saved exam_rigor/standard values verbatim.
insert into public.ai_tutor_preferences (
  owner_id, depth, depth_source, teaching_mode, teaching_mode_source,
  rigor_habits, rigor_habits_source
) values (
  '2e100000-0000-4000-8000-000000000003',
  'standard', 'legacy_unknown',
  'exam_rigor', 'legacy_unknown',
  array['show_all_steps','verify_units_and_domain','flag_common_mistakes','use_course_notation']::text[],
  'legacy_unknown'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"2e100000-00ab-4000-8000-000000000003","sub":"2e100000-0000-4000-8000-000000000003"}';

select is(
  (
    select (p->>'depth') = 'standard'
       and (p->>'depthSource') = 'legacy_unknown'
       and (p->>'teachingMode') = 'exam_rigor'
       and (p->>'teachingModeSource') = 'legacy_unknown'
       and (p->>'rigorHabitsSource') = 'legacy_unknown'
       and jsonb_array_length(p->'rigorHabits') = 4
      from (select public.get_ai_tutor_preferences() as p) q
  ),
  true,
  'Legacy rows tagged legacy_unknown preserve saved exam_rigor/standard values verbatim'
);

select * from finish();
rollback;
