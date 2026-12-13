begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(26);

select has_function('public', 'publish_pdf_evidence_job',
  array['bigint', 'integer', 'jsonb', 'jsonb', 'text', 'jsonb'],
  'The worker can publish page evidence alongside passages');
select has_function('public', 'get_document_page_evidence', array['uuid', 'integer'],
  'The caller can look up evidence for a physical page');

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000081'), ('00000000-0000-4000-8000-000000000082');
insert into auth.sessions (id,user_id) values
  ('00000000-00ab-4000-8000-000000000081','00000000-0000-4000-8000-000000000081'),
  ('00000000-00ab-4000-8000-000000000082','00000000-0000-4000-8000-000000000082');
insert into public.documents (id, owner_id, title, file_name, category)
values ('92000000-0000-4000-8000-000000000081', '00000000-0000-4000-8000-000000000081',
  'Figure worksheet', 'figures.pdf', 'course_notes');
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000081","sub":"00000000-0000-4000-8000-000000000081"}';
insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('92100000-0000-4000-8000-000000000081', 'study-documents',
   '00000000-0000-4000-8000-000000000081/92000000-0000-4000-8000-000000000081',
   'page-version-one', '{"mimetype":"application/pdf"}');
reset role;

select ok(not has_table_privilege('authenticated', 'document_internal.page_evidence', 'SELECT')
  and not has_function_privilege('anon', 'public.get_document_page_evidence(uuid,integer)', 'EXECUTE'),
  'Page source records stay private and the page lookup requires authentication');
select ok(not has_function_privilege('authenticated',
  'public.publish_pdf_evidence_job(bigint,integer,jsonb,jsonb,text,jsonb)', 'EXECUTE'),
  'Students cannot publish extraction evidence');
select ok(not has_function_privilege('anon', 'public.get_document_crop_source(uuid,integer,integer)', 'EXECUTE'),
  'The crop source lookup requires authentication');

set local role service_role;
select set_config('getstudy.evidence.job', (select job_id::text from public.claim_pdf_index_job()), true);
select set_config('getstudy.evidence.passages',
  '[{"page_number":2,"passage_number":1,"passage":"Courbe avec ses axes."}]', true);
select set_config('getstudy.evidence.pages',
  '[{"page":1,"width":600,"height":800,"rotation":0,"regions":[]},{"page":2,"width":800,"height":600,"rotation":90,"regions":[{"kind":"graph","x0":0.1,"y0":0.2,"x1":0.8,"y1":0.9},{"kind":"table","x0":0.1,"y0":0.05,"x1":0.8,"y1":0.18}]}]', true);
select throws_ok($$select public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  '[{"page":1,"width":600,"height":800,"rotation":0,"regions":[]},{"page":2,"width":800,"height":600,"rotation":90,"regions":[{"kind":"figure","x0":0.9,"y0":0.2,"x1":0.8,"y1":1}]}]')$$,
  '22023', 'Invalid page region', 'A rectangle with inverted bounds is rejected');
select throws_ok($$select public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  '[{"page":1,"width":600,"height":800,"rotation":0,"regions":[]}]')$$,
  '22023', 'Passage page is missing from the manifest', 'Publication requires geometry for every passage page');
select throws_ok($$select public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  jsonb_set(current_setting('getstudy.evidence.pages')::jsonb, '{0,width}', '"600"'))$$,
  '22023', 'Invalid page geometry', 'Numeric page fields must be JSON numbers');
select throws_ok($$select public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  jsonb_set(current_setting('getstudy.evidence.pages')::jsonb, '{1,regions,0,x0}', '"0.1"'))$$,
  '22023', 'Invalid page region', 'Region coordinates must be JSON numbers');
select is_empty($$select 1 from public.document_pdf_passages
  where document_id = '92000000-0000-4000-8000-000000000081'$$,
  'Rejected geometry publishes no text');
select is(public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  current_setting('getstudy.evidence.pages')::jsonb), 1,
  'The same lease can atomically publish valid evidence and text after a rejected attempt');
select is(public.publish_pdf_evidence_job(current_setting('getstudy.evidence.job')::bigint, 1,
  current_setting('getstudy.evidence.passages')::jsonb, null, repeat('a',64),
  current_setting('getstudy.evidence.pages')::jsonb), null::integer,
  'A completed lease cannot publish evidence again');
select is((select source_sha256 from document_internal.page_evidence
  where document_id = '92000000-0000-4000-8000-000000000081'), repeat('a',64),
  'The source digest is stored privately');

set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000081","sub":"00000000-0000-4000-8000-000000000081"}';
select is(public.get_document_page_evidence('92000000-0000-4000-8000-000000000081', 2),
  current_setting('getstudy.evidence.pages')::jsonb -> 1, 'The owner reads rotated graph and table evidence');
select is(public.get_document_page_evidence('92000000-0000-4000-8000-000000000081', 1) ->> 'page', '1',
  'A page without a text passage still has geometry');
select is(public.get_document_page_evidence('92000000-0000-4000-8000-000000000081', 3), null::jsonb,
  'A non-existent page has no evidence');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, 1),
  jsonb_build_object('storage_path', '00000000-0000-4000-8000-000000000081/92000000-0000-4000-8000-000000000081',
    'storage_object_id', '92100000-0000-4000-8000-000000000081', 'storage_version', 'page-version-one',
    'source_sha256', repeat('a', 64), 'mime_type', 'application/pdf', 'bounds', '[0.1,0.2,0.8,0.9]'::jsonb),
  'Crop authorization binds the stored rectangle and digest to the exact object version');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, null) -> 'bounds',
  '[0,0,1,1]'::jsonb, 'An authorized whole-page fallback has a fixed full-page rectangle');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, 3),
  null::jsonb, 'A region outside the stored manifest returns no authorization');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', -2147483648, 1),
  null::jsonb, 'Invalid page ordinals fail closed without an integer overflow');
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000082","sub":"00000000-0000-4000-8000-000000000082"}';
select is(public.get_document_page_evidence('92000000-0000-4000-8000-000000000081', 2), null::jsonb,
  'A different student cannot see the page evidence');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, 1),
  null::jsonb, 'A different student cannot authorize a crop');

reset role;
update storage.objects set version = 'page-version-two' where id = '92100000-0000-4000-8000-000000000081';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"00000000-00ab-4000-8000-000000000081","sub":"00000000-0000-4000-8000-000000000081"}';
select is(public.get_document_page_evidence('92000000-0000-4000-8000-000000000081', 2), null::jsonb,
  'Replacement hides the previous manifest before indexing finishes');
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, 1),
  null::jsonb, 'Replacement invalidates authorization before indexing finishes');
reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = '92100000-0000-4000-8000-000000000081';
set local storage.allow_delete_query = 'false';
set local role authenticated;
select is(public.get_document_crop_source('92000000-0000-4000-8000-000000000081', 2, 1),
  null::jsonb, 'Removing the Storage object revokes the crop even while the document exists');
reset role;
delete from public.documents where id = '92000000-0000-4000-8000-000000000081';
select is_empty($$select 1 from document_internal.page_evidence
  where document_id = '92000000-0000-4000-8000-000000000081'$$,
  'Document deletion cascades to the page evidence record');

select * from finish();
rollback;
