begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(26);

select ok((select count(*)=2 and bool_and(
  has_function_privilege('authenticated',oid,'execute') and not has_function_privilege('anon',oid,'execute')
  and not has_function_privilege('service_role',oid,'execute')
  and prosecdef=(pronamespace='course_ai'::regnamespace) and provolatile='s')
  from pg_proc where (pronamespace='public'::regnamespace and proname='course_ai_account_export')
    or (pronamespace='course_ai'::regnamespace and proname='account_export')),
  'only authenticated invoker entry and private read-only projection');
insert into auth.users(id,created_at,raw_app_meta_data,raw_user_meta_data) values
('81000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}','{"full_name":"Alice","private":"redacted"}'),
('81000000-0000-4000-8000-000000000002',now(),'{}','{"getstudy_ai_fixture":true}');
insert into auth.sessions(id,user_id) values
('81000000-0000-4000-8000-000000000003','81000000-0000-4000-8000-000000000001'),
('81000000-0000-4000-8000-000000000004','81000000-0000-4000-8000-000000000002');
set local role authenticated;
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000004","sub":"81000000-0000-4000-8000-000000000002"}';
insert into public.subjects(name,color) values('redacted','#112233');
select is(public.course_ai_account_export(null),null,'self-claimed enrollment rejected');
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000003","sub":"81000000-0000-4000-8000-000000000001"}';
select is(public.course_ai_account_export(null)->'records','{}'::jsonb,'no other owner records');
select is(public.course_ai_account_export('tasks:bad')->>'error','invalid_request','invalid key rejected');
select is(public.course_ai_account_export('secrets:'||gen_random_uuid())->>'error','invalid_request','unknown collection rejected');
select is(public.course_ai_account_export(repeat('x',10000))->>'error','invalid_request','oversized cursor rejected');
insert into public.subjects(name,color) values('Logique','#112233') returning id as subject \gset
insert into public.chapters(subject_id,title,number) values(:'subject','Circuits',1) returning id as chapter \gset
insert into public.tasks(title,due_date,priority) values('Revoir',current_date,'medium') returning id as task \gset
insert into public.subtasks(task_id,position,text) values(:'task',0,'Lire');
insert into public.document_folders(name) values('Cours');
insert into public.calendar_events(title,subject_id,kind,time_zone,starts_at,ends_at)
values('Test',:'subject','exam','UTC',now(),now()+interval '1 hour') returning id as exam \gset
insert into public.exam_chapters(exam_id,chapter_id,subject_id) values(:'exam',:'chapter',:'subject');
select public.course_ai_upload(gen_random_uuid(),'temporary')->>'documentId' as hidden \gset
reset role;
insert into public.notifications(owner_id,category,reminder_kind,source_id,title,message,target_at)
values(auth.uid(),'task','assignment_2h',:'task','Titre','Message',now());
insert into public.chapter_documents(owner_id,chapter_id,document_id) values(auth.uid(),:'chapter',:'hidden');
set local role authenticated;
select public.course_ai_account_export(null) as page \gset
select is(:'page'::jsonb#>>'{account,full_name}','Alice','display name only');
select ok(:'page' !~ 'redacted|owner_id|storage_path|session_id|app_meta|token','no metadata, internals or foreign subjects');
select is(:'page'::jsonb#>>'{records,subjects,0,id}',:'subject','subject retained');
select is(:'page'::jsonb#>>'{records,chapters,0,id}',:'chapter','chapter retained');
select is(:'page'::jsonb#>>'{records,subtasks,0,task_id}',:'task','task references retained');
select is(:'page'::jsonb#>>'{records,calendar_events,0,id}',:'exam','calendar retained');
select is(:'page'::jsonb#>>'{records,exam_chapters,0,chapter_id}',:'chapter','exam references retained');
select is(:'page'::jsonb#>>'{records,notifications,0,message}','Message','notification retained');
select is(:'page'::jsonb#>>'{records,document_folders,0,name}','Cours','folder retained');
select ok(position(:'hidden' in :'page')=0,'no hidden file ID even via a chapter link');
select is(:'page'::jsonb->>'next',null,'end of records explicit');
insert into public.chapters(subject_id,title,number)
  select :'subject','Suite',i from generate_series(2,103) i;
insert into public.exam_chapters(exam_id,chapter_id,subject_id)
  select :'exam',id,subject_id from public.chapters where number>1;
select public.course_ai_account_export('calendar_events:'||:'exam') as links \gset
select is(jsonb_array_length(:'links'::jsonb#>'{records,exam_chapters}'),100,'bounded page for composite IDs');
select is(jsonb_array_length(public.course_ai_account_export(:'links'::jsonb->>'next')#>'{records,exam_chapters}'),
  3,'resume within the same exam');
reset role;
insert into public.notifications(owner_id,category,reminder_kind,source_id,title,message,target_at)
  select auth.uid(),'task','assignment_2h',gen_random_uuid(),'Test','Test',now()
  from generate_series(1,98); -- plus the existing notification and folder
set local role authenticated;
select is(public.course_ai_account_export('exam_chapters:'||:'exam'||':ffffffff-ffff-ffff-ffff-ffffffffffff')->>'next',
  null,'exactly 100 remaining records end the export');
reset role;
update public.notifications set message=repeat('a',20000) where owner_id=auth.uid();
set local role authenticated;
select public.course_ai_account_export('exam_chapters:'||:'exam'||':ffffffff-ffff-ffff-ffff-ffffffffffff') as wide \gset
select ok(jsonb_array_length(:'wide'::jsonb#>'{records,notifications}') between 1 and 98
  and octet_length(:'wide')<1050000,'wide records stop at a bounded payload');
select is(jsonb_array_length(:'wide'::jsonb#>'{records,notifications}')+
  jsonb_array_length(public.course_ai_account_export(:'wide'::jsonb->>'next')#>'{records,notifications}'),
  99,'row at byte boundary resumes on next page');
reset role;
update public.notifications set message=repeat('b',1048576) where owner_id=auth.uid()
  and id=(select min(id::text)::uuid from public.notifications where owner_id=auth.uid());
set local role authenticated;
select is(public.course_ai_account_export('exam_chapters:'||:'exam'||':ffffffff-ffff-ffff-ffff-ffffffffffff')->>'error',
  'record_too_large','one oversized record fails explicitly');
insert into public.documents(title,file_name,category) values('Essai','essai.pdf','course_notes')
  returning id as doc,storage_path as path \gset
reset role;
insert into storage.objects(bucket_id,name,version,metadata)
  values('study-documents',:'path','v1','{"size":2909,"mimetype":"application/pdf"}');
insert into public.chapter_documents(owner_id,chapter_id,document_id) values(auth.uid(),:'chapter',:'doc');
set local role authenticated;
select public.course_ai_account_export('document_folders:ffffffff-ffff-ffff-ffff-ffffffffffff') as files \gset
select is(:'files'::jsonb#>>'{records,chapter_documents,0,document_id}',:'doc','visible chapter link exported');
select ok(position(:'hidden' in :'files')=0 and position(:'path' in :'files')=0,
  'active library projections exclude staging and object paths');
reset role;
delete from auth.sessions where user_id=auth.uid();
set local role authenticated;
select is(public.course_ai_account_export(:'links'::jsonb->>'next'),null,'revocation stops continuation');
select * from finish();
rollback;
