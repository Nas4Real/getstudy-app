begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(31);

insert into auth.users (id)
values ('00000000-0000-4000-8000-000000000101'),
       ('00000000-0000-4000-8000-000000000102');

-- User 1 creates a subject and flashcards
set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000101';

select lives_ok(
  $$insert into public.subjects (name, color) values ('Analyse', '#06b6d4')$$,
  'User 1 can create a subject'
);

select set_config('getstudy.fc_subject_id', (
  select id::text from public.subjects where name = 'Analyse'
), true);

select lives_ok(
  $$insert into public.flashcards (subject_id, front, back, formula, tags, next_review_date)
    values (
      current_setting('getstudy.fc_subject_id')::uuid,
      'Critère de Riemann en +∞',
      '∫[1,+∞] 1/x^α dx converge ssi α > 1',
      'α > 1',
      array['Intégration', 'Concours'],
      date '2026-12-13'
    )$$,
  'User 1 can create a subject-linked flashcard'
);

select set_config('getstudy.fc_card1_id', (
  select id::text from public.flashcards where front = 'Critère de Riemann en +∞'
), true);

select lives_ok(
  $$insert into public.flashcards (front, back, next_review_date)
    values ('Dérivée de sin(x)', 'cos(x)', date '2026-12-13')$$,
  'User 1 can create a standalone General flashcard (subject_id null)'
);

select set_config('getstudy.fc_card2_id', (
  select id::text from public.flashcards where front = 'Dérivée de sin(x)'
), true);

-- Column grant protections: client cannot spoof owner_id or forge initial streak on insert
select throws_ok(
  $$insert into public.flashcards (owner_id, front, back)
    values ('00000000-0000-4000-8000-000000000102'::uuid, 'Spoof', 'Blocked')$$,
  '42501', null, 'Authenticated role cannot insert owner_id directly'
);

select throws_ok(
  $$insert into public.flashcards (front, back, streak) values ('Fake', 'Streak', 5)$$,
  '42501', null, 'Authenticated role cannot forge initial streak on insert'
);

select throws_ok(
  $$update public.flashcards set owner_id = '00000000-0000-4000-8000-000000000102'::uuid
    where id = current_setting('getstudy.fc_card1_id')::uuid$$,
  '42501', null, 'Authenticated role cannot reassign owner_id on update'
);

-- Input validation constraints (including raw length and whitespace/long tag elements)
select throws_ok(
  $$insert into public.flashcards (front, back) values ('   ', 'Non empty')$$,
  '23514', null, 'Blank front prompt is rejected'
);

select throws_ok(
  $$insert into public.flashcards (front, back) values (repeat(' ', 2000) || 'A', 'Non empty')$$,
  '23514', null, 'Whitespace-padded front exceeding 2000 raw characters is rejected'
);

select throws_ok(
  $$insert into public.flashcards (front, back, tags) values ('Q', 'A', array['valid', ''])$$,
  '23514', null, 'Empty tag entry is rejected'
);

select throws_ok(
  $$insert into public.flashcards (front, back, tags) values ('Q', 'A', array['valid', '   '])$$,
  '23514', null, 'Whitespace-only tag entry is rejected'
);

select throws_ok(
  $$insert into public.flashcards (front, back, tags) values ('Q', 'A', array[repeat('x', 65)])$$,
  '23514', null, 'Tag exceeding 64 characters is rejected'
);

select throws_ok(
  $$insert into public.flashcards (front, back, tags) values ('Q', 'A', array[null::text])$$,
  '23514', null, 'NULL tag entry is rejected'
);

-- Atomic spaced repetition progression via record_flashcard_reviews
select is(
  (select mastery || ':' || streak || ':' || review_count || ':' || correct_count || ':' || next_review_date::text
   from public.record_flashcard_reviews(
     jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'correct'),
     date '2026-12-13'
   )),
  'review:1:1:1:2026-12-14',
  'First correct review promotes card to review (+1 day)'
);

select is(
  (select mastery || ':' || streak || ':' || next_review_date::text
   from public.record_flashcard_reviews(
     jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'correct'),
     date '2026-12-14'
   )),
  'review:2:2026-12-17',
  'Second correct review schedules +3 days'
);

select is(
  (select mastery || ':' || streak || ':' || next_review_date::text
   from public.record_flashcard_reviews(
     jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'correct'),
     date '2026-12-17'
   )),
  'mastered:3:2026-12-24',
  'Third correct review promotes card to mastered (+7 days)'
);

select is(
  (select mastery || ':' || streak || ':' || review_count || ':' || correct_count || ':' || next_review_date::text
   from public.record_flashcard_reviews(
     jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'incorrect'),
     date '2026-12-24'
   )),
  'learning:0:4:3:2026-12-24',
  'Incorrect review resets streak to 0, keeps correct_count, and reschedules for today'
);

select throws_ok(
  $$select * from public.record_flashcard_reviews('{}'::jsonb, date '2026-12-13')$$,
  '22023', null, 'Empty review batch is rejected'
);

select throws_ok(
  $$select * from public.record_flashcard_reviews(
    jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'skipped'),
    date '2026-12-13'
  )$$,
  '22023', null, 'Unknown review outcome is rejected'
);

select throws_ok(
  $$select * from public.record_flashcard_reviews(
    jsonb_build_object(
      lower(current_setting('getstudy.fc_card1_id')), 'correct',
      upper(current_setting('getstudy.fc_card1_id')), 'correct'
    ),
    date '2026-12-24'
  )$$,
  '22023', null, 'Duplicate mixed-case UUID in one review batch is rejected'
);

select is(
  (select next_review_date::text
   from public.record_flashcard_reviews(
     jsonb_build_object(current_setting('getstudy.fc_card2_id'), 'correct'),
     date '9999-12-31'
   )),
  '9999-12-31',
  'Review near max date clamps next_review_date to 9999-12-31 without overflow'
);

-- Edit card content and study note
select lives_ok(
  $$update public.flashcards
    set front = 'Critère de Riemann (+∞)', note = 'Vérifier les bornes en 0 aussi'
    where id = current_setting('getstudy.fc_card1_id')::uuid$$,
  'User 1 can edit flashcard content and note'
);

-- Cross-account RLS isolation: User 2 cannot read, update, review, delete, or attach to User 1 subject
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000102';

select is_empty(
  $$select id from public.flashcards$$,
  'User 2 sees zero flashcards belonging to User 1'
);

select throws_ok(
  $$insert into public.flashcards (subject_id, front, back)
    values (current_setting('getstudy.fc_subject_id')::uuid, 'Hijack', 'Subject')$$,
  '23503', null, 'User 2 cannot attach a flashcard to User 1 subject_id'
);

select is_empty(
  $$select id from public.record_flashcard_reviews(
    jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'correct'),
    date '2026-12-25'
  )$$,
  'User 2 cannot review User 1 flashcard via RPC'
);

with attempted_upd as (
  update public.flashcards set front = 'Tampered' where id = current_setting('getstudy.fc_card1_id')::uuid returning id
)
select is((select count(*) from attempted_upd), 0::bigint, 'User 2 cannot update User 1 flashcard');

with attempted_del as (
  delete from public.flashcards where id = current_setting('getstudy.fc_card1_id')::uuid returning id
)
select is((select count(*) from attempted_del), 0::bigint, 'User 2 cannot delete User 1 flashcard');

-- Anon role is completely denied
set local role anon;
select throws_ok(
  $$select count(*) from public.flashcards$$,
  '42501', null, 'Anon role has no select privilege on flashcards'
);

select throws_ok(
  $$select * from public.record_flashcard_reviews(
    jsonb_build_object(current_setting('getstudy.fc_card1_id'), 'correct'),
    date '2026-12-25'
  )$$,
  '42501', null, 'Anon role cannot execute record_flashcard_reviews'
);

-- Deleting User 1 subject detaches card1 to General (subject_id = null) without deleting the flashcard
reset role;
delete from public.subjects where id = current_setting('getstudy.fc_subject_id')::uuid;

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000101';

select is(
  (select count(*) from public.flashcards where id = current_setting('getstudy.fc_card1_id')::uuid and subject_id is null),
  1::bigint,
  'Deleting a subject preserves its flashcards with subject_id set to null'
);

-- Verify User 1 card1 was untouched by duplicate-UUID error and User 2 attempts
select is(
  (select review_count from public.flashcards where id = current_setting('getstudy.fc_card1_id')::uuid),
  4,
  'User 1 flashcard review_count remains unchanged after rejected and User 2 attempts'
);

-- User 1 can delete own flashcard
with deleted_own as (
  delete from public.flashcards where id = current_setting('getstudy.fc_card2_id')::uuid returning id
)
select is((select count(*) from deleted_own), 1::bigint, 'User 1 can delete own flashcard');

select * from finish();
rollback;
