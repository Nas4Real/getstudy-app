begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(18);

insert into auth.users (id) values ('00000000-0000-4000-8000-000000000091');
insert into public.documents (id, owner_id, title, file_name, category) values
  ('93000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000091',
   'Queued PDF', 'queue.pdf', 'course_notes'),
  ('93000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000091',
   'Text only', 'notes.txt', 'course_notes');

select is_empty($$select msg_id from pgmq.q_getstudy_pdf_index
  where message ->> 'document_id' = '93000000-0000-4000-8000-000000000001'$$,
  'Reserving a PDF before it uploads creates no job');

set local role authenticated;
set local "request.jwt.claim.sub" = '00000000-0000-4000-8000-000000000091';
insert into storage.objects (id, bucket_id, name, version, metadata)
values
  ('94000000-0000-4000-8000-000000000001', 'study-documents',
   '00000000-0000-4000-8000-000000000091/93000000-0000-4000-8000-000000000001',
   'queue-version-one', '{"mimetype":"application/pdf"}'),
  ('94000000-0000-4000-8000-000000000002', 'study-documents',
   '00000000-0000-4000-8000-000000000091/93000000-0000-4000-8000-000000000002',
   'queue-text-version', '{"mimetype":"text/plain"}');

reset role;
select ok(
  not has_function_privilege('authenticated', 'public.claim_pdf_index_job()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.finish_pdf_index_job(bigint,integer,text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.renew_pdf_index_job(bigint,integer)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.publish_pdf_index_job(bigint,integer,jsonb,jsonb)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.claim_pdf_index_job()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'document_internal.enqueue_pdf_index()', 'EXECUTE')
    and not has_table_privilege('authenticated', 'pgmq.q_getstudy_pdf_index', 'SELECT'),
  'Queue jobs and write operations are private to the worker'
);

update storage.objects set metadata = metadata || '{"size":100}'::jsonb
where id = '94000000-0000-4000-8000-000000000001';
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index where message ->> 'document_id'
    in ('93000000-0000-4000-8000-000000000001', '93000000-0000-4000-8000-000000000002')),
  1::bigint, 'Only PDF uploads enqueue a job, and unrelated metadata updates leave that job unchanged'
);
set local role service_role;

select set_config('getstudy.test_pdf_job', (select to_jsonb(j)::text from public.claim_pdf_index_job() j), true);
select results_eq($$
  select j.document_id, j.storage_object_id, j.storage_version, j.attempt
  from jsonb_to_record(current_setting('getstudy.test_pdf_job')::jsonb)
      as j(document_id uuid, storage_object_id uuid, storage_version text, attempt integer)
$$, $$values (
  '93000000-0000-4000-8000-000000000001'::uuid,
  '94000000-0000-4000-8000-000000000001'::uuid,
  'queue-version-one'::text,
  1
)$$, 'The indexing worker claims the exact completed upload');
select is_empty($$select * from public.claim_pdf_index_job()$$, 'A current lease hides the job from other workers');

select ok(public.finish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1, 'retry'
), 'A transient failure leaves the job queued for retry');

update pgmq.q_getstudy_pdf_index set vt = clock_timestamp() - interval '1 second'
where msg_id = (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint;
select ok(not public.finish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1, 'done'
), 'An expired worker cannot acknowledge the job');
select results_eq($$select attempt from public.claim_pdf_index_job()$$, $$values (2)$$,
  'The next worker gets the second attempt after lease expiry');
select ok(not public.finish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1, 'done'
), 'An older attempt cannot acknowledge a reclaimed job');
select is(public.publish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1,
  '[{"page_number":2,"passage_number":1,"passage":"Old attempt."}]'
), null::integer, 'An older attempt cannot publish after a reclaim');
select ok(not public.renew_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1
), 'An older attempt cannot renew a reclaimed lease');

update pgmq.q_getstudy_pdf_index set vt = clock_timestamp() - interval '1 second'
where msg_id = (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint;
select results_eq($$select attempt from public.claim_pdf_index_job()$$, $$values (3)$$,
  'An interrupted worker leaves the job available for its final attempt');
select ok(public.finish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 3, 'retry'
), 'Exhausting the retry limit archives the job');
select results_eq($$
  select read_ct from pgmq.a_getstudy_pdf_index
  where msg_id = (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint
$$, $$values (3)$$, 'The archive records the exhausted attempt');

reset role;
update storage.objects set version = 'queue-version-two' where id = '94000000-0000-4000-8000-000000000001';
set local role service_role;
select set_config('getstudy.test_pdf_job', (select to_jsonb(j)::text from public.claim_pdf_index_job() j), true);
select is(current_setting('getstudy.test_pdf_job')::jsonb ->> 'storage_version', 'queue-version-two',
  'Replacing a PDF enqueues its new version');
select ok(public.renew_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1
), 'An active worker can renew its lease');
select is(public.publish_pdf_index_job(
  (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint, 1,
  '[{"page_number":2,"passage_number":1,"passage":"The current attempt."}]'
), 1, 'The current worker can publish its queued file version');
select is_empty($$
  select msg_id from pgmq.q_getstudy_pdf_index
  where msg_id = (current_setting('getstudy.test_pdf_job')::jsonb ->> 'job_id')::bigint
$$, 'Publication removes the job in the same transaction');

select * from finish();
rollback;
