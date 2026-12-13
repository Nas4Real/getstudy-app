begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(14);

insert into auth.users (id) values
  ('15100000-0000-4000-8000-000000000001'), ('15100000-0000-4000-8000-000000000002');
insert into auth.sessions (id,user_id) values
  ('15100000-00ab-4000-8000-000000000001','15100000-0000-4000-8000-000000000001'),
  ('15100000-00ab-4000-8000-000000000002','15100000-0000-4000-8000-000000000002');
insert into public.subjects (id, owner_id, name, color) values
  ('15200000-0000-4000-8000-000000000001', '15100000-0000-4000-8000-000000000001', 'Sciences', '#06b6d4');
insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('15300000-0000-4000-8000-000000000001', '15100000-0000-4000-8000-000000000001',
   '15200000-0000-4000-8000-000000000001', 1, 'Énergie');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('15400000-0000-4000-8000-000000000001', '15100000-0000-4000-8000-000000000001', U&'E\0301tats', 'lesson.pdf', 'course_notes'),
  ('15400000-0000-4000-8000-000000000002', '15100000-0000-4000-8000-000000000001', 'États', 'exam.pdf', 'problem_set'),
  ('15400000-0000-4000-8000-000000000003', '15100000-0000-4000-8000-000000000002', 'États', 'lesson.pdf', 'course_notes');
insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('15100000-0000-4000-8000-000000000001', '15300000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-000000000001');

set local role service_role;
insert into storage.objects (bucket_id, name, version, metadata)
select 'study-documents', storage_path, 'ask-v1', '{"mimetype":"application/pdf"}' from public.documents
where id in ('15400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-000000000002', '15400000-0000-4000-8000-000000000003');
select public.replace_document_pdf_passages(d.id, o.id, 'ask-v1',
  jsonb_build_array(jsonb_build_object('page_number', 2, 'passage_number', 1, 'passage', 'Le joule mesure une énergie.')))
from public.documents d join storage.objects o on o.name = d.storage_path and o.bucket_id = 'study-documents'
where d.id in ('15400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-000000000002', '15400000-0000-4000-8000-000000000003');
update public.document_pdf_passages set embedding = ('[1' || repeat(',0', 383) || ']')::extensions.vector(384)
where document_id in ('15400000-0000-4000-8000-000000000002', '15400000-0000-4000-8000-000000000003');

set local role authenticated;
set local request.jwt.claims = '{"session_id":"15100000-00ab-4000-8000-000000000001","sub":"15100000-0000-4000-8000-000000000001"}';

select is((select count(*) from public.find_assistant_documents(' états ', null)), 2::bigint,
  'Title matches are case-insensitive and limited to the student');
select is((select count(*) from public.find_assistant_documents(U&'E\0301tats', null)), 2::bigint,
  'Canonically equivalent French titles are recognized without losing duplicate choices');
select is((select document_id from public.find_assistant_documents('LESSON.PDF', null)),
  '15400000-0000-4000-8000-000000000001'::uuid, 'A filename resolves only to an owned upload');
select is((select count(*) from public.find_assistant_documents('États', '15300000-0000-4000-8000-000000000001') where in_chapter),
  1::bigint, 'Chapter context identifies the matching linked document');
select is_empty($$select * from public.find_assistant_documents('lesson%', null)$$,
  'Document name lookup treats wildcard characters literally');
select results_eq($$select page_number, passage from public.search_assistant_document('15400000-0000-4000-8000-000000000002', 'joule', 10)$$,
  $$values (2, 'Le joule mesure une énergie.'::text)$$, 'An owned unlinked file returns its current page and excerpt');
select is_empty($$select * from public.search_assistant_document('15400000-0000-4000-8000-000000000003', 'joule', 10)$$,
  'A different account cannot retrieve a passage by document ID');
select results_eq($$
  select page_number from public.search_assistant_document_hybrid(
    '15400000-0000-4000-8000-000000000002', 'conversion électrique', '[1' || repeat(',0', 383) || ']')
$$, $$values (2)$$, 'An unlinked owned document can be searched by semantic similarity');
select is_empty($$
  select * from public.search_assistant_document_hybrid(
    '15400000-0000-4000-8000-000000000003', 'joule', '[1' || repeat(',0', 383) || ']')
$$, 'Hybrid named-document retrieval respects account isolation');

select results_eq($$
  with attempts as materialized (select public.consume_assistant_query() as wait_seconds from generate_series(1, 31))
  select count(*) filter (where wait_seconds = 0), count(*) filter (where wait_seconds between 1 and 60) from attempts
$$, $$values (30::bigint, 1::bigint)$$, 'The shared quota accepts the first 30 requests and bounds the next wait');
set local request.jwt.claims = '{"session_id":"15100000-00ab-4000-8000-000000000002","sub":"15100000-0000-4000-8000-000000000002"}';
select is(public.consume_assistant_query(), 0, 'A second account has its own quota');

reset role;
update storage.objects set version = 'ask-v2'
where name = '15100000-0000-4000-8000-000000000001/15400000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"15100000-00ab-4000-8000-000000000001","sub":"15100000-0000-4000-8000-000000000001"}';
select is_empty($$select * from public.search_assistant_document('15400000-0000-4000-8000-000000000002', 'joule', 10)$$,
  'Replacing a file version hides its old passage');
select is_empty($$
  select * from public.search_assistant_document_hybrid(
    '15400000-0000-4000-8000-000000000002', 'joule', '[1' || repeat(',0', 383) || ']')
$$, 'Hybrid named-document retrieval also excludes replaced versions');

reset role;
select ok(not has_function_privilege('anon', 'public.find_assistant_documents(text,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.search_assistant_document(uuid,text,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.search_assistant_document_hybrid(uuid,text,text,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.consume_assistant_query()', 'EXECUTE')
  and not has_table_privilege('authenticated', 'assistant_internal.query_windows', 'UPDATE'),
  'Anonymous callers cannot use the RPCs and students cannot update the quota table');

select * from finish();
rollback;
