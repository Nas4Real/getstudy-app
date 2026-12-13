begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(10);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000121'), ('00000000-0000-4000-8000-000000000122');
insert into auth.sessions (id,user_id) values
  ('00000000-00ab-4000-8000-000000000121','00000000-0000-4000-8000-000000000121'),
  ('00000000-00ab-4000-8000-000000000122','00000000-0000-4000-8000-000000000122');
insert into public.subjects (id, owner_id, name, color) values
  ('12100000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000121', 'Algebra OCR', '#06b6d4');
insert into public.chapters (id, owner_id, subject_id, number, title) values
  ('12200000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000121',
   '12100000-0000-4000-8000-000000000001', 1, 'Matrices');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('12300000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000121',
   'Scanned notes PNG', 'notes.png', 'course_notes');
insert into public.chapter_documents (owner_id, chapter_id, document_id) values
  ('00000000-0000-4000-8000-000000000121',
   '12200000-0000-4000-8000-000000000001', '12300000-0000-4000-8000-000000000001');

set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000121","sub":"00000000-0000-4000-8000-000000000121"}';
insert into storage.objects (id, bucket_id, name, version, metadata)
values (
  '12400000-0000-4000-8000-000000000001', 'study-documents',
  '00000000-0000-4000-8000-000000000121/12300000-0000-4000-8000-000000000001',
  'ocr-image-v1', '{"mimetype":"image/png"}'
);
reset role;
set local role service_role;

select set_config('getstudy.test_ocr_job', (select to_jsonb(j)::text from public.claim_pdf_index_job() j), true);
select results_eq($$
  select (current_setting('getstudy.test_ocr_job')::jsonb ->> 'document_id')::uuid
$$, $$values ('12300000-0000-4000-8000-000000000001'::uuid)$$,
  'Uploading an image to the private study library queues it for indexing');
select results_eq($$
  select mime_type from public.get_document_index_source('12300000-0000-4000-8000-000000000001')
$$, $$values ('image/png'::text)$$, 'The worker can resolve the image and its type');
select is(public.publish_pdf_index_job(
  (current_setting('getstudy.test_ocr_job')::jsonb ->> 'job_id')::bigint, 1,
  '[{"page_number":1,"passage_number":1,"passage":"The matrix inverse is unique.","extraction_method":"ocr"}]'
), 1, 'A worker can publish OCR provenance for an uploaded image');
select throws_ok($$
  select public.replace_document_pdf_passages(
    '12300000-0000-4000-8000-000000000001', '12400000-0000-4000-8000-000000000001',
    'ocr-image-v1', '[{"page_number":1,"passage_number":1,"passage":"Invalid","extraction_method":"unknown"}]'
  )
$$, '23514', null, 'Invalid provenance is rejected without replacing the previous passages');
reset role;

select ok(
  not has_function_privilege('anon', 'public.search_chapter_document_passages(uuid,text,uuid,integer,text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.get_document_index_source(uuid)', 'EXECUTE'),
  'The image citation API requires membership and the source lookup is worker-only'
);
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000121","sub":"00000000-0000-4000-8000-000000000121"}';

select results_eq($$
  select title, page_number, passage, mime_type, extraction_method
  from public.search_chapter_document_passages('12200000-0000-4000-8000-000000000001', 'matrix inverse')
$$, $$values ('Scanned notes PNG'::text, 1, 'The matrix inverse is unique.'::text, 'image/png'::text, 'ocr'::text)$$,
  'Keyword search returns image content with OCR provenance');
select results_eq($$
  select passage from public.search_chapter_document_passages(
    '12200000-0000-4000-8000-000000000001', 'matrix inverse',
    p_embedding => '[1,' || repeat('0,', 382) || '0]'
  )
$$, $$values ('The matrix inverse is unique.'::text)$$, 'Hybrid search can still return an OCR keyword hit');

set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000122","sub":"00000000-0000-4000-8000-000000000122"}';
select is_empty($$
  select * from public.search_chapter_document_passages('12200000-0000-4000-8000-000000000001', 'matrix inverse')
$$, 'Another student cannot see image passages or provenance');

reset role;
update storage.objects set version = 'ocr-image-v2' where id = '12400000-0000-4000-8000-000000000001';
set local role service_role;
select is((select storage_version from public.claim_pdf_index_job()), 'ocr-image-v2',
  'A changed image version creates a new indexing job');
reset role;
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000121","sub":"00000000-0000-4000-8000-000000000121"}';
select is_empty($$
  select * from public.search_chapter_document_passages('12200000-0000-4000-8000-000000000001', 'matrix inverse')
$$, 'A replacement image hides the old OCR passages immediately');

select * from finish();
rollback;
