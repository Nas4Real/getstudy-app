begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(14);
insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000501'), ('00000000-0000-4000-8000-000000000502');
set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000501';
insert into public.flashcards (front, back)
select 'Card ' || n, 'Answer' from generate_series(1,201) n;
select set_config('test.batch', (select jsonb_object_agg(id, 'correct')::text
  from public.flashcards where front <> 'Card 201'), true);
select set_config('test.last', (select id::text from public.flashcards where front = 'Card 201'), true);
set local test.sid = '10000000-0000-4000-8000-000000000501';
select is((select count(*) from public.record_flashcard_session(
  current_setting('test.sid')::uuid, current_setting('test.batch')::jsonb, current_date)), 200::bigint, 'first chunk saved');
select throws_ok($$select public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'invalid'),current_date)$$, '22023', null, 'second chunk fails');
select is((select count(*) from public.record_flashcard_session(
  current_setting('test.sid')::uuid, current_setting('test.batch')::jsonb, current_date)), 200::bigint, 'retry returns original cards');
select is((select streak from public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'correct'),current_date)), 1, 'retry saves missing card');
select is((select count(*) from public.flashcards where review_count=1 and correct_count=1
  and streak=1 and next_review_date=current_date+1), 201::bigint, '201 cards scored exactly once');
select throws_ok($$select public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'incorrect'),current_date)$$, '22023', null, 'conflicting replay rejected');
select is((select streak from public.record_flashcard_session(gen_random_uuid(),
  jsonb_build_object(current_setting('test.last'),'correct'),current_date)), 2, 'new session can score again');
select is((select review_count from public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'correct'),current_date)), 2, 'delayed replay does not undo later study');
select throws_ok($$select public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'correct'),current_date+1)$$, '22023', null, 'date conflict rejected');
select throws_ok($$select public.record_flashcard_session(gen_random_uuid(),
  current_setting('test.batch')::jsonb || jsonb_build_object(current_setting('test.last'),'correct'), current_date)$$,
  '22023', null, 'max 200 per call');
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000502';
select is_empty($$select * from public.record_flashcard_session(current_setting('test.sid')::uuid,
  jsonb_build_object(current_setting('test.last'),'correct'),current_date)$$,'no cross-account replay');
select is_empty($$select * from flashcard_internal.review_receipts$$, 'receipts are private');
set local role anon;
select throws_ok($$select public.record_flashcard_session(gen_random_uuid(), '{}'::jsonb,current_date)$$,
  '42501', null, 'anonymous calls denied');
reset role;
delete from public.flashcards where owner_id='00000000-0000-4000-8000-000000000501';
select is_empty($$select * from flashcard_internal.review_receipts where session_id=current_setting('test.sid')::uuid$$,
  'deleting cards clears receipts');
select * from finish();
rollback;
