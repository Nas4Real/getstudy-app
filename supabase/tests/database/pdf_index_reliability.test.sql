begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(34);

insert into auth.users (id) values
  ('18100000-0000-4000-8000-000000000001'),
  ('18100000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('18100000-00ab-4000-8000-000000000001', '18100000-0000-4000-8000-000000000001'),
  ('18100000-00ab-4000-8000-000000000002', '18100000-0000-4000-8000-000000000002');

insert into public.documents (id, owner_id, title, file_name, category) values
  ('18200000-0000-4000-8000-000000000001', '18100000-0000-4000-8000-000000000001',
   'Calculus PDF', 'calc.pdf', 'course_notes'),
  ('18200000-0000-4000-8000-000000000002', '18100000-0000-4000-8000-000000000001',
   'Plain notes', 'notes.txt', 'summary'),
  ('18200000-0000-4000-8000-000000000003', '18100000-0000-4000-8000-000000000001',
   'To delete PDF', 'delete-me.pdf', 'problem_set');

set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';

insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('18300000-0000-4000-8000-000000000001', 'study-documents',
   '18100000-0000-4000-8000-000000000001/18200000-0000-4000-8000-000000000001',
   'rel-v1', '{"mimetype":"application/pdf"}'),
  ('18300000-0000-4000-8000-000000000002', 'study-documents',
   '18100000-0000-4000-8000-000000000001/18200000-0000-4000-8000-000000000002',
   'rel-txt-v1', '{"mimetype":"text/plain"}'),
  ('18300000-0000-4000-8000-000000000003', 'study-documents',
   '18100000-0000-4000-8000-000000000001/18200000-0000-4000-8000-000000000003',
   'rel-del-v1', '{"mimetype":"application/pdf"}');

-- 1. Privilege boundaries
reset role;
select ok(
  not has_function_privilege('anon', 'public.get_documents_index_status(uuid[])', 'EXECUTE')
    and not has_function_privilege('anon', 'public.retry_document_index(uuid)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.claim_pdf_index_job_v2()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.record_pdf_worker_heartbeat(text,text,integer,integer,text,boolean,integer)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.record_pdf_index_metric(bigint,uuid,integer,text,integer,integer,integer,text,text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.get_pdf_index_health()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.purge_orphaned_pdf_index_jobs()', 'EXECUTE')
    and not has_table_privilege('authenticated', 'document_internal.worker_heartbeats', 'SELECT')
    and not has_table_privilege('authenticated', 'document_internal.index_job_metrics', 'SELECT')
    and not has_table_privilege('authenticated', 'document_internal.index_retry_requests', 'SELECT'),
  'Worker telemetry and retry internals are hidden from anon and authenticated roles'
);

-- 2. Batched status reports queued for PDF and unsupported for text
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';

select results_eq($$
  select document_id, status, can_retry
  from public.get_documents_index_status(array[
    '18200000-0000-4000-8000-000000000001'::uuid,
    '18200000-0000-4000-8000-000000000002'::uuid
  ])
  order by document_id
$$, $$values
  ('18200000-0000-4000-8000-000000000001'::uuid, 'queued'::text, false),
  ('18200000-0000-4000-8000-000000000002'::uuid, 'unsupported'::text, false)
$$, 'Batched status distinguishes queued PDFs from unsupported text files');

-- 3. Cross-account isolation on batch status and retry
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000002","sub":"18100000-0000-4000-8000-000000000002"}';
select is_empty($$
  select * from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])
$$, 'Another account receives no status rows for unowned documents');
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'error',
  'not_found',
  'Another account cannot retry an unowned document'
);

-- 4. Oversized batch input rejected
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select throws_ok($$
  select * from public.get_documents_index_status(
    array(select gen_random_uuid() from generate_series(1, 51))
  )
$$, '22023', null, 'Batched status rejects arrays larger than 50 document IDs');

-- 5. Retrying an already queued or unsupported document is rejected cleanly without duplicate enqueue
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'error',
  'already_queued',
  'Retrying an already queued document returns already_queued'
);
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000002') ->> 'error',
  'unsupported',
  'Retrying an unsupported text file returns unsupported'
);

-- 6. Orphaned PGMQ cleanup when Storage object is deleted
reset role;
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index
   where message ->> 'document_id' = '18200000-0000-4000-8000-000000000003'),
  1::bigint,
  'Delete target PDF starts with 1 queued PGMQ job'
);
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = '18300000-0000-4000-8000-000000000003';
set local storage.allow_delete_query = 'false';
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index
   where message ->> 'document_id' = '18200000-0000-4000-8000-000000000003'),
  0::bigint,
  'Deleting a Storage object purges its orphaned PGMQ queue job immediately'
);

-- 7. Orphaned PGMQ cleanup when Storage object version is replaced
update storage.objects set version = 'rel-v2'
where id = '18300000-0000-4000-8000-000000000001';
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index
   where message ->> 'document_id' = '18200000-0000-4000-8000-000000000001'
     and message ->> 'storage_version' = 'rel-v1'),
  0::bigint,
  'Replacing a Storage object purges stale queued jobs for the superseded version'
);
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index
   where message ->> 'document_id' = '18200000-0000-4000-8000-000000000001'
     and message ->> 'storage_version' = 'rel-v2'),
  1::bigint,
  'Replacing a Storage object leaves the fresh version queued'
);

-- 8. Worker claims v2 job via claim_pdf_index_job_v2 -> status transitions queued -> indexing
set local role service_role;
select set_config(
  'getstudy.rel_job',
  (select to_jsonb(j)::text from public.claim_pdf_index_job_v2() j),
  true
);
select ok(
  (current_setting('getstudy.rel_job')::jsonb ->> 'document_id') = '18200000-0000-4000-8000-000000000001'
    and (current_setting('getstudy.rel_job')::jsonb ->> 'enqueued_at') is not null,
  'claim_pdf_index_job_v2 returns the queued job with enqueued_at timestamp'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is(
  (select status from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])),
  'indexing',
  'Claimed in-flight job reports indexing status'
);

-- 9. Worker fails job -> status becomes failed with can_retry = true
set local role service_role;
select ok(
  public.finish_pdf_index_job(
    (current_setting('getstudy.rel_job')::jsonb ->> 'job_id')::bigint,
    1,
    'failed'
  ),
  'Worker archives failed job'
);

set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select results_eq($$
  select status, can_retry, retries_remaining, (failed_at is not null)
  from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])
$$, $$values ('failed'::text, true, 3, true)$$, 'Archived job reports failed with failed_at set and 3 retries remaining');

-- 10. Student retries failed job -> re-enqueues, clears failed_at, and decrements budget (up to 3 max)
select results_eq($$
  select r ->> 'status', (r ->> 'retries_remaining')::integer
  from (select public.retry_document_index('18200000-0000-4000-8000-000000000001') as r) s
$$, $$values ('queued'::text, 2)$$, 'First manual retry re-enqueues and leaves 2 retries remaining');

select is(
  (select failed_at from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])),
  null::timestamptz,
  'Retried queued document clears historical failed_at'
);

-- Exhaust remaining 2 retries by archiving each queued retry
reset role;
select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '18200000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is(
  (public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'retries_remaining')::integer,
  1,
  'Second manual retry leaves 1 retry remaining'
);
reset role;
select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '18200000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is(
  (public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'retries_remaining')::integer,
  0,
  'Third manual retry leaves 0 retries remaining'
);
reset role;
select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '18200000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'error',
  'retry_limit_reached',
  'Fourth manual retry for same file generation is rejected with retry_limit_reached'
);
select is(
  (select can_retry from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])),
  false,
  'Status reflects can_retry = false once retry cap is exhausted'
);

-- 11. Once passages are published, status becomes ready and retry returns already_ready
reset role;
select public.replace_document_pdf_passages(
  '18200000-0000-4000-8000-000000000001',
  '18300000-0000-4000-8000-000000000001',
  'rel-v2',
  '[{"page_number":1,"passage_number":1,"passage":"Théorème fondamental"}]'
);
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select results_eq($$
  select status, (failed_at is null)
  from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])
$$, $$values ('ready'::text, true)$$, 'Indexed document reports ready status with null failed_at');
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'error',
  'already_ready',
  'Retrying an already ready document returns already_ready'
);

-- 12. Worker heartbeat & job metrics + health summary (service_role)
set local role service_role;
select is(
  (public.record_pdf_worker_heartbeat('worker-test-1', 'idle', 2, 1, null, true, 4242) ->> 'processed_count')::bigint,
  2::bigint,
  'Worker heartbeat records initial counters'
);
select is(
  (public.record_pdf_worker_heartbeat('worker-test-1', 'busy', 3, 0, null, true, 4242) ->> 'processed_count')::bigint,
  5::bigint,
  'Worker heartbeat accumulates processed_count monotonically'
);
select ok(
  public.record_pdf_index_metric(
    999001, '18200000-0000-4000-8000-000000000001', 1, 'published', 250, 1400, 12, null, 'worker-test-1'
  ) > 0,
  'Worker metric RPC persists job timing and outcome'
);
select ok(
  (public.get_pdf_index_health() -> 'workers' ->> 'active_count')::integer >= 1
    and (public.get_pdf_index_health() -> 'recent_24h' ->> 'published_count')::integer >= 1
    and (public.get_pdf_index_health() -> 'recent_24h' ->> 'avg_process_ms')::numeric >= 0,
  'Health summary aggregates active workers, queue depth, and recent latency metrics'
);
select ok(
  public.purge_orphaned_pdf_index_jobs() >= 0,
  'Orphan sweep RPC executes cleanly under service_role'
);

-- 13. Hidden temporary course_ai.uploads document is invisible to status and retry RPCs
reset role;
insert into public.documents (id, owner_id, title, file_name, category) values
  ('18200000-0000-4000-8000-000000000004', '18100000-0000-4000-8000-000000000001',
   'Temporary Pilot PDF', 'temp-pilot.pdf', 'course_notes');
insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('18300000-0000-4000-8000-000000000004', 'study-documents',
   '18100000-0000-4000-8000-000000000001/18200000-0000-4000-8000-000000000004',
   'temp-v1', '{"mimetype":"application/pdf"}');
insert into course_ai.uploads (
  owner_id, request_id, document_id, mode, state, session_id, expires_at
) values (
  '18100000-0000-4000-8000-000000000001',
  '18400000-0000-4000-8000-000000000004',
  '18200000-0000-4000-8000-000000000004',
  'temporary',
  'ready',
  '18100000-00ab-4000-8000-000000000001',
  clock_timestamp() + interval '1 hour'
);
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is_empty($$
  select * from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000004'::uuid])
$$, 'Temporary pilot uploads are hidden from get_documents_index_status');
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000004') ->> 'error',
  'not_found',
  'Temporary pilot uploads cannot be retried via retry_document_index'
);

-- 14. NULL storage_version edge case works cleanly for retry and delete purge
reset role;
insert into public.documents (id, owner_id, title, file_name, category) values
  ('18200000-0000-4000-8000-000000000005', '18100000-0000-4000-8000-000000000001',
   'Null Version PDF', 'null-ver.pdf', 'course_notes');
insert into storage.objects (id, bucket_id, name, version, metadata) values
  ('18300000-0000-4000-8000-000000000005', 'study-documents',
   '18100000-0000-4000-8000-000000000001/18200000-0000-4000-8000-000000000005',
   null, '{"mimetype":"application/pdf"}');
select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index
where message ->> 'document_id' = '18200000-0000-4000-8000-000000000005';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000005') ->> 'status',
  'queued',
  'Document with NULL storage_version can be retried cleanly'
);
reset role;
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = '18300000-0000-4000-8000-000000000005';
set local storage.allow_delete_query = 'false';
select is(
  (select count(*) from pgmq.q_getstudy_pdf_index
   where message ->> 'document_id' = '18200000-0000-4000-8000-000000000005'),
  0::bigint,
  'Deleting a Storage object with NULL version purges its queued job'
);

-- 15. Signed-out session loses status and retry access immediately
reset role;
delete from auth.sessions where id = '18100000-00ab-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"18100000-00ab-4000-8000-000000000001","sub":"18100000-0000-4000-8000-000000000001"}';
select is_empty($$
  select * from public.get_documents_index_status(array['18200000-0000-4000-8000-000000000001'::uuid])
$$, 'Signed-out session cannot read document index statuses');
select is(
  public.retry_document_index('18200000-0000-4000-8000-000000000001') ->> 'error',
  'unauthorized',
  'Signed-out session cannot retry document indexing'
);

select * from finish();
rollback;
