begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(15);

select ok(has_function_privilege('authenticated','public.course_ai_control(uuid,text,text)','EXECUTE')
  and not has_function_privilege('anon','public.course_ai_control(uuid,text,text)','EXECUTE')
  and not has_function_privilege('service_role','public.course_ai_control(uuid,text,text)','EXECUTE'),
  'controls are for authenticated callers only');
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

select set_config('test.doc','22000000-0000-4000-8000-000000000001',true);
select set_config('test.first',public.course_ai_source(current_setting('test.doc')::uuid)#>>'{indexing,key}',true);
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.first'),'other')->>'error',
  'invalid_request','only cancel and retry are valid');
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.first'),'cancel')->>'state',
  'cancelled','queued cancellation');
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.first'),'retry')->>'state',
  'queued','retry after cancellation');
select set_config('test.second',public.course_ai_source(current_setting('test.doc')::uuid)#>>'{indexing,key}',true);
reset role;
set local role service_role;
select set_config('test.lease',public.course_ai_claim('21000000-0000-4000-8000-000000000001',current_setting('test.doc')::uuid)::text,true);
reset role;
set local role authenticated;
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.second'),'cancel')->>'state',
  'cancelled','cancel after claim');
reset role;
set local role service_role;
select is(public.course_ai_publish('21000000-0000-4000-8000-000000000001',current_setting('test.doc')::uuid,
  (current_setting('test.lease')::jsonb->>'objectId')::uuid,'pilot-v1','',current_setting('test.lease')::jsonb),
  null,'cancelled lease loses publication authority');
reset role;
set local role authenticated;
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.second'),'retry')->>'state',
  'queued','second and final retry');
select set_config('test.third',public.course_ai_source(current_setting('test.doc')::uuid)#>>'{indexing,key}',true);
reset role;
set local role service_role;
select set_config('test.failed',public.course_ai_claim('21000000-0000-4000-8000-000000000001',current_setting('test.doc')::uuid)::text,true);
select ok(public.finish_pdf_index_job((current_setting('test.failed')::jsonb->>'jobId')::bigint,1,'failed'),
  'worker reports failure');
reset role;
set local role authenticated;
select is(public.course_ai_source(current_setting('test.doc')::uuid)#>>'{indexing,state}','failed','failure distinct from cancellation');
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.third'),'retry')->>'error',
  'conflict','no unbounded retries');
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.first'),'retry')->>'key',
  current_setting('test.second'),'duplicate still returns original successor');
reset role;
update auth.sessions set not_after = now()-interval '1 second' where id='21000000-0000-4000-8000-000000000003';
set local role authenticated;
select is(public.course_ai_control(current_setting('test.doc')::uuid,current_setting('test.first'),'retry'),null,'expired session cannot replay');
select is(public.get_assistant_index_status(current_setting('test.doc')::uuid),'not_found','expired session cannot see queue');
select throws_ok($$select assistant_internal.consume_query()$$,'42501',null,'expired session cannot consume quota');
reset role;
select is((select count(*) from pgmq.q_getstudy_pdf_index where message->>'document_id'=current_setting('test.doc')),
  0::bigint,'no duplicate work');
select * from finish();
rollback;
