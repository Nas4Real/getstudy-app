begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(25);

-- All Storage rows are synthetic, scoped and rolled back. The HTTP test
-- separately exercises actual file deletion through the Storage API.
insert into auth.users(id,created_at,raw_app_meta_data) values
  ('23000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}'),
  ('23000000-0000-4000-8000-000000000002',now(),'{}');
insert into auth.sessions(id,user_id) values
  ('23000000-0000-4000-8000-000000000003','23000000-0000-4000-8000-000000000001');
insert into public.documents(id,owner_id,title,file_name,category) values
  ('24000000-0000-4000-8000-000000000001','23000000-0000-4000-8000-000000000001','Fixture','test.pdf','course_notes'),
  ('24000000-0000-4000-8000-000000000002','23000000-0000-4000-8000-000000000002','Other','other.pdf','course_notes');
set local role service_role;
insert into storage.objects(id,bucket_id,name,version,metadata)
  select id,'study-documents',storage_path,'v1','{"mimetype":"application/pdf","size":2909}'
  from public.documents where id in ('24000000-0000-4000-8000-000000000001','24000000-0000-4000-8000-000000000002');
reset role;
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-000000000003","sub":"23000000-0000-4000-8000-000000000001"}';
set local test.doc = '24000000-0000-4000-8000-000000000001';
set local test.source = '25000000-0000-4000-8000-000000000001';
set local test.first = '26000000-0000-4000-8000-000000000001';
insert into course_ai.sources(id,owner_id,document_id,object_id,object_version,pdf,parser)
  select current_setting('test.source')::uuid,owner_id,id,id,'v1','fixture','test'
  from public.documents where id=current_setting('test.doc')::uuid;
insert into course_ai.pages values(current_setting('test.source')::uuid,1,null,'Exercice 12','native');
set local role authenticated;
select is(public.course_ai_source(current_setting('test.doc')::uuid)->>'status','ready','published positive control');
select is(public.course_ai_run(current_setting('test.first')::uuid,current_setting('test.doc')::uuid,
  current_setting('test.source')::uuid,'test')->>'state','completed','request admitted');
do $$begin
  for i in 2..30 loop
    perform public.course_ai_run(gen_random_uuid(),current_setting('test.doc')::uuid,
      current_setting('test.source')::uuid,'test');
  end loop;
end$$;
reset role;
select is((select count(*) from course_ai.runs where source_id=current_setting('test.source')::uuid),30::bigint,
  'full quota before replacement');
update storage.objects set metadata=metadata||'{"size":2909}'::jsonb where id=current_setting('test.doc')::uuid;
select ok(exists(select from course_ai.sources where id=current_setting('test.source')::uuid),
  'metadata-only refresh preserves current generation');

-- Simulate restoring the database to the moment before a version change.
-- The psql client keeps the denial outside the savepoint.
savepoint backup;
update storage.objects set version='v2' where id=current_setting('test.doc')::uuid;
select is_empty($$select from course_ai.sources where id=current_setting('test.source')::uuid$$,
  'in-place replacement removes the database PDF');
select is_empty($$select from course_ai.runs where source_id=current_setting('test.source')::uuid$$,
  'no revoked run history');
select is_empty($$select from course_ai.pages where source_id=current_setting('test.source')::uuid$$,
  'no revoked page bodies');
select is((select count(*) from course_ai.admissions where owner_id=auth.uid()),30::bigint,
  'content-free request receipts survive erasure');
select encode(generation_key,'hex') as denied from course_ai.retirements
  where generation_key=course_ai.generation_key(current_setting('test.doc')::uuid,'v1') \gset
select encode(sha256(convert_to(string_agg(encode(generation_key,'hex'),'' order by generation_key),'UTF8')),'hex')
  as checkpoint from course_ai.retirements \gset
select throws_ok($$update storage.objects set version='v1' where id=current_setting('test.doc')::uuid$$,
  '23514',null,'a retired Storage generation cannot be reintroduced');
rollback to backup;
select ok(exists(select from course_ai.sources where id=current_setting('test.source')::uuid),
  'restoring old state brings back the evidence before reconciliation');
select is(course_ai.reconcile_retirements(),false,'missing independent checkpoint cannot pass');
set local course_ai.expected_journal_sha256 = :'checkpoint';
select is(course_ai.reconcile_retirements(),false,'incomplete journal cannot pass');
select ok(exists(select from course_ai.sources where id=current_setting('test.source')::uuid),
  'no cleanup before verification of the restored journal');
insert into course_ai.retirements(generation_key) values(decode(:'denied','hex'));
select is(course_ai.reconcile_retirements(),false,'restored file blocks reopening even after evidence cleanup');
select is_empty($$select from course_ai.sources where id=current_setting('test.source')::uuid$$,
  'reconciliation removes restored private evidence');
update storage.objects set version='v2' where id=current_setting('test.doc')::uuid;
select is(course_ai.reconcile_retirements(),true,'clean generation passes repeat reconciliation');
set local course_ai.expected_journal_sha256 = 'untrusted';
select is(course_ai.reconcile_retirements(),false,'invalid checkpoint fails even with no matching files');
update storage.objects set version='v2' where id='24000000-0000-4000-8000-000000000002';
select is_empty($$select from course_ai.retirements where generation_key=
  course_ai.generation_key('24000000-0000-4000-8000-000000000002','v1')$$,
  'ordinary uploads do not create pilot retention records');

insert into course_ai.sources(id,owner_id,document_id,object_id,object_version,pdf,parser)
  select '25000000-0000-4000-8000-000000000002',owner_id,id,id,'v2','replacement','test'
  from public.documents where id=current_setting('test.doc')::uuid;
set local role authenticated;
select is(public.course_ai_run(current_setting('test.first')::uuid,current_setting('test.doc')::uuid,
  '25000000-0000-4000-8000-000000000002','test')->>'error','conflict','erasure does not reopen request IDs');
select is(public.course_ai_run(gen_random_uuid(),current_setting('test.doc')::uuid,
  '25000000-0000-4000-8000-000000000002','test')->>'error','rate_limited','replacement cannot reset quota');
select throws_ok($$select course_ai.reconcile_retirements()$$,'42501',null,'offline operator only');
reset role;
select ok(not exists (
  select from pg_proc p cross join (values('anon'),('authenticated'),('service_role')) a(role_name)
  where p.pronamespace='course_ai'::regnamespace
    and p.proname in ('generation_key','purge_generation','on_storage_change','reconcile_retirements')
    and has_function_privilege(a.role_name,p.oid,'EXECUTE')
), 'no API role can call retention helpers');
insert into course_ai.index_controls(owner_id,document_id,object_id,object_version,job_key,action,receipt)
  values(auth.uid(),current_setting('test.doc')::uuid,current_setting('test.doc')::uuid,
    'v2',repeat('b',64),'cancel','{"state":"cancelled"}');
update auth.users set raw_app_meta_data='{}' where id=auth.uid();
update storage.objects set version='v3' where id=current_setting('test.doc')::uuid;
select is_empty($$select from course_ai.index_controls where document_id=current_setting('test.doc')::uuid$$,
  'obsolete control receipts removed even after fixture grant is revoked');
select is_empty($$select from course_ai.sources where document_id=current_setting('test.doc')::uuid$$,
  'cleanup remains effective after access is revoked');
select ok(exists(select from course_ai.retirements where generation_key=
  course_ai.generation_key(current_setting('test.doc')::uuid,'v2')), 'new generation receives a distinct denial');
select * from finish();
rollback;
