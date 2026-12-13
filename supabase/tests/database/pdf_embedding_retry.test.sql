begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(7);

insert into auth.users (id) values ('12100000-0000-4000-8000-000000000001');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('12200000-0000-4000-8000-000000000001', '12100000-0000-4000-8000-000000000001',
   'Embedding retry', 'retry.pdf', 'course_notes');

set local role authenticated;
set local "request.jwt.claim.sub" = '12100000-0000-4000-8000-000000000001';
insert into storage.objects (id, bucket_id, name, version, metadata)
select '12300000-0000-4000-8000-000000000001', 'study-documents', storage_path,
  'source-v1', '{"mimetype":"application/pdf"}'
from public.documents where id = '12200000-0000-4000-8000-000000000001';
reset role;

update pgmq.q_getstudy_pdf_index
set read_ct = 1, vt = clock_timestamp() + interval '3 minutes'
where message ->> 'document_id' = '12200000-0000-4000-8000-000000000001';
create temporary table retry_job as
select msg_id from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '12200000-0000-4000-8000-000000000001';
grant select on retry_job to service_role;

set local role service_role;
select is(public.replace_document_pdf_passages_with_embeddings(
  '12200000-0000-4000-8000-000000000001', '12300000-0000-4000-8000-000000000001', 'source-v1',
  '[{"page_number":1,"passage_number":1,"passage":"Existing evidence"},
    {"page_number":1,"passage_number":2,"passage":"Original wording"}]',
  format('[%1$s,%1$s]', '[1' || repeat(',0', 383) || ']')::jsonb
), 2, 'The semantic worker publishes embeddings for both passages');

select is(public.publish_pdf_index_job(
  (select msg_id from retry_job), 1,
  '[{"page_number":1,"passage_number":1,"passage":"Existing evidence"},
    {"page_number":1,"passage_number":2,"passage":"Changed wording"}]'
), 2, 'A keyword-only worker publishes the updated text for the same version');
select ok((select embedding is not null from public.document_pdf_passages
  where document_id = '12200000-0000-4000-8000-000000000001' and passage_number = 1),
  'A keyword-only retry retains the embedding for identical text and source');
select ok((select embedding is null and passage = 'Changed wording' from public.document_pdf_passages
  where document_id = '12200000-0000-4000-8000-000000000001' and passage_number = 2),
  'Changed text cannot retain the previous embedding');
select is(public.publish_pdf_index_job(
  (select msg_id from retry_job), 1, '[{"page_number":1,"passage_number":1,"passage":"Unexpected replay"}]'
), null::integer, 'A completed job cannot publish again');

reset role;
update storage.objects set version = 'source-v2' where id = '12300000-0000-4000-8000-000000000001';
set local role service_role;

select is(public.replace_document_pdf_passages(
  '12200000-0000-4000-8000-000000000001', '12300000-0000-4000-8000-000000000001', 'source-v2',
  '[{"page_number":1,"passage_number":1,"passage":"Existing evidence"}]'
), 1, 'A keyword-only worker can index the replacement version');
select ok((select count(*) = 1 and count(embedding) = 0 from public.document_pdf_passages
  where document_id = '12200000-0000-4000-8000-000000000001'),
  'A replacement version inherits no embeddings and removes omitted positions');

reset role;
select * from finish();
rollback;
