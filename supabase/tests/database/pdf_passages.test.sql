begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(17);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000081'), ('00000000-0000-4000-8000-000000000082');
insert into auth.sessions (id,user_id) values
  ('00000000-00ab-4000-8000-000000000081','00000000-0000-4000-8000-000000000081'),
  ('00000000-00ab-4000-8000-000000000082','00000000-0000-4000-8000-000000000082');
insert into public.subjects (id, owner_id, name, color) values
  ('81000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000081', 'Algebra', '#06b6d4');
insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('82000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000081',
   '81000000-0000-4000-8000-000000000001', 1, 'Linear maps'),
  ('82000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000081',
   '81000000-0000-4000-8000-000000000001', 2, 'Matrices');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('83000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000081',
   'Algebra handbook', 'algebra.pdf', 'course_notes'),
  ('83000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000081',
   'Practice problems', 'problems.pdf', 'problem_set');
insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('00000000-0000-4000-8000-000000000081',
   '82000000-0000-4000-8000-000000000001', '83000000-0000-4000-8000-000000000001'),
  ('00000000-0000-4000-8000-000000000081',
   '82000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000002');

set local role service_role;
insert into storage.objects (id, bucket_id, name, version, metadata)
values (
  '84000000-0000-4000-8000-000000000001', 'study-documents',
  '00000000-0000-4000-8000-000000000081/83000000-0000-4000-8000-000000000001',
  'first-version', '{"mimetype":"application/pdf"}'
);

select results_eq(
  $$select storage_object_id, storage_version from public.get_document_pdf_source('83000000-0000-4000-8000-000000000001')$$,
  $$values ('84000000-0000-4000-8000-000000000001'::uuid, 'first-version'::text)$$,
  'The indexing worker can resolve the current PDF object version'
);
select is_empty($$select * from public.get_document_pdf_source('83000000-0000-4000-8000-000000000002')$$,
  'An unfinished upload is not an index source');
select is(
  public.replace_document_pdf_passages(
    '83000000-0000-4000-8000-000000000001', '84000000-0000-4000-8000-000000000001', 'first-version',
    '[{"page_number":2,"passage_number":1,"passage":"Example 2: The matrix inverse is unique."}]'
  ), 1, 'The worker can publish text tied to its document and page'
);
select is(
  public.replace_document_pdf_passages(
    '83000000-0000-4000-8000-000000000001', '84000000-0000-4000-8000-000000000001', 'first-version',
    '[{"page_number":2,"passage_number":1,"passage":"Example 2: The matrix inverse is unique."}]'
  ), 1, 'Repeating an indexing job safely replaces its previous passages'
);
select throws_ok($$
  select public.replace_document_pdf_passages(
    '83000000-0000-4000-8000-000000000001', '84000000-0000-4000-8000-000000000001', 'no-longer-current',
    '[{"page_number":1,"passage_number":1,"passage":"A stale matrix inverse"}]'
  )
$$, '22023', null, 'A worker cannot publish passages for an outdated file version');
select throws_ok($$
  select public.replace_document_pdf_passages(
    '83000000-0000-4000-8000-000000000001', '84000000-0000-4000-8000-000000000001', 'first-version',
    '[{"page_number":0,"passage_number":1,"passage":"Invalid page"}]'
  )
$$, '23514', null, 'A failed replacement keeps the previous index intact');

reset role;
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000081","sub":"00000000-0000-4000-8000-000000000081"}';

select lives_ok($$
  select * from public.search_chapter_pdf_passages(
    '82000000-0000-4000-8000-000000000001', 'matrix inverse'
  )
$$, 'A signed-in student can search for source text within a chapter');

select results_eq($$
  select title, page_number, passage from public.search_chapter_pdf_passages(
    '82000000-0000-4000-8000-000000000001', 'matrix inverse'
  )
$$, $$values ('Algebra handbook'::text, 2, 'Example 2: The matrix inverse is unique.'::text)$$,
  'Search returns the source title, physical page and original indexed text');
select is_empty($$
  select * from public.search_chapter_pdf_passages('82000000-0000-4000-8000-000000000002', 'matrix inverse')
$$, 'Search excludes other chapters in the same account');
select is_empty($$
  select * from public.search_chapter_pdf_passages(
    '82000000-0000-4000-8000-000000000001', 'matrix inverse', '83000000-0000-4000-8000-000000000002'
  )
$$, 'A selected document further narrows chapter scope');
select is_empty($$
  select * from public.search_chapter_pdf_passages('82000000-0000-4000-8000-000000000001', '-unrelated')
$$, 'A negation without a searchable term returns no passages');
select ok(
  not has_function_privilege('authenticated', 'public.get_document_pdf_source(uuid)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.replace_document_pdf_passages(uuid,uuid,text,jsonb)', 'EXECUTE')
    and not has_table_privilege('authenticated', 'public.document_pdf_passages', 'INSERT'),
  'Students cannot use worker-only source or write operations'
);
select ok(
  not has_function_privilege('anon', 'public.search_chapter_pdf_passages(uuid,text,uuid,integer)', 'EXECUTE')
    and not has_table_privilege('anon', 'public.document_pdf_passages', 'SELECT'),
  'Anonymous callers cannot read extracted text'
);

set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000082","sub":"00000000-0000-4000-8000-000000000082"}';
select is_empty($$
  select * from public.search_chapter_pdf_passages('82000000-0000-4000-8000-000000000001', 'matrix inverse')
$$, 'Another account cannot retrieve passages even with the chapter ID');
select is_empty($$select passage from public.document_pdf_passages$$,
  'The underlying table also hides passages from another account');

reset role;
update storage.objects set version = 'second-version' where id = '84000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000081","sub":"00000000-0000-4000-8000-000000000081"}';
select is_empty($$
  select * from public.search_chapter_pdf_passages('82000000-0000-4000-8000-000000000001', 'matrix inverse')
$$, 'Replacing a file also hides passages indexed from its previous version');
select is_empty($$select passage from public.document_pdf_passages$$,
  'A stale version is hidden even on direct table reads');

select * from finish();
rollback;
