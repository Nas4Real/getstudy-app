begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(33);
insert into auth.users(id,created_at,raw_app_meta_data) values
  ('63000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}'),
  ('63000000-0000-4000-8000-000000000002',now(),'{}');
insert into auth.sessions(id,user_id) values
  ('63000000-0000-4000-8000-000000000003','63000000-0000-4000-8000-000000000001');
insert into public.documents(id,owner_id,title,file_name,category) values
  ('64000000-0000-4000-8000-000000000001','63000000-0000-4000-8000-000000000001','Fixture','test.pdf','course_notes'),
  ('64000000-0000-4000-8000-000000000002','63000000-0000-4000-8000-000000000002','Other','other.pdf','course_notes');
set local role service_role;
insert into storage.objects(id,bucket_id,name,version,metadata)
  select id,'study-documents',storage_path,'v1','{"mimetype":"application/pdf","size":2909}'
  from public.documents where id in ('64000000-0000-4000-8000-000000000001','64000000-0000-4000-8000-000000000002');
reset role;
set local request.jwt.claims = '{"session_id":"63000000-0000-4000-8000-000000000003","sub":"63000000-0000-4000-8000-000000000001"}';
set local test.doc = '64000000-0000-4000-8000-000000000001';
set local test.source = '65000000-0000-4000-8000-000000000001';
set local test.first = '66000000-0000-4000-8000-000000000001';
insert into course_ai.sources(id,owner_id,document_id,object_id,object_version,pdf,parser)
  select current_setting('test.source')::uuid,owner_id,id,id,'v1','fixture','test'
  from public.documents where id=current_setting('test.doc')::uuid;
insert into course_ai.pages values(current_setting('test.source')::uuid,1,null,'Exercice 12','native');

insert into course_ai.passages(source_id,page,lo,hi,label,terms)
values(current_setting('test.source')::uuid,1,0,11,'exercice 12',to_tsvector('french','Exercice 12'));
select ok((select count(*)=2 and bool_and(not p.prosecdef
  and has_function_privilege('service_role',p.oid,'EXECUTE')
  and not has_function_privilege('anon',p.oid,'EXECUTE')
  and not has_function_privilege('authenticated',p.oid,'EXECUTE'))
  from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in
  ('course_ai_claim_run','course_ai_finish_run')),'only worker can claim or finish');

set local role authenticated;
select public.course_ai_enqueue(current_setting('test.first')::uuid,current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId' as job \gset
select is(public.course_ai_snapshot(:'job')->>'state','queued','durable queued snapshot');
select is(public.course_ai_run(current_setting('test.first')::uuid,current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId',:'job','same request across sync and async modes');
select is(public.course_ai_enqueue(current_setting('test.first')::uuid,current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'changed')->>'error','conflict','mutated replay conflicts');
reset role;
set local role service_role;
select is(public.course_ai_claim_run(:'job')->>'attempt','1','claim starts a fenced attempt');
select is(public.course_ai_claim_run(:'job'),null,'live lease cannot be stolen');
reset role;
update course_ai.run_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'job';
set local role service_role;
select is(public.course_ai_claim_run(:'job')->>'attempt','2','reclaim a crashed worker');
select is(public.course_ai_finish_run(:'job',1),false,'old attempt cannot publish');
select is(public.course_ai_finish_run(:'job',2),true,'current attempt publishes');
select is(public.course_ai_finish_run(:'job',2),false,'duplicate completion has no effect');
reset role;
set local role authenticated;
select is(public.course_ai_snapshot(:'job')#>>'{citations,0,quote}','Exercice 12','same canonical quotation');
select is(public.course_ai_cancel(:'job'),public.course_ai_snapshot(:'job'),'late stop preserves the answer');
reset role;
select is((select jsonb_array_length(events) from course_ai.runs where id=:'job'),4,'one event per committed transition');
select ok((select bool_and((e->>'seq')::int=n and e->>'eventId' is not null
  and e->>'payloadSha256'=encode(sha256(convert_to((e-'payloadSha256')::text,'UTF8')),'hex'))
  from course_ai.runs r cross join lateral jsonb_array_elements(r.events) with ordinality as t(e,n)
  where r.id=:'job'),'ordered event identities and hashes');
select is((select count(*) from course_ai.admissions where owner_id=auth.uid()),1::bigint,'replay billed once against local quota');

set local role authenticated;
select public.course_ai_enqueue(gen_random_uuid(),current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId' as stop \gset
select is(public.course_ai_cancel(:'stop')->>'state','cancelled','stop before claim');
reset role;
set local role service_role;
select is(public.course_ai_claim_run(:'stop'),null,'no worker after cancellation');
reset role;
set local role authenticated;
select public.course_ai_enqueue(gen_random_uuid(),current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId' as late \gset
reset role;
update course_ai.run_jobs set deadline=clock_timestamp()-interval '1 second' where id=:'late';
set local role authenticated;
select is(public.course_ai_snapshot(:'late')->>'outcome','timeout','queue time counts against deadline');
select is(public.course_ai_cancel(:'late')->>'state','failed','expired generation cannot be cancelled again');
select public.course_ai_enqueue(gen_random_uuid(),current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId' as exhausted \gset
reset role;
set local role service_role;
select is(public.course_ai_claim_run(:'exhausted')->>'attempt','1','bounded recovery starts at one');
reset role;
update course_ai.run_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'exhausted';
set local role service_role;
select is(public.course_ai_finish_run(:'exhausted',1),false,'expired lease cannot finish before reclamation');
select is(public.course_ai_claim_run(:'exhausted')->>'attempt','2','one recovery attempt permitted');
reset role;
update course_ai.run_jobs set lease_until=clock_timestamp()-interval '1 second' where id=:'exhausted';
set local role service_role;
select is(public.course_ai_claim_run(:'exhausted')->>'state','failed','a second crash closes the run');
select is(public.course_ai_claim_run(:'exhausted'),null,'no third attempt');
reset role;
set local role authenticated;
select is(public.course_ai_snapshot(:'exhausted')->>'outcome','unavailable','terminal failure is explicit');
select public.course_ai_enqueue(gen_random_uuid(),current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'Exercice 12')->>'runId' as stale \gset
reset role;
set local role service_role;
select is(public.course_ai_claim_run(:'stale')->>'attempt','1','claim before session loss');
reset role;
delete from auth.sessions where id='63000000-0000-4000-8000-000000000003';
set local role service_role;
select is(public.course_ai_finish_run(:'stale',1),false,'revoked original session blocks publication');
reset role;
select is((select state from course_ai.run_jobs where id=:'stale'),'failed','worker terminalizes revoked work');
select ok(not exists(select from course_ai.run_jobs where owner_id=auth.uid()
  and (query_label is not null or query_terms is not null)),'terminal jobs retain no search input');
-- Sprint 5 (T5.1 / T5.6): cross-tenant run isolation & direct run_jobs denial
insert into auth.sessions(id,user_id) values
  ('63000000-0000-4000-8000-000000000004','63000000-0000-4000-8000-000000000002');
set local role authenticated;
set local request.jwt.claims = '{"session_id":"63000000-0000-4000-8000-000000000004","sub":"63000000-0000-4000-8000-000000000002"}';
select is(public.course_ai_snapshot(:'job'), null, 'T5.6: Student B cannot inspect Student A run snapshot');
select is(public.course_ai_cancel(:'job'), null, 'T5.6: Student B cannot cancel Student A run');
select throws_ok($$select * from course_ai.run_jobs$$, '42501', null, 'T5.6: authenticated role cannot directly query course_ai.run_jobs');
reset role;

update storage.objects set version='changed' where id=current_setting('test.doc')::uuid;
select is_empty($$select from course_ai.run_jobs where source_id=current_setting('test.source')::uuid$$,
  'retirement erases all dependent jobs');
select * from finish();
rollback;
