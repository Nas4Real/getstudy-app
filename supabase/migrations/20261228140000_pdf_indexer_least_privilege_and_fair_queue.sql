-- PR A2: Least-privilege PDF indexer role (`getstudy_pdf_indexer`),
-- lease-fenced source resolution (`get_document_index_source_lease`),
-- per-owner fair scheduling & bounded concurrency (`claim_pdf_index_job_v4`),
-- deterministic exponential retry backoff, and queue-age alert health metrics.

-- 1. Provision dedicated non-login, non-inheriting database role for the PDF indexer.
--    Never grants access to auth.users, course_ai.*, storage.objects, public.documents,
--    public.tasks, public.calendar_events, or unrestricted service_role capabilities.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'getstudy_pdf_indexer') then
    create role getstudy_pdf_indexer nologin noinherit;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    execute 'grant getstudy_pdf_indexer to authenticator';
  end if;
end $$;

revoke all on schema public from getstudy_pdf_indexer;
revoke all on all tables in schema public from getstudy_pdf_indexer;
revoke all on all sequences in schema public from getstudy_pdf_indexer;
revoke all on all functions in schema public from getstudy_pdf_indexer;

do $$
declare
  v_schema text;
begin
  foreach v_schema in array array['auth', 'storage', 'course_ai', 'document_internal', 'assistant_internal', 'pgmq'] loop
    if exists (select 1 from information_schema.schemata where schema_name = v_schema) then
      execute format('revoke all on schema %I from getstudy_pdf_indexer', v_schema);
      execute format('revoke all on all tables in schema %I from getstudy_pdf_indexer', v_schema);
      execute format('revoke all on all functions in schema %I from getstudy_pdf_indexer', v_schema);
    end if;
  end loop;
end $$;

grant usage on schema public to getstudy_pdf_indexer;

-- 2. Lease-fenced document source resolver: derives the exact claimed document + storage object
--    strictly from the active token-fenced lease (never trusts an arbitrary p_document_id).
create or replace function public.get_document_index_source_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid
)
returns table (
  document_id uuid,
  owner_id uuid,
  storage_path text,
  storage_object_id uuid,
  storage_version text,
  mime_type text,
  size_bytes bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease document_internal.active_index_leases;
begin
  if p_job_id is null or p_attempt is null or p_lease_token is null then
    return;
  end if;
  if not public.is_pdf_ingestion_enabled() then
    return;
  end if;
  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return;
  end if;

  select * into v_lease
    from document_internal.active_index_leases l
   where l.job_id = p_job_id
     and l.attempt = p_attempt
     and l.lease_token = p_lease_token;
  if not found then
    return;
  end if;

  return query
  select
    d.id as document_id,
    d.owner_id as owner_id,
    d.storage_path as storage_path,
    o.id as storage_object_id,
    o.version as storage_version,
    (o.metadata ->> 'mimetype')::text as mime_type,
    case
      when (o.metadata ->> 'size') ~ '^[0-9]+$' then (o.metadata ->> 'size')::bigint
      else null::bigint
    end as size_bytes
  from public.documents d
  join storage.objects o
    on o.bucket_id = 'study-documents'
   and o.name = d.storage_path
  where d.id = v_lease.document_id
    and d.owner_id = v_lease.owner_id
    and course_ai.workspace_visible(d.storage_path)
    and o.id = v_lease.storage_object_id
    and o.version is not distinct from v_lease.storage_version
    and (o.metadata ->> 'mimetype') in ('application/pdf', 'image/png', 'image/jpeg')
  limit 1;
end;
$$;

revoke all on function public.get_document_index_source_lease(bigint, integer, uuid)
  from public, anon, authenticated, service_role, getstudy_pdf_indexer;
grant execute on function public.get_document_index_source_lease(bigint, integer, uuid)
  to service_role, getstudy_pdf_indexer;

-- 3. Per-owner fair scheduling + bounded concurrent OCR/indexing claim RPC (v4).
--    Reaps expired leases, enforces global and per-owner concurrency limits, and prioritizes
--    owners with fewer active leases and fewer recent completions in the trailing 10 minutes
--    so a single large upload burst cannot starve other students.
create or replace function public.claim_pdf_index_job_v4(
  p_worker_id text default null,
  p_lease_seconds integer default 180,
  p_max_lease_seconds integer default 900,
  p_max_owner_concurrent integer default 1,
  p_max_global_concurrent integer default 4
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
  v_now timestamptz := clock_timestamp();
  v_lease_sec integer := least(greatest(coalesce(p_lease_seconds, 180), 30), 300);
  v_max_sec integer := least(greatest(coalesce(p_max_lease_seconds, 900), v_lease_sec), 1800);
  v_max_owner integer := least(greatest(coalesce(p_max_owner_concurrent, 1), 1), 4);
  v_max_global integer := least(greatest(coalesce(p_max_global_concurrent, 4), 1), 16);
  v_active_global integer := 0;
  v_target_msg_id bigint;
  v_job record;
  v_reg record;
begin
  if not public.is_pdf_ingestion_enabled() then
    return;
  end if;

  -- Serialize fair-claim concurrency accounting across parallel workers for this short transaction.
  perform pg_advisory_xact_lock(hashtext('getstudy_pdf_index_fair_claim_v4'));

  -- Reap expired leases ONLY when their queue message is gone or already visible again
  -- (preserving expired fence rows during 'retry' backoff while q.vt > v_now so legacy
  -- non-token RPCs remain strictly fenced out; concurrency counts already filter expires_at > v_now).
  delete from document_internal.active_index_leases l
   where (l.expires_at <= v_now or l.max_lease_expires_at <= v_now)
     and not exists (
       select 1
         from pgmq.q_getstudy_pdf_index q
        where q.msg_id = l.job_id
          and q.vt > v_now
     );

  select count(*)::integer into v_active_global
    from document_internal.active_index_leases l
   where l.expires_at > v_now
     and l.max_lease_expires_at > v_now;

  if v_active_global >= v_max_global then
    return;
  end if;

  with active_by_owner as (
    select l.owner_id, count(*)::integer as active_count
      from document_internal.active_index_leases l
     where l.expires_at > v_now
       and l.max_lease_expires_at > v_now
     group by l.owner_id
  ),
  recent_by_owner as (
    select d.owner_id, count(*)::integer as recent_count
      from document_internal.index_job_metrics m
      join public.documents d on d.id = m.document_id
     where m.created_at >= v_now - interval '10 minutes'
     group by d.owner_id
  ),
  candidates as (
    select
      q.msg_id,
      q.enqueued_at,
      coalesce(d.owner_id, '00000000-0000-0000-0000-000000000000'::uuid) as candidate_owner_id,
      coalesce(a.active_count, 0) as owner_active_count,
      coalesce(r.recent_count, 0) as owner_recent_count
    from pgmq.q_getstudy_pdf_index q
    left join public.documents d
      on d.id = (q.message ->> 'document_id')::uuid
    left join active_by_owner a
      on a.owner_id = coalesce(d.owner_id, '00000000-0000-0000-0000-000000000000'::uuid)
    left join recent_by_owner r
      on r.owner_id = d.owner_id
    where q.vt <= v_now
      and (
        d.owner_id is null
        or coalesce(a.active_count, 0) < v_max_owner
      )
    order by
      coalesce(a.active_count, 0) asc,
      coalesce(r.recent_count, 0) asc,
      q.enqueued_at asc,
      q.msg_id asc
    limit 25
  )
  select q.msg_id
    into v_target_msg_id
    from candidates c
    join pgmq.q_getstudy_pdf_index q on q.msg_id = c.msg_id
   where q.vt <= v_now
   order by
     c.owner_active_count asc,
     c.owner_recent_count asc,
     c.enqueued_at asc,
     c.msg_id asc
   for update of q skip locked
   limit 1;

  if v_target_msg_id is null then
    return;
  end if;

  update pgmq.q_getstudy_pdf_index q
     set read_ct = q.read_ct + 1,
         vt = v_now + make_interval(secs => v_lease_sec)
   where q.msg_id = v_target_msg_id
  returning
    q.msg_id,
    q.read_ct,
    (q.message ->> 'document_id')::uuid as doc_id,
    (q.message ->> 'storage_object_id')::uuid as obj_id,
    q.message ->> 'storage_version' as obj_ver,
    q.enqueued_at as enq_at
  into v_job;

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
end;
$$;

revoke all on function public.claim_pdf_index_job_v4(text, integer, integer, integer, integer)
  from public, anon, authenticated, service_role, getstudy_pdf_indexer;
grant execute on function public.claim_pdf_index_job_v4(text, integer, integer, integer, integer)
  to service_role, getstudy_pdf_indexer;

-- 4. Upgrade finish_pdf_index_lease_impl with deterministic exponential retry backoff
--    (attempt 1 -> 60s, attempt 2 -> 300s, attempt >= 3 -> terminal archive) while expiring
--    the finished attempt's active_index_leases row so concurrency slots are released
--    immediately AND stale workers remain fenced out.
create or replace function document_internal.finish_pdf_index_lease_impl(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_outcome text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_ok boolean;
  v_backoff_sec integer;
begin
  if p_outcome is null or p_outcome not in ('done', 'retry', 'failed') then
    raise exception using errcode = '22023', message = 'Invalid PDF index outcome';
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

  if p_outcome = 'done' then
    v_ok := pgmq.delete('getstudy_pdf_index', p_job_id);
    if v_ok then
      perform document_internal.release_index_lease(p_job_id);
    end if;
    return v_ok;
  elsif p_outcome = 'failed' or p_attempt >= 3 then
    v_ok := pgmq.archive('getstudy_pdf_index', p_job_id);
    if v_ok then
      perform document_internal.release_index_lease(p_job_id);
    end if;
    return v_ok;
  end if;

  -- 'retry' with deterministic exponential backoff (60s after attempt 1, 300s after attempt 2).
  v_backoff_sec := case when p_attempt <= 1 then 60 else 300 end;
  update pgmq.q_getstudy_pdf_index q
     set vt = v_now + make_interval(secs => v_backoff_sec)
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt;

  -- Expire the active lease row immediately so owner/global concurrency slots free up
  -- while continuing to fence out the finished attempt.
  update document_internal.active_index_leases
     set expires_at = v_now,
         updated_at = v_now
   where job_id = p_job_id
     and attempt = p_attempt;

  return true;
end;
$$;

revoke all on function document_internal.finish_pdf_index_lease_impl(bigint, integer, uuid, text)
  from public, anon, authenticated, service_role, getstudy_pdf_indexer;

-- 5. Enhance get_pdf_index_health() with queue-age alert, fairness visibility, and ingestion state
--    (strictly additive JSON keys; 100% backward-compatible with existing health consumers).
create or replace function public.get_pdf_index_health()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  with q_stats as (
    select
      count(*) filter (where read_ct = 0 or vt <= clock_timestamp()) as queued_count,
      count(*) filter (where read_ct > 0 and vt > clock_timestamp()) as in_flight_count,
      coalesce(
        round(extract(epoch from (clock_timestamp() - min(enqueued_at) filter (where read_ct = 0 or vt <= clock_timestamp())))::numeric, 1),
        0
      ) as oldest_queued_age_seconds,
      count(distinct d.owner_id) filter (where q.read_ct = 0 or q.vt <= clock_timestamp()) as distinct_owners_queued
    from pgmq.q_getstudy_pdf_index q
    left join public.documents d on d.id = (q.message ->> 'document_id')::uuid
  ),
  lease_stats as (
    select
      count(*) filter (where expires_at > clock_timestamp() and max_lease_expires_at > clock_timestamp()) as active_leases_count,
      coalesce(max(owner_cnt), 0) as max_owner_active_leases
    from (
      select owner_id, expires_at, max_lease_expires_at,
        count(*) over (partition by owner_id) as owner_cnt
      from document_internal.active_index_leases
      where expires_at > clock_timestamp() and max_lease_expires_at > clock_timestamp()
    ) active_rows
  ),
  a_stats as (
    select count(*) as archived_failed_count
    from pgmq.a_getstudy_pdf_index
  ),
  w_stats as (
    select
      count(*) filter (where status <> 'stopping' and last_heartbeat_at >= clock_timestamp() - interval '60 seconds') as active_count,
      count(*) as total_registered,
      coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'worker_id', w.worker_id,
              'status', w.status,
              'last_heartbeat_at', w.last_heartbeat_at,
              'processed_count', w.processed_count,
              'failed_count', w.failed_count,
              'last_error_code', w.last_error_code,
              'semantic_enabled', w.semantic_enabled,
              'alive', (w.status <> 'stopping' and w.last_heartbeat_at >= clock_timestamp() - interval '60 seconds')
            )
            order by w.last_heartbeat_at desc
          )
          from (
            select * from document_internal.worker_heartbeats
            order by last_heartbeat_at desc
            limit 25
          ) w
        ),
        '[]'::jsonb
      ) as list
    from document_internal.worker_heartbeats
  ),
  m_stats as (
    select
      count(*) filter (where outcome = 'published') as published_count,
      count(*) filter (where outcome = 'retry') as retry_count,
      count(*) filter (where outcome = 'failed') as failed_count,
      count(*) filter (where outcome = 'source_unavailable') as source_unavailable_count,
      count(*) filter (where outcome = 'lease_lost') as lease_lost_count,
      round(avg(queue_wait_ms)::numeric, 1) as avg_queue_wait_ms,
      round(avg(process_ms)::numeric, 1) as avg_process_ms,
      round((percentile_cont(0.95) within group (order by process_ms))::numeric, 1) as p95_process_ms
    from document_internal.index_job_metrics
    where created_at >= clock_timestamp() - interval '24 hours'
  )
  select jsonb_build_object(
    'checked_at', clock_timestamp(),
    'ingestion_enabled', public.is_pdf_ingestion_enabled(),
    'queue', jsonb_build_object(
      'queued_count', q.queued_count,
      'in_flight_count', q.in_flight_count,
      'archived_failed_count', a.archived_failed_count,
      'oldest_queued_age_seconds', q.oldest_queued_age_seconds,
      'queue_age_alert', (q.oldest_queued_age_seconds >= 900),
      'distinct_owners_queued', q.distinct_owners_queued,
      'active_leases_count', l.active_leases_count,
      'max_owner_active_leases', l.max_owner_active_leases
    ),
    'workers', jsonb_build_object(
      'active_count', w.active_count,
      'total_registered', w.total_registered,
      'list', w.list
    ),
    'recent_24h', jsonb_build_object(
      'published_count', m.published_count,
      'retry_count', m.retry_count,
      'failed_count', m.failed_count,
      'source_unavailable_count', m.source_unavailable_count,
      'lease_lost_count', m.lease_lost_count,
      'avg_queue_wait_ms', m.avg_queue_wait_ms,
      'avg_process_ms', m.avg_process_ms,
      'p95_process_ms', m.p95_process_ms
    )
  )
  from q_stats q, lease_stats l, a_stats a, w_stats w, m_stats m;
$$;

revoke all on function public.get_pdf_index_health()
  from public, anon, authenticated, service_role, getstudy_pdf_indexer;
grant execute on function public.get_pdf_index_health()
  to service_role, getstudy_pdf_indexer;

-- 6. Grant narrow EXECUTE privileges to getstudy_pdf_indexer ONLY on lease-fenced & health RPCs.
grant execute on function public.is_pdf_ingestion_enabled() to getstudy_pdf_indexer;
grant execute on function public.claim_pdf_index_job_v3(text, integer, integer) to getstudy_pdf_indexer;
grant execute on function public.renew_pdf_index_lease(bigint, integer, uuid, integer) to getstudy_pdf_indexer;
grant execute on function public.finish_pdf_index_lease(bigint, integer, uuid, text) to getstudy_pdf_indexer;
grant execute on function public.stage_pdf_index_batch_lease(bigint, integer, uuid, integer, jsonb, jsonb) to getstudy_pdf_indexer;
grant execute on function public.publish_pdf_evidence_lease(bigint, integer, uuid, jsonb, jsonb, text, jsonb) to getstudy_pdf_indexer;
grant execute on function public.publish_pdf_evidence_lease_v2(
  bigint, integer, uuid, jsonb, jsonb, text, jsonb, jsonb, text, jsonb, text
) to getstudy_pdf_indexer;
grant execute on function public.commit_staged_pdf_evidence_lease(bigint, integer, uuid, text, jsonb) to getstudy_pdf_indexer;
grant execute on function public.commit_staged_pdf_evidence_lease_v2(
  bigint, integer, uuid, text, jsonb, jsonb, text, jsonb, text
) to getstudy_pdf_indexer;
grant execute on function public.lookup_pdf_ocr_reuse_lease(bigint, integer, uuid, text, text[], integer) to getstudy_pdf_indexer;
grant execute on function public.lookup_pdf_embedding_reuse_lease(bigint, integer, uuid, text, text[], integer) to getstudy_pdf_indexer;
grant execute on function public.record_pdf_worker_heartbeat(text, text, integer, integer, text, boolean, integer) to getstudy_pdf_indexer;
grant execute on function public.record_pdf_index_metric(bigint, uuid, integer, text, integer, integer, integer, text, text) to getstudy_pdf_indexer;
