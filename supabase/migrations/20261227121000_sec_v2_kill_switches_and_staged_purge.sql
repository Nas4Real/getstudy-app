-- Security Remediation v2.0 — Stage 2:
-- 1. 7-Boundary Authoritative Emergency Kill Switches (#6, #12, #13, Q07, Q12, Q13):
--    - Adds public.check_ai_runtime_gate() RPC for fast fail-closed route-entry enforcement of
--      global_ai_disabled and account_ai_paused across /api/assistant/{ask,workflows,proposals,memory}.
--    - Adds public.is_pdf_ingestion_enabled() for production worker pre-claim gating.
--    - Gates ALL production PDF indexing lease/stage/publish/commit RPCs on course_ai.work_enabled(true)
--      while preserving finish_pdf_index_lease_impl (cancellation/cleanup), document deletion,
--      privacy opt-out/deletion, and financial settlement/reconciliation during shutdown.
--    - Gates verify_assistant_input_manifest (Fence 1 / Fence 2) on course_ai.is_ai_action_blocked(v_uid).
--    - Gates set_student_memory_enabled(true) on is_ai_action_blocked(v_uid) while keeping
--      set_student_memory_enabled(false) ALWAYS operational as a privacy opt-out.
-- 2. Immediate document_internal.staged_pdf_batches purge on document/storage deletion (Q08):
--    - Updates cleanup_pdf_index_queue() and stage_pdf_index_batch_impl() so deleted PDF passages
--      never linger up to 24h in staged_pdf_batches.

create or replace function public.check_ai_runtime_gate()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '1500ms'
set lock_timeout = '1000ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
begin
  if v_uid is null then
    return jsonb_build_object('allowed', false, 'reason', 'sign_in_required');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('allowed', false, 'reason', v_block);
  end if;

  return jsonb_build_object('allowed', true);
end $$;

revoke all on function public.check_ai_runtime_gate() from public, anon, service_role;
grant execute on function public.check_ai_runtime_gate() to authenticated;

create or replace function public.is_pdf_ingestion_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
set statement_timeout = '1500ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.work_enabled(true);
$$;

revoke all on function public.is_pdf_ingestion_enabled() from public, anon, authenticated;
grant execute on function public.is_pdf_ingestion_enabled() to service_role;

-- Immediate staged_pdf_batches + active_index_leases purge on document or storage deletion (Q08).
create or replace function document_internal.cleanup_pdf_index_queue()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  stale_msg_id bigint;
begin
  if tg_table_schema = 'storage' and tg_table_name = 'objects' then
    if tg_op = 'UPDATE' and (old.id, old.version, old.name, old.bucket_id)
        is not distinct from (new.id, new.version, new.name, new.bucket_id) then
      return null;
    end if;

    if old.bucket_id is distinct from 'study-documents' then
      return null;
    end if;

    -- Purge staged batches immediately for any matching queued or leased job (Q08).
    delete from document_internal.staged_pdf_batches b
     where b.job_id in (
       select q.msg_id
         from pgmq.q_getstudy_pdf_index q
        where (q.message ->> 'storage_object_id') = old.id::text
          and (q.message ->> 'storage_version') is not distinct from old.version
       union
       select l.job_id
         from document_internal.active_index_leases l
        where l.storage_object_id = old.id
          and l.storage_version is not distinct from old.version
     );

    delete from document_internal.active_index_leases l
     where l.storage_object_id = old.id
       and l.storage_version is not distinct from old.version;

    for stale_msg_id in
      select q.msg_id
      from pgmq.q_getstudy_pdf_index q
      where (q.message ->> 'storage_object_id') = old.id::text
        and (q.message ->> 'storage_version') is not distinct from old.version
      for update skip locked
    loop
      perform pgmq.delete('getstudy_pdf_index', stale_msg_id);
      delete from document_internal.staged_pdf_batches where job_id = stale_msg_id;
      delete from document_internal.active_index_leases where job_id = stale_msg_id;
    end loop;
    return null;
  end if;

  if tg_table_schema = 'public' and tg_table_name = 'documents' then
    -- Purge staged batches immediately for any matching queued or leased job (Q08).
    delete from document_internal.staged_pdf_batches b
     where b.job_id in (
       select q.msg_id
         from pgmq.q_getstudy_pdf_index q
        where (q.message ->> 'document_id') = old.id::text
       union
       select l.job_id
         from document_internal.active_index_leases l
        where l.document_id = old.id
     );

    delete from document_internal.active_index_leases l
     where l.document_id = old.id;

    for stale_msg_id in
      select q.msg_id
      from pgmq.q_getstudy_pdf_index q
      where (q.message ->> 'document_id') = old.id::text
      for update skip locked
    loop
      perform pgmq.delete('getstudy_pdf_index', stale_msg_id);
      delete from document_internal.staged_pdf_batches where job_id = stale_msg_id;
      delete from document_internal.active_index_leases where job_id = stale_msg_id;
    end loop;
    return null;
  end if;

  return null;
end;
$$;

revoke all on function document_internal.cleanup_pdf_index_queue()
  from public, anon, authenticated, service_role;

-- Boundary 2 (claim): Gate claim_pdf_index_job_v3, claim_pdf_index_job_v2, claim_pdf_index_job on work_enabled(true).
create or replace function public.claim_pdf_index_job_v3(
  p_worker_id text default null,
  p_lease_seconds integer default 180,
  p_max_lease_seconds integer default 900
)
returns table (
  job_id bigint,
  attempt integer,
  document_id uuid,
  storage_object_id uuid,
  storage_version text,
  enqueued_at timestamptz,
  owner_id uuid,
  lease_token uuid,
  expires_at timestamptz,
  max_lease_expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease_sec integer := least(greatest(coalesce(p_lease_seconds, 180), 30), 300);
  v_max_sec integer := least(greatest(coalesce(p_max_lease_seconds, 900), v_lease_sec), 1800);
  v_job record;
  v_reg record;
begin
  if not course_ai.work_enabled(true) then
    return;
  end if;

  select
    job.msg_id,
    job.read_ct,
    (job.message ->> 'document_id')::uuid as doc_id,
    (job.message ->> 'storage_object_id')::uuid as obj_id,
    job.message ->> 'storage_version' as obj_ver,
    job.enqueued_at as enq_at
  into v_job
  from pgmq.read('getstudy_pdf_index', v_lease_sec, 1) job
  limit 1;

  if not found then
    return;
  end if;

  select * into v_reg
    from document_internal.register_index_lease(
      v_job.msg_id,
      v_job.read_ct,
      v_job.doc_id,
      v_job.obj_id,
      v_job.obj_ver,
      true,
      p_worker_id,
      v_lease_sec,
      v_max_sec
    );

  return query select
    v_job.msg_id,
    v_job.read_ct,
    v_job.doc_id,
    v_job.obj_id,
    v_job.obj_ver,
    v_job.enq_at,
    v_reg.owner_id,
    v_reg.lease_token,
    v_reg.expires_at,
    v_reg.max_lease_expires_at;
end $$;

revoke all on function public.claim_pdf_index_job_v3(text, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_pdf_index_job_v3(text, integer, integer) to service_role;

create or replace function public.claim_pdf_index_job()
returns table (job_id bigint, attempt integer, document_id uuid, storage_object_id uuid, storage_version text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job record;
begin
  if not course_ai.work_enabled(true) then
    return;
  end if;

  select
    job.msg_id,
    job.read_ct,
    (job.message ->> 'document_id')::uuid as doc_id,
    (job.message ->> 'storage_object_id')::uuid as obj_id,
    job.message ->> 'storage_version' as obj_ver
  into v_job
  from pgmq.read('getstudy_pdf_index', 180, 1) job
  limit 1;

  if not found then
    return;
  end if;

  perform * from document_internal.register_index_lease(
    v_job.msg_id, v_job.read_ct, v_job.doc_id, v_job.obj_id, v_job.obj_ver, false, null, 180, 900
  );

  return query select v_job.msg_id, v_job.read_ct, v_job.doc_id, v_job.obj_id, v_job.obj_ver;
end $$;

revoke all on function public.claim_pdf_index_job() from public, anon, authenticated, service_role;
grant execute on function public.claim_pdf_index_job() to service_role;

create or replace function public.claim_pdf_index_job_v2()
returns table (
  job_id bigint,
  attempt integer,
  document_id uuid,
  storage_object_id uuid,
  storage_version text,
  enqueued_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job record;
begin
  if not course_ai.work_enabled(true) then
    return;
  end if;

  select
    job.msg_id,
    job.read_ct,
    (job.message ->> 'document_id')::uuid as doc_id,
    (job.message ->> 'storage_object_id')::uuid as obj_id,
    job.message ->> 'storage_version' as obj_ver,
    job.enqueued_at as enq_at
  into v_job
  from pgmq.read('getstudy_pdf_index', 180, 1) job
  limit 1;

  if not found then
    return;
  end if;

  perform * from document_internal.register_index_lease(
    v_job.msg_id, v_job.read_ct, v_job.doc_id, v_job.obj_id, v_job.obj_ver, false, null, 180, 900
  );

  return query select v_job.msg_id, v_job.read_ct, v_job.doc_id, v_job.obj_id, v_job.obj_ver, v_job.enq_at;
end $$;

revoke all on function public.claim_pdf_index_job_v2() from public, anon, authenticated, service_role;
grant execute on function public.claim_pdf_index_job_v2() to service_role;

-- Boundary 3 (lease renew): Abort in-flight lease renewal immediately when ingestion or global AI is disabled.
create or replace function document_internal.renew_pdf_index_lease_impl(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_extend_seconds integer default 180
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_ext integer := least(greatest(coalesce(p_extend_seconds, 180), 30), 300);
  v_lease document_internal.active_index_leases;
  v_new_exp timestamptz;
begin
  if not course_ai.work_enabled(true) then
    return false;
  end if;

  perform 1
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > v_now
   for update;
  if not found then
    return false;
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return false;
  end if;

  select * into v_lease from document_internal.active_index_leases where job_id = p_job_id for update;
  if found then
    v_new_exp := least(v_now + make_interval(secs => v_ext), v_lease.max_lease_expires_at);
    if v_new_exp <= v_now then
      return false;
    end if;
    update document_internal.active_index_leases
       set expires_at = v_new_exp,
           updated_at = v_now
     where job_id = p_job_id;
  else
    v_new_exp := v_now + make_interval(secs => v_ext);
  end if;

  update pgmq.q_getstudy_pdf_index q
     set vt = v_new_exp
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt;

  return true;
end $$;

revoke all on function document_internal.renew_pdf_index_lease_impl(bigint, integer, uuid, integer)
  from public, anon, authenticated, service_role;

-- Boundary 5 (stage): Refuse staging extracted content if ingestion is disabled or the source document was deleted.
create or replace function document_internal.stage_pdf_index_batch_impl(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_batch_index integer,
  p_passages jsonb,
  p_embeddings jsonb default null
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source jsonb;
  v_passage_bytes integer;
  v_embedding_bytes integer := 0;
  v_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;

  if p_job_id is null or p_attempt is null or p_attempt not between 1 and 3
     or p_batch_index is null or p_batch_index not between 0 and 255 then
    raise exception using errcode = '22023', message = 'Invalid staged batch coordinates';
  end if;

  if jsonb_typeof(p_passages) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Expected an array of document passages';
  end if;

  v_count := jsonb_array_length(p_passages);
  v_passage_bytes := octet_length(p_passages::text);
  if v_count not between 1 and 1000 or v_passage_bytes > 2000000 then
    raise exception using errcode = '22023', message = 'Staged passages exceed batch bounds';
  end if;

  if p_embeddings is not null then
    if jsonb_typeof(p_embeddings) is distinct from 'array'
       or jsonb_array_length(p_embeddings) <> v_count then
      raise exception using errcode = '22023', message = 'Expected one embedding per staged passage';
    end if;
    v_embedding_bytes := octet_length(p_embeddings::text);
  end if;

  if v_passage_bytes + v_embedding_bytes > 4000000 then
    raise exception using errcode = '22023', message = 'Staged batch payload exceeds 4 MB limit';
  end if;

  select q.message into v_source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for share;
  if not found then
    return null;
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return null;
  end if;

  -- Confirm logical document + matching storage version still exist before staging extracted content (Q08).
  if not exists (
    select 1
      from public.documents d
      join storage.objects o
        on o.bucket_id = 'study-documents'
       and o.name = d.storage_path
     where d.id = (v_source ->> 'document_id')::uuid
       and o.id = (v_source ->> 'storage_object_id')::uuid
       and o.version is not distinct from (v_source ->> 'storage_version')
  ) then
    return null;
  end if;

  insert into document_internal.staged_pdf_batches (
    job_id, attempt, batch_index, passages, embeddings, created_at
  ) values (
    p_job_id, p_attempt, p_batch_index, p_passages, p_embeddings, now()
  )
  on conflict (job_id, attempt, batch_index) do update
    set passages = excluded.passages,
        embeddings = excluded.embeddings,
        created_at = now();

  return v_count;
end $$;

revoke all on function document_internal.stage_pdf_index_batch_impl(bigint, integer, uuid, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;

-- Boundary 6 (publish & commit): Gate publish_pdf_index_lease_impl and commit_staged_pdf_evidence_{lease,job}.
create or replace function document_internal.publish_pdf_index_lease_impl(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_passages jsonb,
  p_embeddings jsonb default null
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  source jsonb;
  indexed_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;

  select q.message into source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
     and p_attempt between 1 and 3
   for update;
  if not found then
    return null;
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return null;
  end if;

  if p_embeddings is null then
    indexed_count := public.replace_document_pdf_passages(
      (source ->> 'document_id')::uuid, (source ->> 'storage_object_id')::uuid,
      source ->> 'storage_version', p_passages
    );
  else
    indexed_count := public.replace_document_pdf_passages_with_embeddings(
      (source ->> 'document_id')::uuid, (source ->> 'storage_object_id')::uuid,
      source ->> 'storage_version', p_passages, p_embeddings
    );
  end if;

  perform pgmq.delete('getstudy_pdf_index', p_job_id);
  perform document_internal.release_index_lease(p_job_id);
  return indexed_count;
end $$;

revoke all on function document_internal.publish_pdf_index_lease_impl(bigint, integer, uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.commit_staged_pdf_evidence_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_source_sha256 text default null,
  p_pages jsonb default null
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;
  if p_lease_token is null then
    return null;
  end if;
  perform 1
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for update;
  if not found then
    return null;
  end if;
  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return null;
  end if;
  v_count := document_internal.commit_staged_pdf_evidence_job(p_job_id, p_attempt, p_source_sha256, p_pages);
  if v_count is not null then
    perform document_internal.release_index_lease(p_job_id);
  end if;
  return v_count;
end $$;

revoke all on function public.commit_staged_pdf_evidence_lease(bigint, integer, uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.commit_staged_pdf_evidence_lease(bigint, integer, uuid, text, jsonb) to service_role;

create or replace function public.commit_staged_pdf_evidence_job(
  p_job_id bigint,
  p_attempt integer,
  p_source_sha256 text default null,
  p_pages jsonb default null
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;
  perform 1
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for update;
  if not found then
    return null;
  end if;
  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, null) then
    return null;
  end if;
  v_count := document_internal.commit_staged_pdf_evidence_job(p_job_id, p_attempt, p_source_sha256, p_pages);
  if v_count is not null then
    perform document_internal.release_index_lease(p_job_id);
  end if;
  return v_count;
end $$;

revoke all on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb) to service_role;

-- Boundary 4 (Fence 1 / Fence 2): Enforce global_ai_disabled and account_ai_paused inside verify_assistant_input_manifest.
create or replace function public.verify_assistant_input_manifest(
  p_document_ids uuid[],
  p_expected_versions text[],
  p_expected_sha256s text[],
  p_expected_privacy_epoch bigint default null,
  p_require_memory_enabled boolean default false
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_live_epoch bigint;
  v_doc_count integer := coalesce(cardinality(p_document_ids), 0);
  v_idx integer;
  v_doc_id uuid;
  v_expected_ver text;
  v_expected_sha text;
  v_ok boolean;
begin
  if v_uid is null then
    return jsonb_build_object('authorized', false, 'reason', 'session_revoked');
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('authorized', false, 'reason', v_block);
  end if;

  if v_doc_count > 20
     or coalesce(cardinality(p_expected_versions), 0) <> v_doc_count
     or coalesce(cardinality(p_expected_sha256s), 0) <> v_doc_count then
    return jsonb_build_object('authorized', false, 'reason', 'invalid_manifest');
  end if;

  v_live_epoch := course_ai.get_live_owner_privacy_epoch();
  if p_expected_privacy_epoch is not null and v_live_epoch is distinct from p_expected_privacy_epoch then
    return jsonb_build_object(
      'authorized', false,
      'reason', 'privacy_epoch_changed',
      'livePrivacyEpoch', v_live_epoch
    );
  end if;

  if coalesce(p_require_memory_enabled, false) and not course_ai.get_owner_memory_enabled() then
    return jsonb_build_object(
      'authorized', false,
      'reason', 'memory_disabled',
      'livePrivacyEpoch', v_live_epoch
    );
  end if;

  for v_idx in 1..v_doc_count loop
    v_doc_id := p_document_ids[v_idx];
    v_expected_ver := nullif(btrim(coalesce(p_expected_versions[v_idx], '')), '');
    v_expected_sha := nullif(btrim(coalesce(p_expected_sha256s[v_idx], '')), '');

    if v_doc_id is null then
      return jsonb_build_object('authorized', false, 'reason', 'invalid_manifest');
    end if;

    if v_expected_sha is not null then
      select exists (
        select 1
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
          join document_internal.page_evidence e
            on e.document_id = d.id
           and e.owner_id = v_uid
           and e.storage_object_id = o.id
           and e.storage_version is not distinct from o.version
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
           and e.source_sha256 = v_expected_sha
      ) into v_ok;
    else
      select exists (
        select 1
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
      ) into v_ok;
    end if;

    if not coalesce(v_ok, false) then
      return jsonb_build_object(
        'authorized', false,
        'reason', 'evidence_revoked',
        'livePrivacyEpoch', v_live_epoch
      );
    end if;
  end loop;

  return jsonb_build_object(
    'authorized', true,
    'livePrivacyEpoch', v_live_epoch,
    'checkedDocuments', v_doc_count
  );
end $$;

revoke all on function public.verify_assistant_input_manifest(uuid[], text[], text[], bigint, boolean)
  from public, anon, service_role;
grant execute on function public.verify_assistant_input_manifest(uuid[], text[], text[], bigint, boolean)
  to authenticated;

-- Boundary 7 (memory): keep disable (p_enabled = false) ALWAYS allowed during emergency shutdown;
-- gate re-enabling AI memory (p_enabled = true) on course_ai.is_ai_action_blocked(v_uid) (Q12).
create or replace function public.set_student_memory_enabled(p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_next_epoch bigint;
begin
  if v_uid is null then
    return jsonb_build_object('error', 'unauthenticated');
  end if;
  if p_enabled is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  -- Privacy opt-out MUST remain operational even when global_ai_disabled or account_ai_paused is active.
  if p_enabled is false then
    return public.disable_ai_memory_privacy();
  end if;

  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('error', v_block);
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  perform 1 from auth.users where id = v_uid for key share;
  if not found or course_ai.live_account_actor() is distinct from v_uid then
    return jsonb_build_object('error', 'unauthenticated');
  end if;

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    memory_enabled = true,
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  return jsonb_build_object(
    'status', 'enabled',
    'memoryEnabled', true,
    'privacyEpoch', v_next_epoch
  );
end;
$$;

revoke all on function public.set_student_memory_enabled(boolean) from public, anon, service_role;
grant execute on function public.set_student_memory_enabled(boolean) to authenticated;
