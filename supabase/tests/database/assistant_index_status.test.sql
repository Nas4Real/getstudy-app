begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(8);

insert into auth.users (id) values
  ('16100000-0000-4000-8000-000000000001'),
  ('16100000-0000-4000-8000-000000000002');
insert into auth.sessions (id,user_id) values
  ('16100000-00ab-4000-8000-000000000001','16100000-0000-4000-8000-000000000001'),
  ('16100000-00ab-4000-8000-000000000002','16100000-0000-4000-8000-000000000002');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('16200000-0000-4000-8000-000000000001', '16100000-0000-4000-8000-000000000001',
   'Index status test', 'status.pdf', 'course_notes'),
  ('16200000-0000-4000-8000-000000000002', '16100000-0000-4000-8000-000000000001',
   'Unfinished upload', 'unfinished.pdf', 'course_notes');
set local role authenticated;
set local request.jwt.claims = '{"session_id":"16100000-00ab-4000-8000-000000000001","sub":"16100000-0000-4000-8000-000000000001"}';
insert into storage.objects (id, bucket_id, name, version, metadata)
values ('16300000-0000-4000-8000-000000000001', 'study-documents',
  '16100000-0000-4000-8000-000000000001/16200000-0000-4000-8000-000000000001',
  'status-v1', '{"mimetype":"application/pdf"}');

select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000001'), 'indexing', 'The current upload is queued');
set local request.jwt.claims = '{"session_id":"16100000-00ab-4000-8000-000000000002","sub":"16100000-0000-4000-8000-000000000002"}';
select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000001'), 'not_found', 'Another account cannot read queue status');

reset role;
select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '16200000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"16100000-00ab-4000-8000-000000000001","sub":"16100000-0000-4000-8000-000000000001"}';
select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000001'), 'index_failed', 'An archived current job is failed');

reset role;
update storage.objects set version = 'status-v2' where id = '16300000-0000-4000-8000-000000000001';
set local role authenticated;
select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000001'), 'indexing', 'A new file does not inherit the old failure');

reset role;
select public.replace_document_pdf_passages('16200000-0000-4000-8000-000000000001',
  '16300000-0000-4000-8000-000000000001', 'status-v2',
  '[{"page_number":1,"passage_number":1,"passage":"Une preuve"}]');
set local role authenticated;
select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000001'), 'ready', 'Searchable current passages take precedence over reindexing');

select is(public.get_assistant_index_status('16200000-0000-4000-8000-000000000002'), 'not_found',
  'An upload reservation without a source is hidden');

reset role;
select ok(not has_function_privilege('anon', 'public.get_assistant_index_status(uuid)', 'EXECUTE'),
  'Anonymous users cannot call the status RPC');
select ok(not has_table_privilege('authenticated', 'pgmq.q_getstudy_pdf_index', 'SELECT')
  and not has_table_privilege('authenticated', 'pgmq.a_getstudy_pdf_index', 'SELECT'),
  'Signed-in students cannot inspect raw queue rows');

select * from finish();
rollback;
