begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(30);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000021'),
  ('00000000-0000-4000-8000-000000000022');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000021';

select lives_ok($$
  insert into public.subjects (name, color, code, professor, coefficient)
  values ('Math', '#10b981', 'MTH', 'Prof. Gauss', 3)
$$, 'Subject creation accepts the fields from the UI form');

insert into public.subjects (name, color) values ('Physics', '#0ea5e9');
select set_config('getstudy.curriculum_subject', (select id::text from public.subjects where name = 'Math'), true);
select set_config('getstudy.other_subject', (select id::text from public.subjects where name = 'Physics'), true);

select lives_ok($$
  insert into public.chapters (subject_id, number, title, level, difficulty)
  values (current_setting('getstudy.curriculum_subject')::uuid, 1,
    'Linear algebra', 'beginner', 'medium')
$$, 'A student can add a chapter under their own subject');

insert into public.chapters (subject_id, number, title, level)
values (current_setting('getstudy.curriculum_subject')::uuid, 2, 'Geometry', 'intermediate'),
       (current_setting('getstudy.other_subject')::uuid, 1, 'Optics', default);
select set_config('getstudy.curriculum_chapter', (select id::text from public.chapters where title = 'Linear algebra'), true);

select throws_ok($$
  insert into public.chapters (subject_id, number, title)
  values (current_setting('getstudy.curriculum_subject')::uuid, 1, 'Duplicate')
$$, '23505', null, 'Chapter numbers are unique within a subject');

select is(
  (select progress from public.get_subject_progress() where subject_id = current_setting('getstudy.curriculum_subject')::uuid),
  53, 'Progress uses the same mastery weights and rounding as the UI'
);
select is(
  (select progress from public.get_subject_progress() where subject_id = current_setting('getstudy.other_subject')::uuid),
  0, 'A chapter starts at zero progress by default'
);

update public.chapters set level = 'mastered' where id = current_setting('getstudy.curriculum_chapter')::uuid;
select is(
  (select progress from public.get_subject_progress() where subject_id = current_setting('getstudy.curriculum_subject')::uuid),
  85, 'Mastery changes propagate to subject progress'
);

insert into public.subjects (name, color) values ('Empty syllabus', '#0ea5e9');
insert into public.chapters (subject_id, number, title, description, level, difficulty)
values (current_setting('getstudy.curriculum_subject')::uuid, 100, 'Proofs', 'Literal *_% (example), "quoted"', 'beginner', 'hard');

select results_eq($$
  select chapter_count, mastered_count, intermediate_count, beginner_count, hard_unmastered_count, last_number, matching_count
  from public.get_curriculum_subjects(array[current_setting('getstudy.curriculum_subject')::uuid])
$$, $$values (3::bigint, 1::bigint, 1::bigint, 1::bigint, 1::bigint, 100, 3::bigint)$$,
  'The overview counts every mastery level and reports the highest chapter number across gaps');
select results_eq($$
  select chapter_count, last_number, matching_count
  from public.get_curriculum_subjects(array(select id from public.subjects where name = 'Empty syllabus'))
$$, $$values (0::bigint, 0, 0::bigint)$$, 'Subjects without chapters still have a summary');
select results_eq($$
  select chapter_count, matching_count from public.get_curriculum_subjects(
    array[current_setting('getstudy.curriculum_subject')::uuid], '*_% (EXAMPLE), "quoted"', 'in_progress', 'hard')
$$, $$values (3::bigint, 1::bigint)$$, 'Literal description search combines with both filters and preserves total chapters');
select is((select matching_count from public.get_curriculum_subjects(
  array[current_setting('getstudy.curriculum_subject')::uuid], 'Pr%ofs')), 0::bigint,
  'Search does not interpret a percent sign as a wildcard');
select is((select matching_count from public.get_curriculum_subjects(
  array[current_setting('getstudy.curriculum_subject')::uuid], 'MATH', 'in_progress')), 2::bigint,
  'A case-insensitive subject match includes all chapters that satisfy the level filter');
select is((select matching_count from public.get_curriculum_subjects(
  array[current_setting('getstudy.curriculum_subject')::uuid], 'GEOMETRY')), 1::bigint,
  'A chapter title can match even when its subject name does not');
select is_empty($$select * from public.get_curriculum_subjects(array_fill(
  current_setting('getstudy.curriculum_subject')::uuid, array[501]))$$, 'The summary request is bounded to 500 IDs');

update public.chapters set description = description || repeat(' lecture passage', 300) where number = 100;
select results_eq($$
  select number from public.list_curriculum_chapters(
    current_setting('getstudy.curriculum_subject')::uuid, repeat(' lecture passage', 300), 'in_progress', 'hard')
$$, $$values (100)$$, 'Chapter detail search accepts long literal text and applies both filters');
select results_eq($$
  select number from public.list_curriculum_chapters(
    current_setting('getstudy.curriculum_subject')::uuid, 'MATH', p_offset => 1, p_limit => 1)
$$, $$values (2)$$, 'Chapter detail paging follows chapter number and includes subject-name matches');
select is_empty($$select from public.list_curriculum_chapters(
  current_setting('getstudy.curriculum_subject')::uuid, 'Pr%ofs')$$, 'Chapter detail search treats percent signs literally');

insert into public.calendar_events (subject_id, title, kind, starts_at, ends_at, time_zone)
values (current_setting('getstudy.curriculum_subject')::uuid, 'Midterm', 'exam', now(), now() + interval '1 hour', 'UTC'),
       (current_setting('getstudy.curriculum_subject')::uuid, 'Lecture', 'university', now(), now() + interval '1 hour', 'UTC');
select set_config('getstudy.curriculum_exam', (select id::text from public.calendar_events where title = 'Midterm'), true);

select lives_ok($$
  insert into public.exam_chapters (exam_id, chapter_id, subject_id)
  values (current_setting('getstudy.curriculum_exam')::uuid, current_setting('getstudy.curriculum_chapter')::uuid,
    current_setting('getstudy.curriculum_subject')::uuid)
$$, 'An exam can link to a chapter in the same subject');

select throws_ok($$
  insert into public.exam_chapters (exam_id, chapter_id, subject_id)
  select id, current_setting('getstudy.curriculum_chapter')::uuid, subject_id
  from public.calendar_events where title = 'Lecture'
$$, '23503', null, 'A class cannot be linked as an exam');

select throws_ok($$
  insert into public.exam_chapters (exam_id, chapter_id, subject_id)
  select current_setting('getstudy.curriculum_exam')::uuid, id, current_setting('getstudy.curriculum_subject')::uuid
  from public.chapters where title = 'Optics'
$$, '23503', null, 'An exam cannot cover a chapter in a different subject');

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000022';

select is_empty($$select id from public.chapters$$, 'A second student cannot read chapters');
select is_empty($$select exam_id from public.exam_chapters$$, 'A second student cannot read exam coverage');
select is_empty($$select * from public.get_subject_progress()$$, 'A second student cannot see another student’s progress');
select is_empty($$select * from public.get_curriculum_subjects(array[current_setting('getstudy.curriculum_subject')::uuid])$$,
  'A second student cannot get a summary using a known subject ID');
select is_empty($$select * from public.list_curriculum_chapters(current_setting('getstudy.curriculum_subject')::uuid)$$,
  'A second student cannot list curriculum chapters using a known subject ID');
select is_empty($$update public.chapters set level = 'not_started' returning id$$, 'A second student cannot edit chapters');
select throws_ok($$
  insert into public.chapters (subject_id, number, title)
  values (current_setting('getstudy.curriculum_subject')::uuid, 3, 'Unauthorized')
$$, '23503', null, 'A second student cannot write chapters in another student’s subject');
select ok(
  not has_table_privilege('anon', 'public.chapters', 'SELECT')
    and not has_function_privilege('anon', 'public.get_subject_progress()', 'EXECUTE'),
  'Anonymous callers cannot read chapters or progress'
);
set local role anon;
select throws_ok($$select * from public.get_curriculum_subjects(array[]::uuid[])$$,
  '42501', null, 'Anonymous callers cannot execute the curriculum summary');
select throws_ok($$select * from public.list_curriculum_chapters(null::uuid)$$,
  '42501', null, 'Anonymous callers cannot execute the curriculum chapter list');
set local role authenticated;

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000021';
delete from public.chapters where id = current_setting('getstudy.curriculum_chapter')::uuid;
select is_empty($$select exam_id from public.exam_chapters$$, 'Deleting a chapter clears its exam links');

select * from finish();
rollback;
