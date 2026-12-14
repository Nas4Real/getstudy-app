-- Phase 3: AI Infrastructure Reliability
-- 1. Deadlock-safe PGMQ orphan cleanup on document/storage delete & replace
-- 2. Worker heartbeat, job latency/outcome telemetry, and health summary (service_role only)
-- 3. Live-session batched document index status and bounded manual retry (authenticated only)

-- Fast lookup by storage_object_id when Storage objects are deleted or replaced.
create index if not exists pdf_index_queue_storage_object_idx
  on pgmq.q_getstudy_pdf_index ((message ->> 'storage_object_id'));

create function document_internal.cleanup_pdf_index_queue()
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

    -- Skip rows currently locked by an active publisher so Storage mutations never deadlock.
    for stale_msg_id in
      select q.msg_id
      from pgmq.q_getstudy_pdf_index q
      where (q.message ->> 'storage_object_id') = old.id::text
        and (q.message ->> 'storage_version') is not distinct from old.version
      for update skip locked
    loop
      perform pgmq.delete('getstudy_pdf_index', stale_msg_id);
    end loop;
    return null;
  end if;

  if tg_table_schema = 'public' and tg_table_name = 'documents' then
    for stale_msg_id in
      select q.msg_id
      from pgmq.q_getstudy_pdf_index q
      where (q.message ->> 'document_id') = old.id::text
      for update skip locked
    loop
      perform pgmq.delete('getstudy_pdf_index', stale_msg_id);
    end loop;
    return null;
  end if;

  return null;
end;
$$;

revoke all on function document_internal.cleanup_pdf_index_queue()
  from public, anon, authenticated, service_role;

-- Alphabetically ordered before study_documents_enqueue_pdf_index so superseded
-- jobs are purged before the replacement version is enqueued.
create trigger study_documents_cleanup_pdf_index_queue
after delete or update of id, version, bucket_id, name on storage.objects
for each row
when (old.bucket_id = 'study-documents')
execute function document_internal.cleanup_pdf_index_queue();

create trigger documents_cleanup_pdf_index_queue
after delete on public.documents
for each row
execute function document_internal.cleanup_pdf_index_queue();

-- Claim RPC v2 preserving claim_pdf_index_job() backward compatibility while
-- exposing enqueued_at for accurate queue wait latency metrics.
create function public.claim_pdf_index_job_v2()
returns table (
  job_id bigint,
  attempt integer,
  document_id uuid,
  storage_object_id uuid,
  storage_version text,
  enqueued_at timestamptz
)
language sql security invoker set search_path = ''
as $$
  select
    job.msg_id,
    job.read_ct,
    (job.message ->> 'document_id')::uuid,
    (job.message ->> 'storage_object_id')::uuid,
    job.message ->> 'storage_version',
    job.enqueued_at
  from pgmq.read('getstudy_pdf_index', 180, 1) job;
$$;

revoke all on function public.claim_pdf_index_job_v2()
  from public, anon, authenticated, service_role;
grant execute on function public.claim_pdf_index_job_v2() to service_role;

-- Worker heartbeats & processing telemetry (private to service_role RPCs, zero PII).
create table document_internal.worker_heartbeats (
  worker_id text primary key check (char_length(worker_id) between 1 and 128 and worker_id !~ '[\x00-\x1f\x7f]'),
  status text not null check (status in ('idle', 'busy', 'stopping', 'error')),
  started_at timestamptz not null default clock_timestamp(),
  last_heartbeat_at timestamptz not null default clock_timestamp(),
  processed_count bigint not null default 0 check (processed_count >= 0),
  failed_count bigint not null default 0 check (failed_count >= 0),
  last_error_code text check (last_error_code is null or (char_length(last_error_code) between 1 and 64 and last_error_code !~ '[\x00-\x1f\x7f]')),
  semantic_enabled boolean not null default false,
  pid integer check (pid is null or pid > 0)
);

alter table document_internal.worker_heartbeats enable row level security;
revoke all on table document_internal.worker_heartbeats
  from public, anon, authenticated, service_role;

create table document_internal.index_job_metrics (
  id bigint generated always as identity primary key,
  job_id bigint not null,
  document_id uuid,
  attempt integer not null check (attempt >= 1),
  outcome text not null check (outcome in ('published', 'retry', 'failed', 'source_unavailable', 'lease_lost')),
  queue_wait_ms integer check (queue_wait_ms is null or queue_wait_ms >= 0),
  process_ms integer check (process_ms is null or process_ms >= 0),
  passage_count integer check (passage_count is null or passage_count >= 0),
  error_code text check (error_code is null or (char_length(error_code) between 1 and 64 and error_code !~ '[\x00-\x1f\x7f]')),
  worker_id text check (worker_id is null or (char_length(worker_id) between 1 and 128 and worker_id !~ '[\x00-\x1f\x7f]')),
  created_at timestamptz not null default clock_timestamp()
);

create index index_job_metrics_created_idx
  on document_internal.index_job_metrics (created_at desc);

alter table document_internal.index_job_metrics enable row level security;
revoke all on table document_internal.index_job_metrics
  from public, anon, authenticated, service_role;

create function public.record_pdf_worker_heartbeat(
  p_worker_id text,
  p_status text,
  p_processed_delta integer default 0,
  p_failed_delta integer default 0,
  p_last_error_code text default null,
  p_semantic_enabled boolean default false,
  p_pid integer default null
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  row_out document_internal.worker_heartbeats;
begin
  if p_worker_id is null or char_length(p_worker_id) not between 1 and 128 or p_worker_id ~ '[\x00-\x1f\x7f]' then
    raise exception using errcode = '22023', message = 'Invalid worker_id';
  end if;
  if p_status is null or p_status not in ('idle', 'busy', 'stopping', 'error') then
    raise exception using errcode = '22023', message = 'Invalid worker status';
  end if;
  if coalesce(p_processed_delta, 0) < 0 or coalesce(p_failed_delta, 0) < 0 then
    raise exception using errcode = '22023', message = 'Heartbeat deltas must be non-negative';
  end if;
  if p_last_error_code is not null and (char_length(p_last_error_code) not between 1 and 64 or p_last_error_code ~ '[\x00-\x1f\x7f]') then
    raise exception using errcode = '22023', message = 'Invalid error_code';
  end if;
  if p_pid is not null and p_pid <= 0 then
    raise exception using errcode = '22023', message = 'Invalid pid';
  end if;

  insert into document_internal.worker_heartbeats (
    worker_id, status, started_at, last_heartbeat_at, processed_count, failed_count,
    last_error_code, semantic_enabled, pid
  ) values (
    p_worker_id, p_status, clock_timestamp(), clock_timestamp(),
    coalesce(p_processed_delta, 0), coalesce(p_failed_delta, 0),
    p_last_error_code, coalesce(p_semantic_enabled, false), p_pid
  )
  on conflict (worker_id) do update set
    status = excluded.status,
    last_heartbeat_at = clock_timestamp(),
    processed_count = document_internal.worker_heartbeats.processed_count + coalesce(p_processed_delta, 0),
    failed_count = document_internal.worker_heartbeats.failed_count + coalesce(p_failed_delta, 0),
    last_error_code = case
      when excluded.status = 'error' then excluded.last_error_code
      when excluded.last_error_code is not null then excluded.last_error_code
      when excluded.status in ('idle', 'busy') then null
      else document_internal.worker_heartbeats.last_error_code
    end,
    semantic_enabled = excluded.semantic_enabled,
    pid = coalesce(excluded.pid, document_internal.worker_heartbeats.pid)
  returning * into row_out;

  return jsonb_build_object(
    'worker_id', row_out.worker_id,
    'status', row_out.status,
    'started_at', row_out.started_at,
    'last_heartbeat_at', row_out.last_heartbeat_at,
    'processed_count', row_out.processed_count,
    'failed_count', row_out.failed_count,
    'last_error_code', row_out.last_error_code,
    'semantic_enabled', row_out.semantic_enabled
  );
end;
$$;

revoke all on function public.record_pdf_worker_heartbeat(text, text, integer, integer, text, boolean, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.record_pdf_worker_heartbeat(text, text, integer, integer, text, boolean, integer)
  to service_role;

create function public.record_pdf_index_metric(
  p_job_id bigint,
  p_document_id uuid,
  p_attempt integer,
  p_outcome text,
  p_queue_wait_ms integer default null,
  p_process_ms integer default null,
  p_passage_count integer default null,
  p_error_code text default null,
  p_worker_id text default null
)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  metric_id bigint;
begin
  if p_job_id is null or p_attempt is null or p_attempt < 1 then
    raise exception using errcode = '22023', message = 'Invalid metric job metadata';
  end if;
  if p_outcome is null or p_outcome not in ('published', 'retry', 'failed', 'source_unavailable', 'lease_lost') then
    raise exception using errcode = '22023', message = 'Invalid metric outcome';
  end if;
  if (p_queue_wait_ms is not null and p_queue_wait_ms < 0)
     or (p_process_ms is not null and p_process_ms < 0)
     or (p_passage_count is not null and p_passage_count < 0) then
    raise exception using errcode = '22023', message = 'Metric timings and counts must be non-negative';
  end if;
  if p_error_code is not null and (char_length(p_error_code) not between 1 and 64 or p_error_code ~ '[\x00-\x1f\x7f]') then
    raise exception using errcode = '22023', message = 'Invalid error_code';
  end if;
  if p_worker_id is not null and (char_length(p_worker_id) not between 1 and 128 or p_worker_id ~ '[\x00-\x1f\x7f]') then
    raise exception using errcode = '22023', message = 'Invalid worker_id';
  end if;

  insert into document_internal.index_job_metrics (
    job_id, document_id, attempt, outcome, queue_wait_ms, process_ms, passage_count, error_code, worker_id
  ) values (
    p_job_id, p_document_id, p_attempt, p_outcome, p_queue_wait_ms, p_process_ms, p_passage_count, p_error_code, p_worker_id
  ) returning id into metric_id;

  return metric_id;
end;
$$;

revoke all on function public.record_pdf_index_metric(bigint, uuid, integer, text, integer, integer, integer, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_pdf_index_metric(bigint, uuid, integer, text, integer, integer, integer, text, text)
  to service_role;

create function public.get_pdf_index_health()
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
      ) as oldest_queued_age_seconds
    from pgmq.q_getstudy_pdf_index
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
    'queue', jsonb_build_object(
      'queued_count', q.queued_count,
      'in_flight_count', q.in_flight_count,
      'archived_failed_count', a.archived_failed_count,
      'oldest_queued_age_seconds', q.oldest_queued_age_seconds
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
  from q_stats q, a_stats a, w_stats w, m_stats m;
$$;

revoke all on function public.get_pdf_index_health()
  from public, anon, authenticated, service_role;
grant execute on function public.get_pdf_index_health() to service_role;

-- Bounded per-generation student manual retry ledger (max 3 manual retries per file version).
create table document_internal.index_retry_requests (
  owner_id uuid not null,
  document_id uuid not null,
  storage_object_id uuid not null,
  storage_version text not null default '',
  msg_id bigint not null,
  requested_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, document_id, storage_object_id, storage_version, msg_id),
  foreign key (owner_id, document_id) references public.documents(owner_id, id) on delete cascade
);

alter table document_internal.index_retry_requests enable row level security;
revoke all on table document_internal.index_retry_requests
  from public, anon, authenticated, service_role;

-- Batched status RPC for the Documents UI (single round-trip per page, live-session gated).
create function assistant_internal.get_documents_index_status(p_document_ids uuid[])
returns table (
  document_id uuid,
  status text,
  attempt_count integer,
  enqueued_at timestamptz,
  failed_at timestamptz,
  can_retry boolean,
  retries_remaining integer
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  actor uuid := assistant_internal.live_actor();
begin
  if p_document_ids is null or cardinality(p_document_ids) = 0 then
    return;
  end if;
  if cardinality(p_document_ids) > 50 then
    raise exception using errcode = '22023', message = 'At most 50 document IDs may be queried at once';
  end if;
  if actor is null then
    return;
  end if;

  return query
  with requested as (
    select distinct id from unnest(p_document_ids) as t(id) where id is not null
  ),
  owned as (
    select
      d.id,
      d.owner_id,
      o.id as object_id,
      o.version as object_version,
      o.metadata ->> 'mimetype' as mime_type
    from requested req
    join public.documents d on d.id = req.id and d.owner_id = actor
    join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    where course_ai.workspace_visible(d.storage_path)
  )
  select
    ow.id as document_id,
    computed.status,
    computed.attempt_count,
    computed.enqueued_at,
    computed.failed_at,
    computed.can_retry,
    computed.retries_remaining
  from owned ow
  left join lateral (
    select exists (
      select 1 from public.document_pdf_passages p
      where p.owner_id = ow.owner_id and p.document_id = ow.id
        and p.storage_object_id = ow.object_id
        and p.storage_version is not distinct from ow.object_version
    ) as has_passages
  ) ps on true
  left join lateral (
    select q.read_ct, q.vt, q.enqueued_at
    from pgmq.q_getstudy_pdf_index q
    where (q.message ->> 'document_id') = ow.id::text
      and (q.message ->> 'storage_object_id') = ow.object_id::text
      and (q.message ->> 'storage_version') is not distinct from ow.object_version
    order by q.msg_id desc
    limit 1
  ) qjob on true
  left join lateral (
    select a.read_ct, a.archived_at, a.enqueued_at
    from pgmq.a_getstudy_pdf_index a
    where (a.message ->> 'document_id') = ow.id::text
      and (a.message ->> 'storage_object_id') = ow.object_id::text
      and (a.message ->> 'storage_version') is not distinct from ow.object_version
    order by a.msg_id desc
    limit 1
  ) ajob on true
  left join lateral (
    select count(*)::integer as used_retries
    from document_internal.index_retry_requests r
    where r.owner_id = ow.owner_id and r.document_id = ow.id
      and r.storage_object_id = ow.object_id
      and r.storage_version = coalesce(ow.object_version, '')
  ) rt on true
  cross join lateral (
    select
      case
        when ow.mime_type is null or ow.mime_type not in ('application/pdf', 'image/png', 'image/jpeg') then 'unsupported'
        when ps.has_passages then 'ready'
        when qjob.enqueued_at is not null and qjob.read_ct > 0 and qjob.vt > statement_timestamp() then 'indexing'
        when qjob.enqueued_at is not null then 'queued'
        when ajob.archived_at is not null then 'failed'
        else 'not_indexed'
      end as status,
      coalesce(qjob.read_ct, ajob.read_ct, 0)::integer as attempt_count,
      coalesce(qjob.enqueued_at, ajob.enqueued_at) as enqueued_at,
      case
        when ow.mime_type is null or ow.mime_type not in ('application/pdf', 'image/png', 'image/jpeg')
          or ps.has_passages or qjob.enqueued_at is not null then null
        else ajob.archived_at
      end as failed_at,
      case
        when ow.mime_type is null or ow.mime_type not in ('application/pdf', 'image/png', 'image/jpeg') then 0
        else greatest(0, 3 - rt.used_retries)
      end as retries_remaining,
      case
        when ow.mime_type is null or ow.mime_type not in ('application/pdf', 'image/png', 'image/jpeg') then false
        when ps.has_passages or qjob.enqueued_at is not null then false
        else greatest(0, 3 - rt.used_retries) > 0
      end as can_retry
  ) computed;
end;
$$;

create function public.get_documents_index_status(p_document_ids uuid[])
returns table (
  document_id uuid,
  status text,
  attempt_count integer,
  enqueued_at timestamptz,
  failed_at timestamptz,
  can_retry boolean,
  retries_remaining integer
)
language sql stable security invoker set search_path = ''
as $$
  select * from assistant_internal.get_documents_index_status(p_document_ids);
$$;

revoke all on function assistant_internal.get_documents_index_status(uuid[])
  from public, anon, authenticated, service_role;
revoke all on function public.get_documents_index_status(uuid[])
  from public, anon, authenticated, service_role;
grant execute on function assistant_internal.get_documents_index_status(uuid[]) to authenticated;
grant execute on function public.get_documents_index_status(uuid[]) to authenticated;

create function assistant_internal.retry_document_index(p_document_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := assistant_internal.live_actor();
  obj_id uuid;
  obj_version text;
  mime_type text;
  used_retries integer;
  next_msg_id bigint;
begin
  if actor is null then
    return jsonb_build_object('error', 'unauthorized');
  end if;
  if p_document_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Serialize concurrent retry clicks for the same document.
  perform pg_advisory_xact_lock(hashtextextended(actor::text || ':retry:' || p_document_id::text, 0));

  select o.id, o.version, o.metadata ->> 'mimetype'
    into obj_id, obj_version, mime_type
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
  where d.id = p_document_id and d.owner_id = actor
    and course_ai.workspace_visible(d.storage_path)
  for key share of d for share of o;

  if not found or actor is distinct from assistant_internal.live_actor() then
    return jsonb_build_object('error', 'not_found');
  end if;

  if mime_type is null or mime_type not in ('application/pdf', 'image/png', 'image/jpeg') then
    return jsonb_build_object('error', 'unsupported');
  end if;

  if exists (
    select 1 from public.document_pdf_passages p
    where p.owner_id = actor and p.document_id = p_document_id
      and p.storage_object_id = obj_id
      and p.storage_version is not distinct from obj_version
  ) then
    return jsonb_build_object('error', 'already_ready');
  end if;

  if exists (
    select 1 from pgmq.q_getstudy_pdf_index q
    where (q.message ->> 'document_id') = p_document_id::text
      and (q.message ->> 'storage_object_id') = obj_id::text
      and (q.message ->> 'storage_version') is not distinct from obj_version
  ) then
    return jsonb_build_object('error', 'already_queued');
  end if;

  select count(*)::integer into used_retries
  from document_internal.index_retry_requests r
  where r.owner_id = actor and r.document_id = p_document_id
    and r.storage_object_id = obj_id
    and r.storage_version = coalesce(obj_version, '');

  if used_retries >= 3 then
    return jsonb_build_object('error', 'retry_limit_reached', 'retries_remaining', 0);
  end if;

  select pgmq.send('getstudy_pdf_index', jsonb_build_object(
    'document_id', p_document_id,
    'storage_object_id', obj_id,
    'storage_version', obj_version
  )) into next_msg_id;

  insert into document_internal.index_retry_requests (
    owner_id, document_id, storage_object_id, storage_version, msg_id
  ) values (
    actor, p_document_id, obj_id, coalesce(obj_version, ''), next_msg_id
  );

  return jsonb_build_object(
    'status', 'queued',
    'retries_remaining', greatest(0, 3 - used_retries - 1)
  );
end;
$$;

create function public.retry_document_index(p_document_id uuid)
returns jsonb
language sql security invoker set search_path = ''
as $$
  select assistant_internal.retry_document_index(p_document_id);
$$;

revoke all on function assistant_internal.retry_document_index(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.retry_document_index(uuid)
  from public, anon, authenticated, service_role;
grant execute on function assistant_internal.retry_document_index(uuid) to authenticated;
grant execute on function public.retry_document_index(uuid) to authenticated;

-- Reconcile any pre-existing or skipped orphaned PGMQ jobs whose source no longer exists.
create function public.purge_orphaned_pdf_index_jobs()
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  orphan_id bigint;
  purged integer := 0;
begin
  for orphan_id in
    select q.msg_id
    from pgmq.q_getstudy_pdf_index q
    where not exists (
      select 1
      from public.documents d
      join storage.objects o
        on o.bucket_id = 'study-documents' and o.name = d.storage_path
      where d.id::text = (q.message ->> 'document_id')
        and o.id::text = (q.message ->> 'storage_object_id')
        and o.version is not distinct from (q.message ->> 'storage_version')
    )
    for update skip locked
  loop
    if pgmq.delete('getstudy_pdf_index', orphan_id) then
      purged := purged + 1;
    end if;
  end loop;
  return purged;
end;
$$;

revoke all on function public.purge_orphaned_pdf_index_jobs()
  from public, anon, authenticated, service_role;
grant execute on function public.purge_orphaned_pdf_index_jobs() to service_role;

select public.purge_orphaned_pdf_index_jobs();
