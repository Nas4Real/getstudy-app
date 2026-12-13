begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(17);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000071'),
  ('00000000-0000-4000-8000-000000000072');
insert into public.subjects (id, owner_id, name, color) values
  ('71000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000071', 'Algebra', '#06b6d4'),
  ('71000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000072', 'Algebra', '#06b6d4');
insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('72000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000071',
   '71000000-0000-4000-8000-000000000001', 1, 'Matrix arithmetic'),
  ('72000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000071',
   '71000000-0000-4000-8000-000000000001', 2, 'Linear maps'),
  ('72000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000072',
   '71000000-0000-4000-8000-000000000002', 1, 'Matrix arithmetic');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('73000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000071',
   'Algebra handbook', 'algebra.pdf', 'course_notes'),
  ('73000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000071',
   'Exercises awaiting upload', 'exercises.pdf', 'problem_set'),
  ('73000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000072',
   'Algebra handbook', 'algebra.pdf', 'course_notes');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000071';

insert into storage.objects (bucket_id, name)
select 'study-documents', storage_path from public.documents
where id = '73000000-0000-4000-8000-000000000001';

select lives_ok($$
  insert into public.chapter_documents (chapter_id, document_id) values
    ('72000000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000001')
$$, 'A student can link their uploaded document to their chapter');

select lives_ok($$
  insert into public.chapter_documents (chapter_id, document_id) values
    ('72000000-0000-4000-8000-000000000002', '73000000-0000-4000-8000-000000000001'),
    ('72000000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000002')
$$, 'One document can serve multiple chapters and a chapter can hold multiple documents');

select throws_ok($$
  insert into public.chapter_documents (chapter_id, document_id) values
    ('72000000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000001')
$$, '23505', null, 'A chapter has at most one link to the same document');

select results_eq(
  $$select document_id, title, file_name from public.chapter_library_documents
    where chapter_id = '72000000-0000-4000-8000-000000000001'$$,
  $$values ('73000000-0000-4000-8000-000000000001'::uuid, 'Algebra handbook'::text, 'algebra.pdf'::text)$$,
  'Chapter lookup returns the published file and excludes an unfinished upload'
);

select throws_ok($$
  insert into public.chapter_documents (chapter_id, document_id) values
    ('72000000-0000-4000-8000-000000000003', '73000000-0000-4000-8000-000000000001')
$$, '23503', null, 'A student cannot link to a chapter owned by someone else');
select throws_ok($$
  insert into public.chapter_documents (chapter_id, document_id) values
    ('72000000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000003')
$$, '23503', null, 'A student cannot link a document owned by someone else');
select throws_ok($$
  insert into public.chapter_documents (owner_id, chapter_id, document_id) values
    ('00000000-0000-4000-8000-000000000072',
     '72000000-0000-4000-8000-000000000003', '73000000-0000-4000-8000-000000000003')
$$, '42501', null, 'A request cannot supply a different owner');

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000072';

select is_empty($$select document_id from public.chapter_documents$$, 'Another student cannot read chapter links');
select is_empty($$select document_id from public.chapter_library_documents$$, 'Another student cannot read chapter files');
select is_empty($$
  delete from public.chapter_documents returning document_id
$$, 'Another student cannot delete chapter links');
select ok(
  not has_table_privilege('anon', 'public.chapter_documents', 'SELECT')
    and not has_any_column_privilege('anon', 'public.chapter_documents', 'INSERT')
    and not has_table_privilege('anon', 'public.chapter_library_documents', 'SELECT'),
  'Anonymous requests cannot access the chapter document endpoints'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000071';

select results_eq(
  $$delete from public.chapter_documents
    where chapter_id = '72000000-0000-4000-8000-000000000002'
    returning document_id$$,
  $$values ('73000000-0000-4000-8000-000000000001'::uuid)$$,
  'A student can unlink a document without deleting it'
);
select is(
  (select count(*) from public.chapter_library_documents),
  1::bigint,
  'Unlinking one chapter leaves the document in its other chapter'
);

-- This rollback-only fixture has a catalog row and no file bytes. The app uses the Storage API.
set local storage.allow_delete_query = 'true';
delete from storage.objects
where bucket_id = 'study-documents' and name = (
  select storage_path from public.documents where id = '73000000-0000-4000-8000-000000000001'
);
set local storage.allow_delete_query = 'false';

select is_empty($$select document_id from public.chapter_library_documents$$,
  'A removed Storage object is ineligible before its metadata is deleted');

delete from public.documents where id = '73000000-0000-4000-8000-000000000001';
select is_empty($$
  select document_id from public.chapter_documents where document_id = '73000000-0000-4000-8000-000000000001'
$$, 'Deleting a document cascades to its chapter links');

delete from public.chapters where id = '72000000-0000-4000-8000-000000000001';
select is_empty($$select chapter_id from public.chapter_documents$$, 'Deleting a chapter removes its links');
select is(
  (select count(*) from public.documents where id = '73000000-0000-4000-8000-000000000002'),
  1::bigint,
  'Deleting the chapter preserves the linked document'
);

select * from finish();
rollback;
