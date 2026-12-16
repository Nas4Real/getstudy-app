-- Two transactions on *different* psql connections. Reconstruct the same
-- disposable generation in each. The caller always ends with ROLLBACK.
insert into auth.users(id,created_at,raw_app_meta_data)
  values(:'owner',now(),'{"getstudy_ai_fixture":true}');
insert into auth.sessions(id,user_id) values(:'session',:'owner');
insert into public.documents(id,owner_id,title,file_name,category)
  values(:'doc',:'owner','Recovery drill','fixture.pdf','course_notes');
set local role service_role;
insert into storage.objects(id,bucket_id,name,version,metadata)
  select id,'study-documents',storage_path,'before','{}'
  from public.documents where id=:'doc';
reset role;
insert into course_ai.sources(id,owner_id,document_id,object_id,object_version,pdf,parser)
  values(:'source',:'owner',:'doc',:'doc','before','fixture','drill');
insert into course_ai.pages values(:'source',1,null,'Exercice 12','native');

\if :capture
  -- Obtain the actual denial emitted by the Storage lifecycle trigger.
  update storage.objects set version='after' where id=:'doc';
  select encode(generation_key,'hex') from course_ai.retirements order by generation_key limit 10001;
\else
  -- Prove that the recreated old state would disclose the file under its
  -- original session. No uncommitted fixture is visible to the real API.
  select set_config('request.jwt.claims',
    json_build_object('session_id',:'session','sub',:'owner')::text,true) as claims \gset
  set local role authenticated;
  select public.course_ai_export(:'doc',:'source') is not null as exposed \gset
  select gen_random_uuid() as request \gset
  select public.course_ai_run(:'request',:'doc',:'source','Exercice 12')->>'runId' as run \gset
  select public.course_ai_enqueue(gen_random_uuid(),:'doc',:'source','Exercice 12')->>'runId' as job \gset
  select public.course_ai_snapshot(:'run')->>'state'='completed'
    and public.course_ai_snapshot(:'job')->>'state'='queued' as active \gset
  reset role;

  -- A valid external pin with a missing denial must fail before purging.
  set local course_ai.expected_journal_sha256 = :'pin';
  select not course_ai.reconcile_retirements() as rejected \gset
  select exists(select from course_ai.sources where id=:'source') as intact \gset
  insert into course_ai.retirements(generation_key)
    select decode(substr(:'journal',offset_key,64),'hex')
    from generate_series(1,length(:'journal'),64) offset_key
    on conflict do nothing;
  -- A complete journal with a different detached pin also fails closed.
  select set_config('course_ai.expected_journal_sha256',repeat('0',64),true) as wrong_pin \gset
  select not course_ai.reconcile_retirements() as stale \gset
  select exists(select from course_ai.sources where id=:'source') as kept \gset
  set local course_ai.expected_journal_sha256 = :'pin';
  select not course_ai.reconcile_retirements() as blocked \gset
  select not exists(select from course_ai.sources where id=:'source')
    and not exists(select from course_ai.runs where id=:'run')
    and not exists(select from course_ai.run_jobs where id=:'job')
    and not exists(select from course_ai.pages where source_id=:'source') as purged \gset
  set local role authenticated;
  select public.course_ai_export(:'doc',:'source') is null
    and public.course_ai_file(:'doc',:'source','bytes=0-1') is null
    and public.course_ai_snapshot(:'run') is null
    and public.course_ai_snapshot(:'job') is null
    and public.course_ai_run(:'request',:'doc',:'source','Exercice 12') is null
    and position(:'source' in public.course_ai_account_export(null)::text)=0 as denied \gset
  reset role;

  -- Only this synthetic, never-committed object is advanced. Real operators
  -- must reconcile bucket contents through Storage while access stays closed.
  update storage.objects set version='after' where id=:'doc';
  select course_ai.reconcile_retirements() as clean \gset
  select course_ai.reconcile_retirements() as repeated \gset

  -- Sprint 5 (T5.5): verify privacy-tombstone restore reconciliation leaves 0 resurrected deleted preferences.
  insert into course_ai.owner_privacy_state(owner_id, privacy_epoch, memory_enabled)
    values(:'owner', 1, false) on conflict (owner_id) do update set privacy_epoch = 1, memory_enabled = false;
  insert into course_ai.revoked_memory_events(owner_id, event_key_hash, revoked_at_epoch)
    values(:'owner', course_ai.privacy_key_hash('drill-deleted-ev'), 1) on conflict do nothing;
  insert into course_ai.scoped_preferences(
    owner_id, event_key_hash, payload_digest, pref_key, pref_value,
    source_key_hash, seq, privacy_epoch, explicit_consent
  ) values (
    :'owner', course_ai.privacy_key_hash('drill-deleted-ev'), course_ai.privacy_key_hash('p'),
    'name', 'resurrected_drill_value', course_ai.privacy_key_hash('drill-src'), 1, 0, true
  );
  select course_ai.reconcile_privacy_tombstones() as privacy_reconciled \gset
  select :'privacy_reconciled'::boolean
    and not exists (select 1 from course_ai.scoped_preferences where owner_id = :'owner') as privacy_clean \gset

  select :'exposed'::boolean and :'active'::boolean and :'rejected'::boolean
    and :'stale'::boolean and :'kept'::boolean
    and :'intact'::boolean and :'blocked'::boolean and :'purged'::boolean
    and :'denied'::boolean and :'clean'::boolean and :'repeated'::boolean
    and :'privacy_clean'::boolean;
\endif
