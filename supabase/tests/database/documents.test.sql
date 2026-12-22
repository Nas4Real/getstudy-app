begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(31);

insert into auth.users (id) values
  ('00000000-0000-4000-8000-000000000031'),
  ('00000000-0000-4000-8000-000000000032');

select ok(
  exists(select 1 from storage.buckets where id = 'study-documents' and not public
    and file_size_limit = 52428800),
  'The document bucket is private and caps uploads at 50 MiB'
);

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000031';

select lives_ok(
  $$insert into public.document_folders (name) values ('Math')$$,
  'A student can create a root folder'
);

insert into public.document_folders (name, parent_id)
select 'Problem sets', id from public.document_folders where name = 'Math';
select set_config('getstudy.document_folder', (
  select id::text from public.document_folders where name = 'Problem sets'
), true);

select throws_ok(
  $$insert into public.document_folders (name) values ('Math')$$,
  '23505', null, 'Sibling folder names are unique at the root'
);

insert into public.subjects (name, color) values ('Math', '#06b6d4');

select lives_ok($$
  insert into public.documents (title, file_name, category, folder_id, subject_id)
  select 'Sets', 'sets.pdf', 'problem_set',
    current_setting('getstudy.document_folder')::uuid, id from public.subjects
$$, 'A student can register a document in their subject and folder');

select is(
  (select storage_path from public.documents),
  (select auth.uid()::text || '/' || id::text from public.documents),
  'The object key is generated from the authenticated owner and document ID'
);

select is_empty(
  $$select id from public.library_documents$$,
  'A pending upload is absent from the library'
);

select results_eq(
  $$select title from public.pending_documents$$,
  $$values ('Sets'::text)$$,
  'The pending read returns an unfinished upload'
);

select throws_ok(
  $$delete from public.document_folders where name = 'Math'$$,
  '23503', null, 'A nonempty folder cannot be deleted'
);

select throws_ok($$
  insert into public.documents (title, file_name, category)
  values ('Invalid', '../sets.pdf', 'problem_set')
$$, '23514', null, 'File names cannot contain path separators');

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000032';

select is_empty($$select id from public.document_folders$$, 'Another student cannot read folders');
select is_empty($$select id from public.documents$$, 'Another student cannot read document metadata');
select is_empty($$select id from public.pending_documents$$, 'Another student cannot read unfinished uploads');
select throws_ok($$
  insert into public.documents (title, file_name, category, folder_id)
  values ('Foreign folder', 'sets.pdf', 'problem_set', current_setting('getstudy.document_folder')::uuid)
$$, '23503', null, 'A document cannot reference another student’s folder');
select throws_ok($$
  insert into public.document_folders (name, parent_id)
  values ('Foreign child', current_setting('getstudy.document_folder')::uuid)
$$, '23503', null, 'A folder cannot be nested under another student’s folder');

select ok(
  not has_table_privilege('anon', 'public.library_documents', 'SELECT')
    and not has_table_privilege('anon', 'public.documents', 'SELECT'),
  'Anonymous endpoints cannot read library metadata'
);
select ok(
  not has_table_privilege('anon', 'public.pending_documents', 'SELECT')
    and not has_table_privilege('authenticated', 'public.pending_documents', 'UPDATE'),
  'The pending view is a signed-in read'
);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000031';

delete from public.documents where title = 'Sets';
select is_empty($$select id from public.documents$$, 'A student can discard an incomplete upload');

insert into public.documents (title, file_name, category, subject_id)
select 'Published sets', 'sets.pdf', 'problem_set', id from public.subjects;
select set_config('getstudy.upload_path', (
  select storage_path from public.documents where title = 'Published sets'
), true);

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000032';
select throws_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', current_setting('getstudy.upload_path'))
$$, '23503', null, 'Another student cannot use the owner’s reservation to upload');
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000031';

reset role;
select ok(
  not has_table_privilege('supabase_storage_admin', 'public.documents', 'SELECT'),
  'Storage finalization needs no direct grant on student documents'
);
select ok(
  not has_function_privilege('authenticated', 'document_internal.require_upload_reservation()', 'EXECUTE')
    and not has_function_privilege('anon', 'document_internal.require_upload_reservation()', 'EXECUTE'),
  'The reservation trigger stays private'
);

set local role anon;
set local "request.jwt.claim.sub" = '';
select throws_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', current_setting('getstudy.upload_path'))
$$, '23503', 'Document upload reservation not found', 'Anonymous requests cannot look up an existing reservation');
select throws_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', '00000000-0000-4000-8000-000000000031/10000000-0000-4000-8000-000000000031')
$$, '23503', 'Document upload reservation not found', 'Anonymous requests get the same error for an unknown path');
reset role;

-- The test runner cannot SET ROLE to the managed Storage role. Simulate its
-- finalization privileges with a rollback-scoped revoke.
revoke select on public.documents from service_role;
set local role service_role;
set local "request.jwt.claim.sub" = '';
select lives_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', current_setting('getstudy.upload_path'))
$$, 'The Storage service can finalize an upload against an existing reservation');
select throws_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', '00000000-0000-4000-8000-000000000031/10000000-0000-4000-8000-000000000031')
$$, '23503', null, 'Storage finalization cannot write an object after the reservation is gone');

reset role;
set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000031';
select is_empty($$select id from public.pending_documents$$, 'A published file is absent from pending reads');
select results_eq(
  $$select subject_name from public.library_documents$$,
  $$values ('Math'::text)$$,
  'Published files are searchable by their subject'
);

-- Seed 1,050 additional folders + a nested child beyond folder #1,000 to verify complete server-side paths
insert into public.document_folders (name)
select 'Archive ' || lpad(g::text, 4, '0') from generate_series(1, 1050) g;

insert into public.document_folders (name, parent_id)
select 'Deep Exam Notes', id from public.document_folders where name = 'Archive 1050';

select results_eq(
  $$select full_path from public.list_document_folder_paths(p_search => 'Deep Exam Notes', p_limit => 10)$$,
  $$values ('Documents / Archive 1050 / Deep Exam Notes'::text)$$,
  'Folder path RPC resolves full ancestry for nested folders beyond 1,000 rows'
);

select is(
  (
    with page1 as (
      select * from public.list_document_folder_paths(p_limit => 100)
    ),
    last_row as (
      select full_path, id from page1 offset 99 limit 1
    ),
    page2 as (
      select p.* from last_row lr,
      lateral public.list_document_folder_paths(p_limit => 100, p_cursor_path => lr.full_path, p_cursor_id => lr.id) p
    )
    select (select count(*)::int from page2) + (select count(*)::int from (select id from page1 intersect select id from page2) dupes) * 1000
  ),
  100,
  'Keyset pagination over >1,000 folders returns full next page with zero duplicates'
);

select throws_ok($$
  select * from public.list_document_folder_paths(p_cursor_path => 'Documents / Archive 0001')
$$, '22023', null, 'Incomplete folder path pagination cursor is rejected');

set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000032';
select is_empty(
  $$select id from public.list_document_folder_paths(p_search => 'Archive')$$,
  'Another student cannot read owner folder paths via list_document_folder_paths'
);

select ok(
  not has_function_privilege('anon', 'public.list_document_folder_paths(text,integer,text,uuid)', 'EXECUTE'),
  'Anonymous callers cannot call list_document_folder_paths'
);
reset role;

select * from finish();
rollback;
