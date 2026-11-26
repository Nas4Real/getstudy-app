begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(20);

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
insert into storage.objects (bucket_id, name)
select 'study-documents', storage_path from public.documents where title = 'Published sets';
select is_empty($$select id from public.pending_documents$$, 'A published file is absent from pending reads');
select results_eq(
  $$select subject_name from public.library_documents$$,
  $$values ('Math'::text)$$,
  'Published files are searchable by their subject'
);
reset role;
select throws_ok($$
  insert into storage.objects (bucket_id, name)
  values ('study-documents', '00000000-0000-4000-8000-000000000031/10000000-0000-4000-8000-000000000031')
$$, '23503', null, 'Storage finalization cannot write an object after the reservation is gone');

select * from finish();
rollback;
