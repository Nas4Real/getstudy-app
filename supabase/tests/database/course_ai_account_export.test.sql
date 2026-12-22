begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(45);

select ok((select count(*)=2 and bool_and(
  has_function_privilege('authenticated',oid,'execute') and not has_function_privilege('anon',oid,'execute')
  and not has_function_privilege('service_role',oid,'execute')
  and prosecdef=(pronamespace='course_ai'::regnamespace) and provolatile='s')
  from pg_proc where (pronamespace='public'::regnamespace and proname='course_ai_account_export')
    or (pronamespace='course_ai'::regnamespace and proname='account_export')),
  'only authenticated invoker entry and private read-only projection');
insert into auth.users(id,created_at,raw_app_meta_data,raw_user_meta_data) values
('81000000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}','{"full_name":"Alice","private":"redacted"}'),
('81000000-0000-4000-8000-000000000002',now(),'{}','{"getstudy_ai_fixture":true}'),
('81000000-0000-4000-8000-000000000005',now(),'{"getstudy_ai_fixture":true}','{"full_name":"Bob","private":"bob_redacted"}');
insert into auth.sessions(id,user_id) values
('81000000-0000-4000-8000-000000000003','81000000-0000-4000-8000-000000000001'),
('81000000-0000-4000-8000-000000000004','81000000-0000-4000-8000-000000000002'),
('81000000-0000-4000-8000-000000000006','81000000-0000-4000-8000-000000000005');
set local role authenticated;
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000004","sub":"81000000-0000-4000-8000-000000000002"}';
insert into public.subjects(name,color) values('redacted','#112233');
select is(public.course_ai_account_export(null),null,'self-claimed enrollment rejected');
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000006","sub":"81000000-0000-4000-8000-000000000005"}';
select is(public.course_ai_account_export(null)->'records','{}'::jsonb,'fresh second enrolled account starts empty');
select is(public.course_ai_account_export(null)->'ai_tutor_preferences','null'::jsonb,'empty account has null tutor preferences');
select is(public.course_ai_account_export(null)->'privacy_consent','null'::jsonb,'empty account has null privacy consent');
insert into public.subjects(name,color) values('BobForeignSubject','#445566') returning id as bob_subject \gset
insert into public.flashcards(subject_id,front,back,note) values(:'bob_subject','BobSecretFront','BobSecretBack','BobSecretNote');
insert into public.ai_tutor_preferences(language,depth,course_first,study_goal,study_notes)
values('en','detailed',true,'BobSecretGoal','BobSecretNotes');
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000003","sub":"81000000-0000-4000-8000-000000000001"}';
select is(public.course_ai_account_export(null)->'records','{}'::jsonb,'no other owner records');
select ok(position('BobSecret' in public.course_ai_account_export(null)::text)=0,'second enrolled account records never leak to Alice');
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
insert into public.event_documents(owner_id,event_id,document_id) values(auth.uid(),:'exam',:'doc');
insert into public.event_documents(owner_id,event_id,document_id) values(auth.uid(),:'exam',:'hidden');
update public.calendar_events set notes = array['Bring formula sheet','Verify boundary'] where id = :'exam';
set local role authenticated;
insert into public.ai_tutor_preferences(language,depth,course_first,study_goal,study_notes)
  values('fr','concise',true,'Prepare finals','Prefer worked examples');
insert into public.flashcards(subject_id,front,back,formula,tags,chapter_number,note)
  values(:'subject','Eigenvalue definition','Av = lambda v','A v = \lambda v',array['Algebra'],1,'Key theorem')
  returning id as card_id \gset
update public.flashcards
  set mastery='review',streak=2,review_count=3,correct_count=2,next_review_date=current_date+2
  where id=:'card_id';
select public.write_scoped_ai_preference('exp-ev-keep','tone','concise',1,0,'exp-src-keep',true) as keep_res \gset
select public.write_scoped_ai_preference('exp-ev-implicit','verbosity','brief',1,0,'exp-src-implicit',false) as implicit_res \gset
select public.write_scoped_ai_preference('exp-ev-rev','secret_pref','revoked_secret_val',1,0,'exp-src-rev',true) as rev_res \gset
select public.revoke_ai_preference_key('secret_pref') as revoked_key \gset
-- Inject residual/resurrected rows matching revoked event, revoked source, and revoked key (older epoch)
-- to verify account_export's own defense-in-depth tombstones even before reconcile_privacy_tombstones() runs.
reset role;
insert into course_ai.scoped_preferences(
  owner_id,event_key_hash,payload_digest,pref_key,pref_value,source_key_hash,seq,privacy_epoch,explicit_consent
) values
  ('81000000-0000-4000-8000-000000000001',course_ai.privacy_key_hash('exp-ev-rev'),course_ai.privacy_key_hash('res-p1'),
    'resurrected_ev_key','leaked_ev_tombstone',course_ai.privacy_key_hash('fresh-src-1'),1,1,true),
  ('81000000-0000-4000-8000-000000000001',course_ai.privacy_key_hash('fresh-ev-2'),course_ai.privacy_key_hash('res-p2'),
    'resurrected_src_key','leaked_src_tombstone',course_ai.privacy_key_hash('exp-src-rev'),1,1,true),
  ('81000000-0000-4000-8000-000000000001',course_ai.privacy_key_hash('fresh-ev-3'),course_ai.privacy_key_hash('res-p3'),
    'secret_pref','leaked_old_epoch_key',course_ai.privacy_key_hash('fresh-src-3'),1,0,true);
set local role authenticated;
select public.course_ai_account_export('document_folders:ffffffff-ffff-ffff-ffff-ffffffffffff') as files \gset
select is(:'files'::jsonb#>>'{records,chapter_documents,0,document_id}',:'doc','visible chapter link exported');
select is(:'files'::jsonb#>>'{records,event_documents,0,document_id}',:'doc','visible event attachment exported');
select is(jsonb_array_length(:'files'::jsonb#>'{records,event_documents}'),1,'hidden event attachment excluded');
select ok(position(:'hidden' in :'files')=0 and position(:'path' in :'files')=0,
  'active library projections exclude staging and object paths');
select is(:'files'::jsonb#>>'{ai_tutor_preferences,study_goal}','Prepare finals','tutor preferences exported');
select is(:'files'::jsonb#>>'{privacy_consent,memory_enabled}','true','privacy consent state exported');
select is(:'files'::jsonb#>>'{records,flashcards,0,id}',:'card_id','flashcard exported');
select is((:'files'::jsonb#>>'{records,flashcards,0,review_count}')::int,3,'flashcard study history exported');
select is(jsonb_array_length(:'files'::jsonb#>'{records,scoped_preferences}'),2,'both explicit and implicit active scoped preferences exported');
select ok(position('"pref_key": "tone"' in :'files')>0 and position('"pref_key": "verbosity"' in :'files')>0
  and position('"explicit_consent": false' in :'files')>0,'active scoped preferences retain explicit_consent flag');
select ok(position('revoked_secret_val' in :'files')=0
  and position('leaked_ev_tombstone' in :'files')=0
  and position('leaked_src_tombstone' in :'files')=0
  and position('leaked_old_epoch_key' in :'files')=0
  and position('event_key_hash' in :'files')=0
  and position('privacy_epoch' in :'files')=0,'residual revoked preferences and internal hashes excluded by export filters');
select is(public.course_ai_account_export('tasks:ffffffff-ffff-ffff-ffff-ffffffffffff')#>>'{records,calendar_events,0,notes,0}',
  'Bring formula sheet','session notes exported');
select is(jsonb_array_length(public.course_ai_account_export('flashcards:'||:'card_id')#>'{records,scoped_preferences}'),
  2,'cursor resumes cleanly from flashcards into scoped_preferences');
select public.disable_ai_memory_privacy() as disabled_mem \gset
-- Inject residual tutor + scoped preference rows while memory_enabled=false to verify export-side suppression.
reset role;
insert into public.ai_tutor_preferences(owner_id,language,depth,course_first,study_goal,study_notes)
  values('81000000-0000-4000-8000-000000000001','fr','concise',true,'ResurrectedGoal','ResurrectedNotes');
insert into course_ai.scoped_preferences(
  owner_id,event_key_hash,payload_digest,pref_key,pref_value,source_key_hash,seq,privacy_epoch,explicit_consent
) values (
  '81000000-0000-4000-8000-000000000001',course_ai.privacy_key_hash('fresh-disabled-ev'),course_ai.privacy_key_hash('res-p4'),
  'after_disable_key','leaked_disabled_val',course_ai.privacy_key_hash('fresh-disabled-src'),1,99,true
);
set local role authenticated;
select public.course_ai_account_export('document_folders:ffffffff-ffff-ffff-ffff-ffffffffffff') as after_disable \gset
select is(:'after_disable'::jsonb#>>'{privacy_consent,memory_enabled}','false','disabled memory reflected in consent snapshot');
select ok(:'after_disable'::jsonb->'ai_tutor_preferences' = 'null'::jsonb
  and :'after_disable'::jsonb#>'{records,scoped_preferences}' is null
  and position('ResurrectedGoal' in :'after_disable')=0
  and position('leaked_disabled_val' in :'after_disable')=0,
  'disabling memory suppresses even residual tutor and scoped preferences from export');
select ok(position('BobSecret' in :'after_disable')=0,'Bob data never appears after disable');
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000006","sub":"81000000-0000-4000-8000-000000000005"}';
select ok(position('Bring formula sheet' in public.course_ai_account_export(null)::text)=0
  and position('Eigenvalue definition' in public.course_ai_account_export(null)::text)=0,
  'Alice records never leak into Bob export');
set local request.jwt.claims = '{"session_id":"81000000-0000-4000-8000-000000000003","sub":"81000000-0000-4000-8000-000000000001"}';
reset role;
delete from auth.sessions where user_id=auth.uid();
set local role authenticated;
select is(public.course_ai_account_export(:'links'::jsonb->>'next'),null,'revocation stops continuation');
select * from finish();
rollback;
