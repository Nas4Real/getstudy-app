-- Stage 2 (Slice 2.2 — C08, C46 / Fault #11):
-- Durable token-fenced worker execution leases (`document_internal.active_index_leases`),
-- bounded maximum lease lifetime (`max_lease_expires_at`), conditional heartbeat renewal,
-- atomic publication + acknowledgement + lease release, and legacy publisher fencing.

create table if not exists document_internal.active_index_leases (
  job_id bigint primary key,
  owner_id uuid not null,
  document_id uuid not null,
  storage_object_id uuid not null,
  storage_version text,
  attempt integer not null check (attempt >= 1),
  lease_token uuid not null default gen_random_uuid(),
  require_token boolean not null default false,
  worker_id text check (worker_id is null or (char_length(worker_id) between 1 and 128 and worker_id !~ '[\x00-\x1f\x7f]')),
  claimed_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  max_lease_expires_at timestamptz not null,
  updated_at timestamptz not null default clock_timestamp(),
  check (expires_at <= max_lease_expires_at)
);

create index if not exists active_index_leases_owner_idx
  on document_internal.active_index_leases (owner_id, expires_at);

create index if not exists active_index_leases_expires_idx
  on document_internal.active_index_leases (expires_at);

alter table document_internal.active_index_leases enable row level security;
alter table document_internal.active_index_leases force row level security;
revoke all on table document_internal.active_index_leases
  from public, anon, authenticated, service_role;

-- Internal lease verifier shared by BOTH legacy and v3 token-fenced RPCs (C46).
-- Ensures:
-- 1. If a durable lease exists for p_job_id, attempt, expires_at, and max_lease_expires_at MUST hold.
-- 2. If the active lease was claimed via v3 (require_token = true), legacy callers omitting p_lease_token
--    or providing a stale token are unconditionally rejected.
create or replace function document_internal.verify_active_index_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid default null
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease document_internal.active_index_leases;
  v_now timestamptz := clock_timestamp();
begin
  select * into v_lease
    from document_internal.active_index_leases
   where job_id = p_job_id
   for update;

  if not found then
    -- No durable lease row exists (e.g. a job claimed before this migration rolled out):
    -- only allow legacy callers (p_lease_token is null); token callers require a matching lease row.
    return p_lease_token is null;
  end if;

  if v_lease.attempt <> p_attempt then
    return false;
  end if;
  if v_lease.expires_at <= v_now or v_lease.max_lease_expires_at <= v_now then
    return false;
  end if;
  if v_lease.require_token then
    if p_lease_token is null or v_lease.lease_token <> p_lease_token then
      return false;
    end if;
  elsif p_lease_token is not null and v_lease.lease_token <> p_lease_token then
    return false;
  end if;

  return true;
end $$;

revoke all on function document_internal.verify_active_index_lease(bigint, integer, uuid)
  from public, anon, authenticated, service_role;

create or replace function document_internal.register_index_lease(
  p_job_id bigint,
  p_attempt integer,
  p_document_id uuid,
  p_storage_object_id uuid,
  p_storage_version text,
  p_require_token boolean,
  p_worker_id text default null,
  p_lease_seconds integer default 180,
  p_max_lease_seconds integer default 900
) returns table (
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
  v_owner uuid;
  v_now timestamptz := clock_timestamp();
  v_lease_sec integer := least(greatest(coalesce(p_lease_seconds, 180), 30), 300);
  v_max_sec integer := least(greatest(coalesce(p_max_lease_seconds, 900), v_lease_sec), 1800);
  v_token uuid := gen_random_uuid();
  v_exp timestamptz := v_now + make_interval(secs => v_lease_sec);
  v_max_exp timestamptz := v_now + make_interval(secs => v_max_sec);
  v_clean_worker text := nullif(btrim(coalesce(p_worker_id, '')), '');
begin
  if v_clean_worker is not null and (char_length(v_clean_worker) > 128 or v_clean_worker ~ '[\x00-\x1f\x7f]') then
    raise exception using errcode = '22023', message = 'Invalid worker_id';
  end if;

  select d.owner_id into v_owner
    from public.documents d
   where d.id = p_document_id;

  -- If the document was deleted right before claim, still record a deterministic sentinel owner
  -- so the worker can observe PdfSourceUnavailable and cleanly finish/delete the orphaned job.
  if v_owner is null then
    v_owner := '00000000-0000-0000-0000-000000000000'::uuid;
  end if;

  insert into document_internal.active_index_leases (
    job_id, owner_id, document_id, storage_object_id, storage_version,
    attempt, lease_token, require_token, worker_id,
    claimed_at, expires_at, max_lease_expires_at, updated_at
  ) values (
    p_job_id, v_owner, p_document_id, p_storage_object_id, p_storage_version,
    p_attempt, v_token, p_require_token, v_clean_worker,
    v_now, v_exp, v_max_exp, v_now
  )
  on conflict (job_id) do update set
    owner_id = excluded.owner_id,
    document_id = excluded.document_id,
    storage_object_id = excluded.storage_object_id,
    storage_version = excluded.storage_version,
    attempt = excluded.attempt,
    lease_token = excluded.lease_token,
    require_token = excluded.require_token,
    worker_id = excluded.worker_id,
    claimed_at = excluded.claimed_at,
    expires_at = excluded.expires_at,
    max_lease_expires_at = excluded.max_lease_expires_at,
    updated_at = excluded.updated_at;

  return query select v_owner, v_token, v_exp, v_max_exp;
end $$;

revoke all on function document_internal.register_index_lease(bigint, integer, uuid, uuid, text, boolean, text, integer, integer)
  from public, anon, authenticated, service_role;

create or replace function document_internal.release_index_lease(p_job_id bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from document_internal.active_index_leases where job_id = p_job_id;
$$;

revoke all on function document_internal.release_index_lease(bigint)
  from public, anon, authenticated, service_role;

-- Clean up active_index_leases when documents or storage objects purge queued jobs.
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

    for stale_msg_id in
      select q.msg_id
      from pgmq.q_getstudy_pdf_index q
      where (q.message ->> 'storage_object_id') = old.id::text
        and (q.message ->> 'storage_version') is not distinct from old.version
      for update skip locked
    loop
      perform pgmq.delete('getstudy_pdf_index', stale_msg_id);
      delete from document_internal.active_index_leases where job_id = stale_msg_id;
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
      delete from document_internal.active_index_leases where job_id = stale_msg_id;
    end loop;
    return null;
  end if;

  return null;
end;
$$;

revoke all on function document_internal.cleanup_pdf_index_queue()
  from public, anon, authenticated, service_role;

-- Token-fenced v3 claim RPC (C08, C46 / Fault #11).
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

-- Update legacy claim_pdf_index_job() and claim_pdf_index_job_v2() to ALSO register durable leases
-- (preserving exact return signatures while capping max_lease_expires_at at 900s).
create or replace function public.claim_pdf_index_job()
returns table (job_id bigint, attempt integer, document_id uuid, storage_object_id uuid, storage_version text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job record;
begin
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

-- Internal shared lease-renewal implementation enforcing max_lease_expires_at cap (C46).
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

create or replace function public.renew_pdf_index_job(p_job_id bigint, p_attempt integer)
returns boolean
language sql security definer set search_path = ''
as $$
  select document_internal.renew_pdf_index_lease_impl(p_job_id, p_attempt, null, 180);
$$;

revoke all on function public.renew_pdf_index_job(bigint, integer) from public, anon, authenticated, service_role;
grant execute on function public.renew_pdf_index_job(bigint, integer) to service_role;

create or replace function public.renew_pdf_index_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_extend_seconds integer default 180
) returns boolean
language sql security definer set search_path = ''
as $$
  select case
    when p_lease_token is null then false
    else document_internal.renew_pdf_index_lease_impl(p_job_id, p_attempt, p_lease_token, p_extend_seconds)
  end;
$$;

revoke all on function public.renew_pdf_index_lease(bigint, integer, uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.renew_pdf_index_lease(bigint, integer, uuid, integer) to service_role;

-- Internal shared finish implementation (fences legacy & token callers + releases lease atomically).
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
  v_ok boolean;
begin
  if p_outcome is null or p_outcome not in ('done', 'retry', 'failed') then
    raise exception using errcode = '22023', message = 'Invalid PDF index outcome';
  end if;

  perform 1
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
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

  -- 'retry': keep message invisible until vt expires; keep lease row until reclaimed/expired.
  return true;
end $$;

revoke all on function document_internal.finish_pdf_index_lease_impl(bigint, integer, uuid, text)
  from public, anon, authenticated, service_role;

create or replace function public.finish_pdf_index_job(p_job_id bigint, p_attempt integer, p_outcome text)
returns boolean
language sql security definer set search_path = ''
as $$
  select document_internal.finish_pdf_index_lease_impl(p_job_id, p_attempt, null, p_outcome);
$$;

revoke all on function public.finish_pdf_index_job(bigint, integer, text) from public, anon, authenticated, service_role;
grant execute on function public.finish_pdf_index_job(bigint, integer, text) to service_role;

create or replace function public.finish_pdf_index_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_outcome text
) returns boolean
language sql security definer set search_path = ''
as $$
  select case
    when p_lease_token is null then false
    else document_internal.finish_pdf_index_lease_impl(p_job_id, p_attempt, p_lease_token, p_outcome)
  end;
$$;

revoke all on function public.finish_pdf_index_lease(bigint, integer, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.finish_pdf_index_lease(bigint, integer, uuid, text) to service_role;

-- Fence legacy publish_pdf_index_job + publish_pdf_evidence_job and add token-fenced publish_pdf_evidence_lease.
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

create or replace function public.publish_pdf_index_job(
  p_job_id bigint, p_attempt integer, p_passages jsonb, p_embeddings jsonb default null
)
returns integer
language sql security definer set search_path = ''
as $$
  select document_internal.publish_pdf_index_lease_impl(p_job_id, p_attempt, null, p_passages, p_embeddings);
$$;

revoke all on function public.publish_pdf_index_job(bigint, integer, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_index_job(bigint, integer, jsonb, jsonb) to service_role;

create or replace function document_internal.publish_pdf_evidence_lease_impl(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_passages jsonb,
  p_embeddings jsonb,
  p_source_sha256 text,
  p_pages jsonb
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  source jsonb;
  source_owner uuid;
  source_mime text;
  indexed_count integer;
begin
  if jsonb_typeof(p_pages) is distinct from 'array'
    or p_source_sha256 is null or p_source_sha256 !~ '^[0-9a-f]{64}$'
  then
    raise exception using errcode = '22023', message = 'Invalid page evidence';
  end if;
  if jsonb_array_length(p_pages) not between 1 and 500 or octet_length(p_pages::text) > 2000000 then
    raise exception using errcode = '22023', message = 'Page evidence exceeds indexing bounds';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_pages) with ordinality as item(value, position)
    cross join lateral jsonb_to_record(item.value)
      as p(page integer, width double precision, height double precision, rotation integer, regions jsonb)
    where jsonb_typeof(item.value -> 'page') is distinct from 'number'
       or p.page is distinct from item.position
       or jsonb_typeof(item.value -> 'width') is distinct from 'number'
       or jsonb_typeof(item.value -> 'height') is distinct from 'number'
       or jsonb_typeof(item.value -> 'rotation') is distinct from 'number'
       or p.width is null or p.width not between 0.01 and 100000
       or p.height is null or p.height not between 0.01 and 100000
       or p.rotation is null or p.rotation not in (0, 90, 180, 270)
       or jsonb_typeof(p.regions) is distinct from 'array'
  ) then
    raise exception using errcode = '22023', message = 'Invalid page geometry';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_passages) as p(page_number integer)
    where p.page_number is null or p.page_number not between 1 and jsonb_array_length(p_pages)
  ) then
    raise exception using errcode = '22023', message = 'Passage page is missing from the manifest';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_pages) p
    where jsonb_array_length(p -> 'regions') > 128
  ) or exists (
    select 1 from jsonb_array_elements(p_pages) p
    cross join lateral jsonb_array_elements(p -> 'regions') as item(value)
    cross join lateral jsonb_to_record(item.value)
      as r(kind text, x0 double precision, y0 double precision, x1 double precision, y1 double precision)
    where r.kind is null or r.kind not in ('text', 'heading', 'theorem', 'exercise', 'equation', 'graph', 'figure', 'table')
       or jsonb_typeof(item.value -> 'x0') is distinct from 'number'
       or jsonb_typeof(item.value -> 'y0') is distinct from 'number'
       or jsonb_typeof(item.value -> 'x1') is distinct from 'number'
       or jsonb_typeof(item.value -> 'y1') is distinct from 'number'
       or r.x0 is null or r.y0 is null or r.x1 is null or r.y1 is null
       or r.x0 < 0 or r.y0 < 0 or r.x1 > 1 or r.y1 > 1 or r.x0 >= r.x1 or r.y0 >= r.y1
  ) then
    raise exception using errcode = '22023', message = 'Invalid page region';
  end if;

  select q.message into source from pgmq.q_getstudy_pdf_index q where q.msg_id = p_job_id;
  indexed_count := document_internal.publish_pdf_index_lease_impl(
    p_job_id, p_attempt, p_lease_token, p_passages, p_embeddings
  );
  if indexed_count is null then
    return null;
  end if;

  select d.owner_id, o.metadata ->> 'mimetype' into source_owner, source_mime
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
  where d.id = (source ->> 'document_id')::uuid and o.id = (source ->> 'storage_object_id')::uuid
    and o.version is not distinct from (source ->> 'storage_version')
  for share of o;
  if not found then
    raise exception using errcode = '22023', message = 'Document source changed or is unavailable';
  end if;
  if source_mime is distinct from 'application/pdf' and jsonb_array_length(p_pages) <> 1 then
    raise exception using errcode = '22023', message = 'Image evidence must have exactly one page';
  end if;

  insert into document_internal.page_evidence (
    document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
  ) values (
    (source ->> 'document_id')::uuid, source_owner, (source ->> 'storage_object_id')::uuid,
    source ->> 'storage_version', p_source_sha256, p_pages
  )
  on conflict (document_id) do update set
    owner_id = excluded.owner_id, storage_object_id = excluded.storage_object_id,
    storage_version = excluded.storage_version, source_sha256 = excluded.source_sha256, pages = excluded.pages;
  return indexed_count;
end $$;

revoke all on function document_internal.publish_pdf_evidence_lease_impl(bigint, integer, uuid, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.publish_pdf_evidence_job(
  p_job_id bigint, p_attempt integer, p_passages jsonb, p_embeddings jsonb,
  p_source_sha256 text, p_pages jsonb
) returns integer
language sql security definer set search_path = ''
as $$
  select document_internal.publish_pdf_evidence_lease_impl(
    p_job_id, p_attempt, null, p_passages, p_embeddings, p_source_sha256, p_pages
  );
$$;

revoke all on function public.publish_pdf_evidence_job(bigint, integer, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_evidence_job(bigint, integer, jsonb, jsonb, text, jsonb) to service_role;

create or replace function public.publish_pdf_evidence_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_passages jsonb,
  p_embeddings jsonb,
  p_source_sha256 text,
  p_pages jsonb
) returns integer
language sql security definer set search_path = ''
as $$
  select case
    when p_lease_token is null then null
    else document_internal.publish_pdf_evidence_lease_impl(
      p_job_id, p_attempt, p_lease_token, p_passages, p_embeddings, p_source_sha256, p_pages
    )
  end;
$$;

revoke all on function public.publish_pdf_evidence_lease(bigint, integer, uuid, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_evidence_lease(bigint, integer, uuid, jsonb, jsonb, text, jsonb) to service_role;

-- Fence staged batch RPCs against active_index_leases too (C46).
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
  v_passage_bytes integer;
  v_embedding_bytes integer := 0;
  v_count integer;
begin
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

  perform 1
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

create or replace function document_internal.stage_pdf_index_batch(
  p_job_id bigint,
  p_attempt integer,
  p_batch_index integer,
  p_passages jsonb,
  p_embeddings jsonb default null
) returns integer
language sql security definer set search_path = ''
as $$
  select document_internal.stage_pdf_index_batch_impl(p_job_id, p_attempt, null, p_batch_index, p_passages, p_embeddings);
$$;

revoke all on function document_internal.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function document_internal.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb) to service_role;

create or replace function public.stage_pdf_index_batch_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_batch_index integer,
  p_passages jsonb,
  p_embeddings jsonb default null
) returns integer
language sql security definer set search_path = ''
as $$
  select case
    when p_lease_token is null then null
    else document_internal.stage_pdf_index_batch_impl(p_job_id, p_attempt, p_lease_token, p_batch_index, p_passages, p_embeddings)
  end;
$$;

revoke all on function public.stage_pdf_index_batch_lease(bigint, integer, uuid, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.stage_pdf_index_batch_lease(bigint, integer, uuid, integer, jsonb, jsonb) to service_role;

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
  if p_lease_token is null then
    return null;
  end if;
  -- Canonical lock order: pgmq.q_getstudy_pdf_index BEFORE document_internal.active_index_leases (prevents AB-BA deadlock).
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

-- Fence legacy public.commit_staged_pdf_evidence_job wrapper so legacy callers cannot commit over a v3 token lease.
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
  -- Canonical lock order: pgmq.q_getstudy_pdf_index BEFORE document_internal.active_index_leases (prevents AB-BA deadlock).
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

-- Prevent service_role from bypassing the active_index_leases fence by calling the internal helper directly.
revoke all on function document_internal.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  from public, anon, authenticated, service_role;
