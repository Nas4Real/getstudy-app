begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(10);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000101'), ('00000000-0000-4000-8000-000000000102');
insert into auth.sessions (id,user_id) values
  ('00000000-00ab-4000-8000-000000000101','00000000-0000-4000-8000-000000000101'),
  ('00000000-00ab-4000-8000-000000000102','00000000-0000-4000-8000-000000000102');
insert into public.subjects (id, owner_id, name, color) values
  ('10100000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'Algebra', '#06b6d4');
insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('10200000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101',
   '10100000-0000-4000-8000-000000000001', 1, 'Matrices'),
  ('10200000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000101',
   '10100000-0000-4000-8000-000000000001', 2, 'Vectors');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('10300000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101',
   'Notes', 'notes.pdf', 'course_notes');
insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('00000000-0000-4000-8000-000000000101', '10200000-0000-4000-8000-000000000001',
   '10300000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('10400000-0000-4000-8000-000000000001', 'study-documents',
   '00000000-0000-4000-8000-000000000101/10300000-0000-4000-8000-000000000001',
   'embedding-test', '{"mimetype":"application/pdf"}');

select is(public.replace_document_pdf_passages_with_embeddings(
  '10300000-0000-4000-8000-000000000001', '10400000-0000-4000-8000-000000000001', 'embedding-test',
  '[{"page_number":2,"passage_number":1,"passage":"The inverse matrix reverses a mapping."},
    {"page_number":3,"passage_number":1,"passage":"The determinant is a scalar."}]',
  jsonb_build_array(
    ('[1,' || repeat('0,', 382) || '0]')::jsonb,
    ('[0,1,' || repeat('0,', 381) || '0]')::jsonb
  )
), 2, 'Index text and its embeddings together');

select throws_ok($$
  select public.replace_document_pdf_passages_with_embeddings(
    '10300000-0000-4000-8000-000000000001', '10400000-0000-4000-8000-000000000001', 'embedding-test',
    '[{"page_number":2,"passage_number":1,"passage":"An invalid replacement."}]', '[[1,0]]'
  )
$$, '22000', null, 'An invalid vector aborts replacement of the text and embeddings');

reset role;
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000101","sub":"00000000-0000-4000-8000-000000000101"}';
select lives_ok($$
  select * from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'undo a transformation',
    ('[1,' || repeat('0,', 382) || '0]')::text
  )
$$, 'A signed-in student can search a chapter using a query embedding');

select results_eq($$
  select title, page_number, passage from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'undo a transformation',
    '[1,' || repeat('0,', 382) || '0]', p_limit => 1
  )
$$, $$values ('Notes'::text, 2, 'The inverse matrix reverses a mapping.'::text)$$,
  'A query with different words finds the semantically closest page');
select results_eq($$
  select page_number from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'determinant',
    '[0,1,' || repeat('0,', 381) || '0]'
  )
$$, $$values (3),(2)$$, 'The hybrid result ranks a match in both branches first and deduplicates it');
select is_empty($$
  select * from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000002', 'inverse matrix',
    '[1,' || repeat('0,', 382) || '0]'
  )
$$, 'Neither branch searches another chapter');
select throws_ok($$
  select * from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'inverse matrix',
    '[0,' || repeat('0,', 382) || '0]'
  )
$$, '22023', null, 'A zero query vector is rejected');

set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000102","sub":"00000000-0000-4000-8000-000000000102"}';
select is_empty($$
  select * from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'inverse matrix',
    '[1,' || repeat('0,', 382) || '0]'
  )
$$, 'Another student gets no results from either branch');

reset role;
select ok(
  not has_function_privilege('anon', 'public.search_chapter_pdf_hybrid(uuid,text,text,uuid,integer)', 'EXECUTE')
    and not has_function_privilege('authenticated',
      'public.replace_document_pdf_passages_with_embeddings(uuid,uuid,text,jsonb,jsonb)', 'EXECUTE'),
  'Anonymous callers cannot search and only the worker can publish embeddings'
);
update storage.objects set version = 'new-version' where id = '10400000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000101","sub":"00000000-0000-4000-8000-000000000101"}';
select is_empty($$
  select * from public.search_chapter_pdf_hybrid(
    '10200000-0000-4000-8000-000000000001', 'inverse matrix',
    '[1,' || repeat('0,', 382) || '0]'
  )
$$, 'A changed file version hides both text and vectors from retrieval');

select * from finish();
rollback;
