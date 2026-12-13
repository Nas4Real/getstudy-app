begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(17);

select ok((select count(*)=1 and bool_and(has_function_privilege('service_role',p.oid,'EXECUTE')
  and not has_function_privilege('authenticated',p.oid,'EXECUTE')
  and not has_function_privilege('anon',p.oid,'EXECUTE') and not p.prosecdef)
  from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='course_ai_claim'),
  'only the service worker may claim a pilot job');
select ok((select count(*)=1 and bool_and(has_function_privilege('authenticated',p.oid,'EXECUTE')
  and not has_function_privilege('anon',p.oid,'EXECUTE') and not p.prosecdef)
  from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='course_ai_file'),
  'file access has an authenticated invoker entry point');

-- Narrow the synthetic claims by storage identity. Do not consume the head
-- of the shared queue, even if another document arrived first.
insert into auth.users(id,created_at,raw_app_meta_data) values
  ('21000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}'),
  ('21000000-0000-4000-8000-000000000002',now(),'{}');
insert into auth.sessions(id,user_id) values
  ('21000000-0000-4000-8000-000000000003','21000000-0000-4000-8000-000000000001');
insert into public.documents(id,owner_id,title,file_name,category) values
  ('22000000-0000-4000-8000-000000000002','21000000-0000-4000-8000-000000000002','Other','other.pdf','course_notes'),
  ('22000000-0000-4000-8000-000000000001','21000000-0000-4000-8000-000000000001','Fixture','test.pdf','course_notes');
set local role service_role;
insert into storage.objects(id,bucket_id,name,version,metadata)
  select gen_random_uuid(),'study-documents',storage_path,'pilot-v1','{"mimetype":"application/pdf","size":2909}'
  from public.documents where id in ('22000000-0000-4000-8000-000000000001','22000000-0000-4000-8000-000000000002')
  order by id desc;
reset role;
set local request.jwt.claims = '{"session_id":"21000000-0000-4000-8000-000000000003","sub":"21000000-0000-4000-8000-000000000001"}';
set local role authenticated;
select is(public.course_ai_source('22000000-0000-4000-8000-000000000001')->>'status','indexing','pending source is indexing');
select is(public.course_ai_source('22000000-0000-4000-8000-000000000002'),null,'foreign status blocked');
reset role;
set local role service_role;
select is(public.course_ai_claim('21000000-0000-4000-8000-000000000002','22000000-0000-4000-8000-000000000002'),
  null,'no pilot processing of ordinary accounts');
select is(public.course_ai_claim('21000000-0000-4000-8000-000000000001','22000000-0000-4000-8000-000000000002'),
  null,'no mismatched owner claim');
select set_config('test.pilot',public.course_ai_claim('21000000-0000-4000-8000-000000000001',
  '22000000-0000-4000-8000-000000000001')::text,true);
select is(current_setting('test.pilot')::jsonb->>'attempt','1','claim has first attempt');
select is((select read_ct from pgmq.q_getstudy_pdf_index where message->>'document_id'='22000000-0000-4000-8000-000000000002'),
  0,'ordinary queue entry untouched');
select is(public.course_ai_claim('21000000-0000-4000-8000-000000000001','22000000-0000-4000-8000-000000000001'),
  null,'second worker cannot obtain a live lease');
update pgmq.q_getstudy_pdf_index set vt=clock_timestamp()-interval '1 second'
where msg_id=(current_setting('test.pilot')::jsonb->>'jobId')::bigint;
select set_config('test.pilot2',public.course_ai_claim('21000000-0000-4000-8000-000000000001',
  '22000000-0000-4000-8000-000000000001')::text,true);
select is(current_setting('test.pilot2')::jsonb->>'attempt','2','expired lease can be reclaimed');
select is(public.course_ai_publish('21000000-0000-4000-8000-000000000001','22000000-0000-4000-8000-000000000001',
  (current_setting('test.pilot')::jsonb->>'objectId')::uuid,'pilot-v1','',current_setting('test.pilot')::jsonb),
  null,'stale worker cannot publish or consume the new lease');
select is(public.finish_pdf_index_job((current_setting('test.pilot')::jsonb->>'jobId')::bigint,1,'done'),
  false,'old worker cannot acknowledge the new lease');
select throws_ok($$select public.course_ai_publish('21000000-0000-4000-8000-000000000001',
  '22000000-0000-4000-8000-000000000001',(current_setting('test.pilot2')::jsonb->>'objectId')::uuid,
  'pilot-v1','',current_setting('test.pilot2')::jsonb)$$,'22023',null,'invalid fixture rejected');
select is_empty($$select from course_ai.sources where document_id='22000000-0000-4000-8000-000000000001'$$,
  'no incomplete source');
select ok(public.finish_pdf_index_job((current_setting('test.pilot2')::jsonb->>'jobId')::bigint,2,'failed'),
  'permanent failure moves to archive');
reset role;
set local role authenticated;
select is(public.course_ai_source('22000000-0000-4000-8000-000000000001')->>'status',
  'index_failed','terminal indexing failure differs from empty search results');
select is(public.course_ai_file('22000000-0000-4000-8000-000000000001',gen_random_uuid(),'bytes=-1'),
  null,'no file bytes or size before publication');
select * from finish();
rollback;
