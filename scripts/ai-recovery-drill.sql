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

  -- J2: Rehearse restored notes, attachments, and eligible vs revoked preferences, then account deletion.
  select gen_random_uuid() as owner2, gen_random_uuid() as session2,
         gen_random_uuid() as subj2, gen_random_uuid() as ev2, gen_random_uuid() as doc2 \gset
  insert into auth.users(id,created_at,raw_app_meta_data)
    values(:'owner2',now(),'{"getstudy_ai_fixture":true}');
  insert into auth.sessions(id,user_id) values(:'session2',:'owner2');
  insert into public.subjects(id,owner_id,name,color) values(:'subj2',:'owner2','Physics','#224466');
  insert into public.calendar_events(id,owner_id,subject_id,title,kind,time_zone,starts_at,ends_at,notes)
    values(:'ev2',:'owner2',:'subj2','Lab Review','university','UTC',now(),now()+interval '1 hour',array['Restored lab note']);
  insert into public.documents(id,owner_id,title,file_name,category)
    values(:'doc2',:'owner2','Lab Sheet','lab.pdf','course_notes');
  select set_config('request.jwt.claims','',true) as cleared_claims \gset
  set local role service_role;
  insert into storage.objects(id,bucket_id,name,version,metadata)
    select id,'study-documents',storage_path,'v1','{"size":128,"mimetype":"application/pdf"}'
    from public.documents where id=:'doc2';
  reset role;
  insert into public.event_documents(owner_id,event_id,document_id) values(:'owner2',:'ev2',:'doc2');
  insert into public.ai_tutor_preferences(owner_id,language,depth,course_first,study_goal,study_notes)
    values(:'owner2','fr','concise',true,'Keep eligible goal','Keep eligible note');
  insert into course_ai.owner_privacy_state(owner_id,privacy_epoch,memory_enabled)
    values(:'owner2',1,true);
  insert into course_ai.revoked_preference_keys(owner_id,pref_key,revoked_at_epoch)
    values(:'owner2','revoked_style',1);
  insert into course_ai.scoped_preferences(
    owner_id,event_key_hash,payload_digest,pref_key,pref_value,source_key_hash,seq,privacy_epoch,explicit_consent
  ) values
    (:'owner2',course_ai.privacy_key_hash('ev2-eligible'),course_ai.privacy_key_hash('p-ok'),
      'style','concise_steps',course_ai.privacy_key_hash('src2-ok'),1,1,true),
    (:'owner2',course_ai.privacy_key_hash('ev2-revoked'),course_ai.privacy_key_hash('p-rev'),
      'revoked_style','must_be_purged',course_ai.privacy_key_hash('src2-rev'),1,0,true);
  select course_ai.reconcile_privacy_tombstones() as owner2_reconciled \gset
  select set_config('request.jwt.claims',
    json_build_object('session_id',:'session2','sub',:'owner2')::text,true) as claims2 \gset
  set local role authenticated;
  select public.course_ai_account_export(null) as owner2_export \gset
  reset role;
  select :'owner2_reconciled'::boolean
    and :'owner2_export'::jsonb#>>'{records,calendar_events,0,notes,0}' = 'Restored lab note'
    and :'owner2_export'::jsonb#>>'{records,event_documents,0,document_id}' = :'doc2'
    and :'owner2_export'::jsonb#>>'{ai_tutor_preferences,study_goal}' = 'Keep eligible goal'
    and :'owner2_export'::jsonb#>>'{records,scoped_preferences,0,pref_value}' = 'concise_steps'
    and position('must_be_purged' in :'owner2_export') = 0
    and not exists (
      select 1 from course_ai.scoped_preferences
      where owner_id = :'owner2' and pref_key = 'revoked_style'
    ) as eligible_restored \gset

  -- J2: Account deletion removes Storage objects first (in production via Storage API;
  -- require_file_removed() blocks deleting public.documents while Storage objects exist, and
  -- documents_owner_id_fkey is ON DELETE RESTRICT), then auth.users cascades notes, attachments, preferences.
  set local storage.allow_delete_query = 'true';
  delete from storage.objects where id = :'doc2';
  set local storage.allow_delete_query = 'false';
  delete from public.documents where owner_id = :'owner2';
  delete from auth.users where id = :'owner2';
  select set_config('request.jwt.claims',
    json_build_object('session_id',:'session2','sub',:'owner2')::text,true) as claims2_after \gset
  set local role authenticated;
  select public.course_ai_account_export(null) is null as deleted_export_blocked \gset
  reset role;
  select :'deleted_export_blocked'::boolean
    and not exists(select 1 from public.calendar_events where owner_id = :'owner2')
    and not exists(select 1 from public.event_documents where owner_id = :'owner2')
    and not exists(select 1 from public.documents where owner_id = :'owner2')
    and not exists(select 1 from public.ai_tutor_preferences where owner_id = :'owner2')
    and not exists(select 1 from course_ai.scoped_preferences where owner_id = :'owner2') as deletion_complete \gset

  -- J2: Worker lease expiry and duplicate delivery fence (stale attempt 1 cannot renew or publish).
  select gen_random_uuid() as lease_doc \gset
  insert into public.documents(id,owner_id,title,file_name,category)
    values(:'lease_doc',:'owner','Lease Drill','lease.pdf','course_notes');
  -- Clear any preexisting queued messages in this rolled-back transaction so claim targets lease_doc deterministically.
  delete from pgmq.q_getstudy_pdf_index;
  select set_config('request.jwt.claims','',true) as cleared_claims_lease \gset
  set local role service_role;
  insert into storage.objects(id,bucket_id,name,version,metadata)
    select id,'study-documents',storage_path,'v1','{"size":256,"mimetype":"application/pdf"}'
    from public.documents where id=:'lease_doc';
  select job_id as lease_job_id, attempt as attempt_one
    from public.claim_pdf_index_job() limit 1 \gset
  reset role;
  update pgmq.q_getstudy_pdf_index
     set vt = now() - interval '10 seconds'
   where msg_id = :'lease_job_id'::bigint;
  set local role service_role;
  select job_id as reclaimed_job_id, attempt as attempt_two
    from public.claim_pdf_index_job() limit 1 \gset
  select (:'lease_job_id'::bigint = :'reclaimed_job_id'::bigint)
    and (:'attempt_one'::int = 1)
    and (:'attempt_two'::int = 2)
    and not public.renew_pdf_index_job(:'lease_job_id'::bigint, 1)
    and not public.finish_pdf_index_job(:'lease_job_id'::bigint, 1, 'done')
    and public.finish_pdf_index_job(:'lease_job_id'::bigint, 2, 'done') as stale_lease_blocked \gset
  reset role;

  -- J2: Worker termination before/after ledger commit & duplicate delivery (zero duplicate settlement).
  select 'ep-drill-' || replace(:'owner'::text, '-', '') as drill_ep,
         to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') as drill_period,
         gen_random_uuid() as drill_run_pre,
         gen_random_uuid() as drill_run_post \gset
  update course_ai.budget_policies set active = false where period_key = :'drill_period' and active;
  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, model_revision, modality, capability_class,
    region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
  ) values (
    :'drill_ep', 'openrouter-drill', 'drill/model-v1', 'text', 'routine_tutor',
    'eu-west', 'zero_retention', true, false, true,
    1000, 1000, 100, 1000000, 5, 'approved', 'recovery-drill', now(), now() + interval '1 day'
  );
  insert into course_ai.config_revisions (
    environment, version_number, draft_revision, status, config_json, config_sha256,
    validation_passed, created_by, updated_by, published_by, published_at
  )
  select
    'local',
    coalesce((select max(version_number) from course_ai.config_revisions where environment = 'local'), 0) + 1,
    1, 'published', cfg, encode(sha256(convert_to(cfg::text, 'UTF8')), 'hex'),
    true, :'owner'::uuid, :'owner'::uuid, :'owner'::uuid, now()
  from (
    select jsonb_build_object(
      'schemaVersion', 'ai-studio-config-v1',
      'routing', jsonb_build_object('routineTutorEndpointId', :'drill_ep', 'routineTutorBackupEndpointId', null),
      'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
      'prompts', jsonb_build_object('courseExplainerVersion', 'v1.0.0'),
      'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
      'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', false),
      'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
    ) as cfg
  ) s returning revision_id as drill_rev \gset
  update course_ai.config_revisions r
     set evaluated_generation = a.generation,
         evaluated_binding = course_ai.review_binding(r, a.generation),
         passing_report_sha256 = repeat('d', 64)
    from course_ai.active_configs a
   where a.environment = 'local' and r.revision_id = :'drill_rev'::uuid;
  update course_ai.active_configs
     set generation = generation + 1,
         active_revision_id = :'drill_rev'::uuid,
         updated_at = statement_timestamp()
   where environment = 'local';
  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, active, approved_by, approved_at, runtime_environment,
    account_rpm, account_tpm, account_concurrency,
    provider_rpm, provider_tpm, provider_concurrency,
    global_rpm, global_tpm, global_concurrency
  ) values (
    :'drill_period', 100000, 50000, 50000, 10000, true, 'recovery-drill', now(), 'local',
    100, 1000000, 5, 100, 1000000, 5, 100, 1000000, 5
  );
  update course_ai.emergency_controls
     set disabled = false, updated_at = statement_timestamp()
   where control_key in ('global_ai_disabled', 'external_inference_disabled');

  -- Post-commit worker crash: reserve -> claim -> settled -> duplicate claim/settle/reserve cannot double-charge.
  select course_ai.reserve_attempt(
    :'owner'::uuid, :'drill_run_post'::uuid, null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('2', 64), 'drill-post-crash', 1000, 500
  ) as post_res \gset
  select :'post_res'::jsonb->>'attemptId' as post_attempt \gset
  select course_ai.claim_dispatch(:'post_attempt'::uuid, :'owner'::uuid) as post_claim \gset
  select course_ai.settle_attempt(:'post_attempt'::uuid, 'rcpt-post-1', 800, 400, 'settled', 200, null) as post_settle \gset
  select course_ai.settle_attempt(:'post_attempt'::uuid, 'rcpt-post-dup', 800, 400, 'settled', 200, null) as post_dup_settle \gset
  select course_ai.settle_attempt(:'post_attempt'::uuid, 'rcpt-post-1', 800, 400, 'settled', 200, null) as post_idem_settle \gset
  select course_ai.claim_dispatch(:'post_attempt'::uuid, :'owner'::uuid) as post_dup_claim \gset
  select course_ai.reserve_attempt(
    :'owner'::uuid, :'drill_run_post'::uuid, null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('2', 64), 'drill-post-crash', 1000, 500
  ) as post_dup_reserve \gset

  -- Pre-commit worker crash: reserve -> claim ('sending') -> duplicate delivery returns idempotent replay;
  -- crash settlement transitions to 'uncertain_quarantined', blocks duplicate settle, preserves shared
  -- endpoint availability for other tenants, and blocks the same account once its uncertain cap (<= 2)
  -- is reached (Security v2 #1/#2 requirement change).
  select course_ai.reserve_attempt(
    :'owner'::uuid, :'drill_run_pre'::uuid, null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('1', 64), 'drill-pre-crash', 1000, 500
  ) as pre_res \gset
  select :'pre_res'::jsonb->>'attemptId' as pre_attempt \gset
  select course_ai.claim_dispatch(:'pre_attempt'::uuid, :'owner'::uuid) as pre_claim \gset
  select course_ai.reserve_attempt(
    :'owner'::uuid, :'drill_run_pre'::uuid, null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('1', 64), 'drill-pre-crash', 1000, 500
  ) as pre_dup_reserve \gset
  select course_ai.settle_attempt(:'pre_attempt'::uuid, null, 0, 0, 'uncertain', null, null) as pre_uncertain \gset
  select course_ai.settle_attempt(:'pre_attempt'::uuid, 'rcpt-pre-dup', 1000, 500, 'settled', 200, null) as pre_dup_settle \gset

  -- Second uncertain attempt on the same account succeeds (shared endpoint stays approved),
  -- then a third attempt is blocked by Layer 1 per-account uncertain cap (<= 2).
  select course_ai.reserve_attempt(
    :'owner'::uuid, gen_random_uuid(), null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('3', 64), 'drill-pre-crash-2', 1000, 500
  ) as pre_res2 \gset
  select :'pre_res2'::jsonb->>'attemptId' as pre_attempt2 \gset
  select course_ai.claim_dispatch(:'pre_attempt2'::uuid, :'owner'::uuid) as pre_claim2 \gset
  select course_ai.settle_attempt(:'pre_attempt2'::uuid, null, 0, 0, 'uncertain', null, null) as pre_uncertain2 \gset
  select course_ai.reserve_attempt(
    :'owner'::uuid, gen_random_uuid(), null::uuid, :'drill_ep', 'tutor', 'student_pool',
    :'drill_period', repeat('4', 64), 'drill-after-account-cap', 1000, 500
  ) as post_cap_res \gset

  select (:'post_claim'::jsonb->>'state' = 'sending')
    and (:'post_settle'::jsonb->>'state' = 'settled')
    and (:'post_dup_settle'::jsonb->>'error' = 'already_settled')
    and coalesce((:'post_idem_settle'::jsonb->>'idempotent')::boolean, false)
    and (:'post_dup_claim'::jsonb->>'error' = 'already_dispatched')
    and coalesce((:'post_dup_reserve'::jsonb->>'idempotent')::boolean, false)
    and (:'pre_claim'::jsonb->>'state' = 'sending')
    and coalesce((:'pre_dup_reserve'::jsonb->>'idempotent')::boolean, false)
    and (:'pre_dup_reserve'::jsonb->>'attemptId' = :'pre_attempt')
    and (:'pre_uncertain'::jsonb->>'state' = 'uncertain_quarantined')
    and (:'pre_dup_settle'::jsonb->>'error' = 'requires_reconciliation')
    and (select approval_status = 'approved' from course_ai.endpoint_approvals where endpoint_id = :'drill_ep')
    and (:'pre_claim2'::jsonb->>'state' = 'sending')
    and (:'pre_uncertain2'::jsonb->>'state' = 'uncertain_quarantined')
    and (:'post_cap_res'::jsonb->>'error' = 'account_uncertain_cap_reached')
    and (select count(*) = 3 and sum(case when dispatch_state = 'settled' then 1 else 0 end) = 1
           and sum(case when dispatch_state = 'uncertain_quarantined' then 1 else 0 end) = 2
           from course_ai.ledger_attempts where user_id = :'owner'::uuid and period_key = :'drill_period') as ledger_crash_safe \gset

  select :'exposed'::boolean and :'active'::boolean and :'rejected'::boolean
    and :'stale'::boolean and :'kept'::boolean
    and :'intact'::boolean and :'blocked'::boolean and :'purged'::boolean
    and :'denied'::boolean and :'clean'::boolean and :'repeated'::boolean
    and :'privacy_clean'::boolean
    and :'eligible_restored'::boolean and :'deletion_complete'::boolean
    and :'stale_lease_blocked'::boolean and :'ledger_crash_safe'::boolean;
\endif
