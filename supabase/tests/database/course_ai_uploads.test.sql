begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(31);
select ok(has_function_privilege('service_role','course_ai.lock_upload(uuid,uuid,text)','execute')
  and not has_function_privilege('authenticated','course_ai.lock_upload(uuid,uuid,text)','execute')
  and not has_function_privilege('anon','course_ai.lock_upload(uuid,uuid,text)','execute'),
  'only worker role may acquire the upload publication lock');
select ok(exists(select from storage.buckets where id='course-ai-staging' and not public
  and file_size_limit=2909 and allowed_mime_types=array['application/pdf']),'private fixture-only staging');
select ok((select count(*)=2 and bool_and(has_function_privilege('authenticated',oid,'execute')
  and not has_function_privilege('anon',oid,'execute') and not prosecdef)
  from pg_proc where pronamespace='public'::regnamespace and proname in ('course_ai_upload','course_ai_export')),
  'authenticated invoker entry points');
select ok((select count(*)=2 and bool_and(has_function_privilege('service_role',oid,'execute')
  and not has_function_privilege('authenticated',oid,'execute') and not has_function_privilege('anon',oid,'execute')
  and not prosecdef) from pg_proc where pronamespace='public'::regnamespace and proname in
  ('course_ai_upload_task','course_ai_upload_result')),'worker operations private');
insert into auth.users(id,created_at,raw_app_meta_data) values
  ('71000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}'),
  ('71000000-0000-4000-8000-000000000002',now(),'{}');
insert into auth.sessions(id,user_id) values
  ('71000000-0000-4000-8000-000000000003','71000000-0000-4000-8000-000000000001'),
  ('71000000-0000-4000-8000-000000000004','71000000-0000-4000-8000-000000000002');
set local request.jwt.claims = '{"session_id":"71000000-0000-4000-8000-000000000004","sub":"71000000-0000-4000-8000-000000000002"}';
set local role authenticated;
select is(public.course_ai_upload(gen_random_uuid(),'temporary'),null,'ordinary account cannot reserve');
set local request.jwt.claims = '{"session_id":"71000000-0000-4000-8000-000000000003","sub":"71000000-0000-4000-8000-000000000001"}';
select is(public.course_ai_upload(gen_random_uuid(),'implicit')->>'error','invalid_request','mode is explicit');
select public.course_ai_upload('72000000-0000-4000-8000-000000000001','temporary')->>'documentId' as doc \gset
select is(public.course_ai_upload('72000000-0000-4000-8000-000000000001','temporary')->>'documentId',
  :'doc','duplicate reservation returns same document');
select is(public.course_ai_upload('72000000-0000-4000-8000-000000000001','saved')->>'error',
  'conflict','mode cannot change on replay');
select is((select count(*) from public.documents where id=:'doc'),0::bigint,'private reservation hidden');
select is(public.course_ai_upload(:'doc','finalize')->>'error','conflict','cannot seal missing file');
do $$begin for i in 2..10 loop perform public.course_ai_upload(gen_random_uuid(),'saved'); end loop; end$$;
select is(public.course_ai_upload(gen_random_uuid(),'saved')->>'error','capacity','ten pending per account');
reset role;
update course_ai.uploads set expires_at=clock_timestamp()-interval '1 second' where document_id=:'doc';
set local role authenticated;
select is(public.course_ai_upload(:'doc','finalize'),null,'expired intent cannot finalize');
select is(course_ai.can_stage(auth.uid()::text||'/'||:'doc'),false,'expired intent loses write permission');
reset role;
set local role service_role;
select is(public.course_ai_upload_task(:'doc',false),null,'worker cannot process expired intent');
select public.course_ai_upload_task(:'doc',true) as cleanup \gset
select is(:'cleanup'::jsonb->>'documentId',:'doc','expired intent selected for cleanup');
select is(public.course_ai_upload_result(:'doc',gen_random_uuid(),'removed'),false,'wrong cleanup token denied');
select is(public.course_ai_upload_result(:'doc',(:'cleanup'::jsonb->>'token')::uuid,'removed'),true,
  'empty expired reservation can be removed');
reset role;
set local role authenticated;
select public.course_ai_upload(gen_random_uuid(),'temporary')->>'documentId' as temp \gset
reset role;
set local role service_role;
insert into storage.objects(bucket_id,name,version,metadata)
  values('course-ai-staging',auth.uid()::text||'/'||:'temp','stage-v1','{"size":2909,"mimetype":"application/pdf"}');
reset role;
set local role authenticated;
select is(public.course_ai_upload(:'temp','finalize')->>'state','queued','finalization pins a private object');
reset role;
select throws_ok(format('update storage.objects set version=''stage-v2'' where bucket_id=''course-ai-staging'' and name=%L',
  auth.uid()::text||'/'||:'temp'),'23514',null,'sealed staging identity immutable');
set local role service_role;
select public.course_ai_upload_task(:'temp',false) as lease \gset
select is(public.course_ai_upload_task(:'temp',false),null,'one copy lease per upload');
insert into storage.objects(bucket_id,name,version,metadata)
  values('study-documents',auth.uid()::text||'/'||:'temp','copy-v1','{"size":2909,"mimetype":"application/pdf"}');
reset role;
insert into course_ai.sources(owner_id,document_id,object_id,object_version,pdf,parser)
  select auth.uid(),:'temp',o.id,o.version,'fixture','test' from storage.objects o
  where o.bucket_id='study-documents' and o.name=auth.uid()::text||'/'||:'temp'
  returning id as source \gset
select throws_ok(format('update course_ai.sources set pdf=''changed'' where id=%L',:'source'),
  '23514',null,'immutable evidence snapshot');
select throws_ok(format('update storage.objects set version=''copy-v2'' where bucket_id=''study-documents'' and name=%L',
  auth.uid()::text||'/'||:'temp'),'23514',null,'published Storage identity immutable');
set local role authenticated;
select is(public.course_ai_export(:'temp',:'source')->>'format','getstudy-document-v1','current temporary export allowed');
select public.course_ai_enqueue(gen_random_uuid(),:'temp',:'source','Exercice 12')->>'runId' as job \gset
select is(public.course_ai_snapshot(:'job')->>'state','queued','session A owns queued temporary work');
reset role;
insert into auth.sessions(id,user_id) values ('71000000-0000-4000-8000-000000000005',auth.uid());
set local role authenticated;
set local request.jwt.claims = '{"session_id":"71000000-0000-4000-8000-000000000005","sub":"71000000-0000-4000-8000-000000000001"}';
select is(public.course_ai_cancel(:'job'),null,'session B of the same owner cannot stop temporary work');
select is(public.course_ai_export(:'temp',:'source'),null,'session B cannot export the temporary document');
set local request.jwt.claims = '{"session_id":"71000000-0000-4000-8000-000000000003","sub":"71000000-0000-4000-8000-000000000001"}';
select is(public.course_ai_snapshot(:'job')->>'state','queued','opaque denial does not mutate the job');
select is(public.course_ai_cancel(:'job')->>'state','cancelled','session A can still cancel');
reset role;
-- A saved publication remains in the upload workflow until the worker has
-- confirmed staging erasure. A library delete must not orphan staged bytes.
update course_ai.uploads set mode='saved' where document_id=:'temp';
set local role authenticated;
select is((select count(*) from public.documents where id=:'temp'),0::bigint,'saved copy is held until cleanup');
reset role;
update course_ai.uploads set mode='temporary' where document_id=:'temp';
update course_ai.uploads set expires_at=clock_timestamp()-interval '1 second' where document_id=:'temp';
set local role authenticated;
select is(public.course_ai_export(:'temp',:'source'),null,'expiry blocks export before cleanup');
select is(public.course_ai_file(:'temp',:'source',null,true),null,'expiry blocks metadata before cleanup');
select * from finish();
rollback;
