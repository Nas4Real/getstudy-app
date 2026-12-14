begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(24);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000601'),
  ('00000000-0000-4000-8000-000000000602');

-- Seed user 1: 2 subjects (as postgres before switching to authenticated) + 55 flashcards
insert into public.subjects (id, owner_id, name, color) values
  ('10000000-0000-4000-8000-000000000601', '00000000-0000-4000-8000-000000000601', 'Mathematics', '#38bdf8'),
  ('10000000-0000-4000-8000-000000000602', '00000000-0000-4000-8000-000000000601', 'Physics', '#34d399');

-- 30 Math cards: 20 due today, 10 scheduled tomorrow; 5 mastered (scheduled), 3 with formulas
insert into public.flashcards (
  owner_id, subject_id, front, back, formula, tags, chapter_number, mastery, streak, review_count, correct_count, next_review_date, created_at
)
select
  '00000000-0000-4000-8000-000000000601'::uuid,
  '10000000-0000-4000-8000-000000000601'::uuid,
  'Math card ' || n || case when n = 7 then ' 50%_exact' else '' end,
  'Math answer ' || n,
  case when n <= 3 then 'f(x) = x^' || n else null end,
  case when n = 1 then array['Integral', 'Exam']::text[] else array['Active Recall']::text[] end,
  case when n <= 5 then 1 else 2 end,
  case when n > 25 then 'mastered' when n > 20 then 'review' else 'new' end,
  case when n > 25 then 3 when n > 20 then 1 else 0 end,
  case when n > 25 then 3 when n > 20 then 1 else 0 end,
  case when n > 25 then 3 when n > 20 then 1 else 0 end,
  case when n <= 20 then date '2026-12-14' else date '2026-12-15' end,
  timestamptz '2026-12-14 08:00:00Z' + make_interval(mins => n)
from generate_series(1, 30) n;

-- 15 Physics cards: all due today, 0 mastered
insert into public.flashcards (
  owner_id, subject_id, front, back, next_review_date, created_at
)
select
  '00000000-0000-4000-8000-000000000601'::uuid,
  '10000000-0000-4000-8000-000000000602'::uuid,
  'Physics card ' || n,
  'Physics answer ' || n,
  date '2026-12-14',
  timestamptz '2026-12-14 09:00:00Z' + make_interval(mins => n)
from generate_series(1, 15) n;

-- 10 General cards (subject_id is null): 4 due, 6 scheduled
insert into public.flashcards (
  owner_id, subject_id, front, back, next_review_date, created_at
)
select
  '00000000-0000-4000-8000-000000000601'::uuid,
  null,
  'General card ' || n,
  'General answer ' || n,
  case when n <= 4 then date '2026-12-14' else date '2026-12-20' end,
  timestamptz '2026-12-14 10:00:00Z' + make_interval(mins => n)
from generate_series(1, 10) n;

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000601';

-- 1-3: Deck summary aggregation matches exact totals without loading rows
select is(
  (public.get_flashcard_deck_summary(date '2026-12-14') ->> 'totalCards')::int,
  55,
  'deck summary returns exact total card count'
);
select is(
  (public.get_flashcard_deck_summary(date '2026-12-14') ->> 'totalDueCount')::int,
  39,
  'deck summary returns exact total due count (20 + 15 + 4)'
);
select is(
  jsonb_array_length(public.get_flashcard_deck_summary(date '2026-12-14') -> 'decks'),
  3,
  'deck summary groups into 3 decks (General, Physics, Mathematics)'
);

-- 4: Math deck entry reports exact total/due/mastered counts
select is(
  (
    select jsonb_build_array(
      (elem ->> 'totalCards')::int,
      (elem ->> 'dueCards')::int,
      (elem ->> 'masteredCards')::int
    )
    from jsonb_array_elements(public.get_flashcard_deck_summary(date '2026-12-14') -> 'decks') elem
    where elem ->> 'subjectId' = '10000000-0000-4000-8000-000000000601'
  ),
  '[30, 20, 5]'::jsonb,
  'Math deck stats report 30 total, 20 due, 5 mastered'
);

-- 5-7: Keyset pagination returns limit+1 lookahead and traverses all 55 cards with zero overlap/drops
select is(
  (select count(*) from public.list_flashcards_page(date '2026-12-14', p_limit => 25)),
  26::bigint,
  'page 1 returns limit+1 rows to indicate hasMore'
);

select set_config(
  'test.p1_ts',
  (select created_at::text from (
    select created_at, id from public.list_flashcards_page(date '2026-12-14', p_limit => 25) limit 25
  ) s order by created_at asc, id asc limit 1),
  true
);
select set_config(
  'test.p1_id',
  (select id::text from (
    select created_at, id from public.list_flashcards_page(date '2026-12-14', p_limit => 25) limit 25
  ) s order by created_at asc, id asc limit 1),
  true
);

select is(
  (select count(*) from public.list_flashcards_page(
    date '2026-12-14',
    p_cursor_created_at => current_setting('test.p1_ts')::timestamptz,
    p_cursor_id => current_setting('test.p1_id')::uuid,
    p_limit => 25
  )),
  26::bigint,
  'page 2 returns limit+1 rows from keyset cursor'
);

select set_config(
  'test.p2_ts',
  (select created_at::text from (
    select created_at, id from public.list_flashcards_page(
      date '2026-12-14',
      p_cursor_created_at => current_setting('test.p1_ts')::timestamptz,
      p_cursor_id => current_setting('test.p1_id')::uuid,
      p_limit => 25
    ) limit 25
  ) s order by created_at asc, id asc limit 1),
  true
);
select set_config(
  'test.p2_id',
  (select id::text from (
    select created_at, id from public.list_flashcards_page(
      date '2026-12-14',
      p_cursor_created_at => current_setting('test.p1_ts')::timestamptz,
      p_cursor_id => current_setting('test.p1_id')::uuid,
      p_limit => 25
    ) limit 25
  ) s order by created_at asc, id asc limit 1),
  true
);

select is(
  (select count(*) from public.list_flashcards_page(
    date '2026-12-14',
    p_cursor_created_at => current_setting('test.p2_ts')::timestamptz,
    p_cursor_id => current_setting('test.p2_id')::uuid,
    p_limit => 25
  )),
  5::bigint,
  'page 3 returns exact remaining 5 rows (25 + 25 + 5 = 55)'
);

-- 8-12: Deck, review, mastery, hide-mastered, subject-name & LIKE-escaped search filters
select is(
  (select count(*) from public.list_flashcards_page(date '2026-12-14', p_general_only => true, p_limit => 50)),
  10::bigint,
  'general-only filter returns only null-subject cards'
);
select is(
  (select count(*) from public.list_flashcards_page(
    date '2026-12-14',
    p_subject_id => '10000000-0000-4000-8000-000000000601'::uuid,
    p_hide_mastered => true,
    p_limit => 50
  )),
  25::bigint,
  'subject + hide_mastered excludes the 5 mastered Math cards'
);
select is(
  (select count(*) from public.list_flashcards_page(date '2026-12-14', p_review_filter => 'scheduled', p_limit => 50)),
  16::bigint,
  'scheduled filter returns 10 Math + 6 General future cards'
);
select is(
  (select count(*) from public.list_flashcards_page(date '2026-12-14', p_search => 'Physics', p_limit => 50)),
  15::bigint,
  'search matches subject name'
);
select is(
  (select count(*) from public.list_flashcards_page(date '2026-12-14', p_search => '50%_', p_limit => 50)),
  1::bigint,
  'search escapes SQL LIKE wildcards (% and _) literally'
);

-- 13-15: Study queue RPC fetches cards beyond page 1 accurately
select is(
  (select count(*) from public.list_study_flashcards(date '2026-12-14', p_due_only => true, p_limit => 200)),
  39::bigint,
  'study queue returns all 39 due cards across all decks'
);
select is(
  (select count(*) from public.list_study_flashcards(
    date '2026-12-14',
    p_subject_id => '10000000-0000-4000-8000-000000000601'::uuid,
    p_due_only => false,
    p_formulas_only => true,
    p_chapter_number => 1,
    p_limit => 200
  )),
  3::bigint,
  'study queue honors subject + formulas_only + chapter filters'
);
select is(
  (select count(*) from public.list_study_flashcards(date '2026-12-14', p_general_only => true, p_due_only => true)),
  4::bigint,
  'study queue honors general_only + due_only'
);

-- 16-19: Strict input validation
select throws_ok(
  $$select * from public.list_flashcards_page(
    date '2026-12-14',
    p_subject_id => '10000000-0000-4000-8000-000000000601'::uuid,
    p_general_only => true
  )$$,
  '22023', null, 'rejects combining subject_id and general_only'
);
select throws_ok(
  $$select * from public.list_flashcards_page(date '2026-12-14', p_cursor_created_at => now())$$,
  '22023', null, 'rejects half cursor without cursor_id'
);
select throws_ok(
  $$select * from public.list_flashcards_page(date '2026-12-14', p_limit => 101)$$,
  '22023', null, 'rejects page limit > 100'
);
select throws_ok(
  $$select * from public.list_study_flashcards(date '2026-12-14', p_limit => 201)$$,
  '22023', null, 'rejects study limit > 200'
);

-- 20-21: Cross-account RLS isolation (user 2 sees zero cards and empty summary)
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000602';
select is(
  public.get_flashcard_deck_summary(date '2026-12-14'),
  '{"decks": [], "totalCards": 0, "totalDueCount": 0}'::jsonb,
  'second account cannot see first account deck summary'
);
select is_empty(
  $$select * from public.list_flashcards_page(date '2026-12-14')$$,
  'second account cannot paginate first account cards'
);

-- 22-24: Anonymous access denied on all three RPCs
set local role anon;
select throws_ok(
  $$select public.get_flashcard_deck_summary(date '2026-12-14')$$,
  '42501', null, 'anonymous deck summary denied'
);
select throws_ok(
  $$select * from public.list_flashcards_page(date '2026-12-14')$$,
  '42501', null, 'anonymous flashcard page denied'
);
select throws_ok(
  $$select * from public.list_study_flashcards(date '2026-12-14')$$,
  '42501', null, 'anonymous study flashcard queue denied'
);

select * from finish();
rollback;
