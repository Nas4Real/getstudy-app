begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(48);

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

-- ============================================================================
-- Sprint 5 (T5.5 / F42, F62, F63): Privacy Revocation Epochs, 5/5 Adversarial
-- Deletion Cases, Opaque Tombstones & DB Restore Non-Resurrection Replay
-- ============================================================================

-- 1. All 6 privacy tables enforce FORCE ROW LEVEL SECURITY and revoke all direct API grants
select ok(
  (select count(*) = 6 and bool_and(c.relrowsecurity and c.relforcerowsecurity)
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'course_ai'
      and c.relname in (
        'owner_privacy_state',
        'revoked_preference_keys',
        'revoked_memory_sources',
        'revoked_memory_events',
        'scoped_preferences',
        'preference_key_watermarks'
      )),
  'T5.5: all 6 privacy epoch/tombstone tables enforce FORCE ROW LEVEL SECURITY'
);

select ok(
  not exists (
    select 1
      from pg_proc p
      cross join (values ('anon'), ('authenticated'), ('service_role')) a(role_name)
     where p.pronamespace = 'course_ai'::regnamespace
       and p.proname in ('reconcile_privacy_tombstones', 'can_publish_for_privacy_epoch', 'get_owner_privacy_epoch')
       and has_function_privilege(a.role_name, p.oid, 'EXECUTE')
  ),
  'T5.5: internal privacy epoch & restore helpers are uncallable by API roles'
);

-- Seed a live session for Student B (user 2) to test cross-owner non-oracle isolation
insert into auth.sessions(id, user_id, not_after) values
  ('23000000-0000-4000-8000-000000000004', '23000000-0000-4000-8000-000000000002', now() + interval '1 hour');

set local role authenticated;
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-000000000003","sub":"23000000-0000-4000-8000-000000000001"}';

-- Write e1 and e2 for key='name'
select is(
  public.write_scoped_ai_preference('e1', 'name', 'synthetic_private_name', 1, 0, 'm1', true)->>'status',
  'committed',
  'T5.5: initial scoped preference write e1 commits at epoch 0'
);
select is(
  public.write_scoped_ai_preference('e2', 'name', 'synthetic_replacement', 2, 0, 'm2', true)->>'status',
  'committed',
  'T5.5: replacement scoped preference write e2 commits at epoch 0'
);
select is(
  public.write_scoped_ai_preference('e1', 'name', 'synthetic_private_name', 1, 0, 'm1', true)->>'status',
  'duplicate',
  'T5.5: same owner identical retry returns duplicate while active'
);
select is(
  public.write_scoped_ai_preference('e1', 'name', 'mutated_value', 1, 0, 'm1', true)->>'status',
  'collision',
  'T5.5: same owner mutated idempotency replay returns collision'
);

-- Adversarial Case 1 (other_owner_no_event_oracle): Student B probing Student A's event key e1 gets ZERO oracle!
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-000000000004","sub":"23000000-0000-4000-8000-000000000002"}';
select is(
  public.write_scoped_ai_preference('e1', 'name', 'other_val', 1, 99, 'm1', true)->>'status',
  'denied',
  'T5.5 Case 1: wrong epoch/owner fails before idempotency lookup (zero event oracle)'
);

-- Switch back to Student A and revoke key='name' (synchronous epoch 0 -> 1 + physical deletion + opaque tombstones)
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-000000000003","sub":"23000000-0000-4000-8000-000000000001"}';
select is(
  public.revoke_ai_preference_key('name', 'm2')->>'privacyEpoch',
  '1',
  'T5.5: revoke_ai_preference_key bumps owner_privacy_epoch synchronously from 0 to 1'
);

-- Adversarial Case 2 (raw_idempotency_payload_removed): 0 raw rows remain in scoped_preferences for key='name'
reset role;
select is_empty(
  $$select 1 from course_ai.scoped_preferences where owner_id = '23000000-0000-4000-8000-000000000001' and pref_key = 'name'$$,
  'T5.5 Case 2: raw preference and idempotency payload rows physically purged on revoke'
);
select is(
  course_ai.can_publish_for_privacy_epoch('23000000-0000-4000-8000-000000000001', 0),
  false,
  'T5.5: pending async job captured at epoch 0 is fenced from publishing after revoke'
);

-- Adversarial Case 3 (old_identical_retry_denied): retrying e1 at epoch 0 OR epoch 1 is denied
set local role authenticated;
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-000000000003","sub":"23000000-0000-4000-8000-000000000001"}';
select is(
  public.write_scoped_ai_preference('e1', 'name', 'synthetic_private_name', 1, 0, 'm1', true)->>'status',
  'denied',
  'T5.5 Case 3: old identical retry e1 at epoch 0 is denied after revocation'
);

-- S5-R1-F1 regression: a stale explicit-fresh write (seq <= watermark) MUST NOT strip revoked_preference_keys!
select is(
  public.write_scoped_ai_preference('e-stale-fresh', 'name', 'stale_val', 2, 1, 'm-stale', true)->>'status',
  'stale',
  'S5-R1-F1: stale explicit-fresh write (seq=2 <= watermark=2) returns stale'
);
select is(
  public.write_scoped_ai_preference('e-non-explicit', 'name', 'sneaky_val', 3, 1, 'm-sneaky', false)->>'error',
  'key_revoked_reconsent_required',
  'S5-R1-F1: revoked_preference_keys stays intact after stale write so non-explicit write is still denied'
);

-- Fresh explicit re-consent commits at epoch 1, while old source lineage m1 stays permanently blocked!
select is(
  public.write_scoped_ai_preference('e3', 'name', 'new_name', 3, 1, 'm3', true)->>'status',
  'committed',
  'T5.5: fresh explicit re-consent e3 from new source m3 commits at epoch 1'
);
-- Adversarial Case 4 (old_source_lineage_blocked_after_reconsent): re-extracting from old source m1 is STILL denied!
select is(
  public.write_scoped_ai_preference('e4', 'name', 'resurrected_from_m1', 4, 1, 'm1', true)->>'status',
  'denied',
  'T5.5 Case 4: re-extraction from previously revoked source lineage m1 stays denied after re-consent'
);

-- Adversarial Case 5 (disabled_retry_denied): disabling memory blocks even fresh explicit retries
select is(
  public.disable_ai_memory_privacy()->>'memoryEnabled',
  'false',
  'T5.5: disable_ai_memory_privacy atomically disables memory and bumps epoch'
);
select is(
  public.write_scoped_ai_preference('e3', 'name', 'new_name', 3, 1, 'm3', true)->>'status',
  'denied',
  'T5.5 Case 5: retry after disable_ai_memory_privacy is denied before idempotency lookup'
);

-- Simulate DB restore resurrection of deleted scoped preference + reconcile_privacy_tombstones() cleanup
reset role;
insert into course_ai.scoped_preferences (
  owner_id, event_key_hash, payload_digest, pref_key, pref_value,
  source_key_hash, seq, privacy_epoch, explicit_consent
) values (
  '23000000-0000-4000-8000-000000000001',
  course_ai.privacy_key_hash('e1'),
  course_ai.privacy_key_hash('resurrected'),
  'name',
  'synthetic_private_name',
  course_ai.privacy_key_hash('m1'),
  1,
  0,
  true
);
select course_ai.reconcile_privacy_tombstones() as reconciled \gset
select is(
  :'reconciled'::boolean
  and not exists (
    select 1 from course_ai.scoped_preferences where owner_id = '23000000-0000-4000-8000-000000000001'
  ),
  true,
  'T5.5: restore tombstone replay purges resurrected deleted preferences to 0 rows before serving'
);

-- J2: Verify restored notes, attachments, and eligible active preferences survive tombstone replay,
-- while full account deletion leaves zero readable records and stale PDF leases cannot publish.
insert into auth.users(id, created_at, raw_app_meta_data)
values ('23000000-0000-4000-8000-000000000009', now(), '{"getstudy_ai_fixture":true}');
insert into auth.sessions(id, user_id)
values ('23000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000009');
insert into public.subjects(id, owner_id, name, color)
values ('23000000-0000-4000-8000-00000000000b', '23000000-0000-4000-8000-000000000009', 'Mechanics', '#335577');
insert into public.calendar_events(id, owner_id, subject_id, title, kind, time_zone, starts_at, ends_at, notes)
values ('23000000-0000-4000-8000-00000000000c', '23000000-0000-4000-8000-000000000009',
  '23000000-0000-4000-8000-00000000000b', 'TD Mechanics', 'university', 'UTC', now(), now() + interval '1 hour',
  array['Restored note A']);
insert into public.documents(id, owner_id, title, file_name, category)
values ('23000000-0000-4000-8000-00000000000d', '23000000-0000-4000-8000-000000000009',
  'Mechanics PDF', 'mech.pdf', 'course_notes');
delete from pgmq.q_getstudy_pdf_index;
select set_config('request.jwt.claims', '', true) as j2_cleared \gset
set local role service_role;
insert into storage.objects(id, bucket_id, name, version, metadata)
select id, 'study-documents', storage_path, 'v1', '{"size":512,"mimetype":"application/pdf"}'
from public.documents where id = '23000000-0000-4000-8000-00000000000d';
select job_id as j2_job_id, attempt as j2_attempt_1 from public.claim_pdf_index_job() limit 1 \gset
reset role;
insert into public.event_documents(owner_id, event_id, document_id)
values ('23000000-0000-4000-8000-000000000009', '23000000-0000-4000-8000-00000000000c', '23000000-0000-4000-8000-00000000000d');
insert into course_ai.owner_privacy_state(owner_id, privacy_epoch, memory_enabled)
values ('23000000-0000-4000-8000-000000000009', 1, true);
insert into course_ai.revoked_preference_keys(owner_id, pref_key, revoked_at_epoch)
values ('23000000-0000-4000-8000-000000000009', 'revoked_pref', 1);
insert into course_ai.scoped_preferences(
  owner_id, event_key_hash, payload_digest, pref_key, pref_value,
  source_key_hash, seq, privacy_epoch, explicit_consent
) values
  ('23000000-0000-4000-8000-000000000009', course_ai.privacy_key_hash('j2-keep'), course_ai.privacy_key_hash('j2-p1'),
    'depth_style', 'worked_steps', course_ai.privacy_key_hash('j2-s1'), 1, 1, true),
  ('23000000-0000-4000-8000-000000000009', course_ai.privacy_key_hash('j2-drop'), course_ai.privacy_key_hash('j2-p2'),
    'revoked_pref', 'dropped_value', course_ai.privacy_key_hash('j2-s2'), 1, 0, true);
select course_ai.reconcile_privacy_tombstones() as j2_reconciled \gset
select is(
  :'j2_reconciled'::boolean
  and exists (
    select 1 from course_ai.scoped_preferences
    where owner_id = '23000000-0000-4000-8000-000000000009' and pref_key = 'depth_style'
  )
  and not exists (
    select 1 from course_ai.scoped_preferences
    where owner_id = '23000000-0000-4000-8000-000000000009' and pref_key = 'revoked_pref'
  ),
  true,
  'J2: tombstone reconciliation preserves eligible active preferences while purging revoked ones'
);
select is(
  exists (
    select 1 from public.calendar_events
    where id = '23000000-0000-4000-8000-00000000000c' and notes = array['Restored note A']
  )
  and exists (
    select 1 from public.event_documents
    where event_id = '23000000-0000-4000-8000-00000000000c'
      and document_id = '23000000-0000-4000-8000-00000000000d'
  ),
  true,
  'J2: restored session notes and direct event attachments remain intact after tombstone reconciliation'
);

-- Simulate worker lease expiry and duplicate reclaim
update pgmq.q_getstudy_pdf_index set vt = now() - interval '10 seconds' where msg_id = :'j2_job_id'::bigint;
set local role service_role;
select job_id as j2_reclaimed_id, attempt as j2_attempt_2 from public.claim_pdf_index_job() limit 1 \gset
select is(
  (:'j2_job_id'::bigint = :'j2_reclaimed_id'::bigint)
  and (:'j2_attempt_1'::int = 1)
  and (:'j2_attempt_2'::int = 2)
  and not public.renew_pdf_index_job(:'j2_job_id'::bigint, 1)
  and not public.finish_pdf_index_job(:'j2_job_id'::bigint, 1, 'done'),
  true,
  'J2: expired worker attempt 1 cannot renew or finish after attempt 2 reclaims lease'
);
select is(
  public.finish_pdf_index_job(:'j2_job_id'::bigint, 2, 'done'),
  true,
  'J2: active worker attempt 2 finishes reclaimed PDF index lease cleanly'
);
reset role;

-- Account deletion removes Storage object first (via Storage API in production), then documents (ON DELETE RESTRICT), then auth.users cascades notes, attachments, preferences, and denies export
set local storage.allow_delete_query = 'true';
delete from storage.objects where id = '23000000-0000-4000-8000-00000000000d';
set local storage.allow_delete_query = 'false';
delete from public.documents where owner_id = '23000000-0000-4000-8000-000000000009';
delete from auth.users where id = '23000000-0000-4000-8000-000000000009';
set local role authenticated;
set local request.jwt.claims = '{"session_id":"23000000-0000-4000-8000-00000000000a","sub":"23000000-0000-4000-8000-000000000009"}';
select public.course_ai_account_export(null) is null as j2_export_denied \gset
reset role;
select is(
  :'j2_export_denied'::boolean
  and not exists (select 1 from public.calendar_events where owner_id = '23000000-0000-4000-8000-000000000009')
  and not exists (select 1 from public.event_documents where owner_id = '23000000-0000-4000-8000-000000000009')
  and not exists (select 1 from public.documents where owner_id = '23000000-0000-4000-8000-000000000009')
  and not exists (select 1 from course_ai.scoped_preferences where owner_id = '23000000-0000-4000-8000-000000000009'),
  true,
  'J2: account deletion cascades notes, attachments, documents, and scoped preferences and blocks further export'
);

select * from finish();
rollback;
