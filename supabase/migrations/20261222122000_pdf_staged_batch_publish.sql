-- Stage 2.3: Atomic Set-Based Staged PDF Batch Publishing.
-- Bypasses the 2 MB p_passages and 8 MB p_embeddings single-RPC JSON limits for large PDFs
-- while preserving PGMQ lease fencing, retry embedding retention, and page_evidence validation.

create table if not exists document_internal.staged_pdf_batches (
  job_id bigint not null,
  attempt integer not null check (attempt between 1 and 3),
  batch_index integer not null check (batch_index >= 0 and batch_index < 256),
  passages jsonb not null,
  embeddings jsonb,
  created_at timestamptz not null default now(),
  primary key (job_id, attempt, batch_index)
);
create index if not exists staged_pdf_batches_created_idx
  on document_internal.staged_pdf_batches (created_at);
alter table document_internal.staged_pdf_batches enable row level security;
alter table document_internal.staged_pdf_batches force row level security;
revoke all on document_internal.staged_pdf_batches from public, anon, authenticated, service_role;

grant usage on schema document_internal to service_role;

create or replace function document_internal.stage_pdf_index_batch(
  p_job_id bigint,
  p_attempt integer,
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
revoke all on function document_internal.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function document_internal.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb)
  to service_role;

create or replace function public.stage_pdf_index_batch(
  p_job_id bigint,
  p_attempt integer,
  p_batch_index integer,
  p_passages jsonb,
  p_embeddings jsonb default null
) returns integer
language sql
security invoker
set search_path = ''
as $$
  select document_internal.stage_pdf_index_batch(p_job_id, p_attempt, p_batch_index, p_passages, p_embeddings);
$$;
revoke all on function public.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.stage_pdf_index_batch(bigint, integer, integer, jsonb, jsonb)
  to service_role;

create or replace function document_internal.commit_staged_pdf_evidence_job(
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
  v_source jsonb;
  v_doc_id uuid;
  v_storage_obj_id uuid;
  v_storage_version text;
  v_owner uuid;
  v_mime text;
  v_batch_count integer;
  v_min_idx integer;
  v_max_idx integer;
  v_with_emb integer;
  v_total_passages integer;
  v_inserted_count integer;
  v_has_evidence boolean := false;
  v_previous public.document_pdf_passages[];
begin
  if p_job_id is null or p_attempt is null or p_attempt not between 1 and 3 then
    raise exception using errcode = '22023', message = 'Invalid staged job coordinates';
  end if;

  if (p_source_sha256 is null) <> (p_pages is null) then
    raise exception using errcode = '22023', message = 'Source sha256 and pages must both be provided or both omitted';
  end if;
  v_has_evidence := (p_source_sha256 is not null and p_pages is not null);

  if v_has_evidence then
    if jsonb_typeof(p_pages) is distinct from 'array' or p_source_sha256 !~ '^[0-9a-f]{64}$' then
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
  end if;

  -- Fence the PGMQ lease first
  select q.message into v_source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for update;
  if not found then
    return null;
  end if;

  -- Validate staged batches: non-empty, contiguous 0..N-1, consistent embeddings presence
  select
    count(*)::int,
    min(batch_index),
    max(batch_index),
    count(*) filter (where embeddings is not null)::int,
    coalesce(sum(jsonb_array_length(passages)), 0)::int
    into v_batch_count, v_min_idx, v_max_idx, v_with_emb, v_total_passages
    from document_internal.staged_pdf_batches
   where job_id = p_job_id and attempt = p_attempt;

  if v_batch_count = 0 or v_min_idx <> 0 or v_max_idx <> v_batch_count - 1 then
    raise exception using errcode = '22023', message = 'Staged batches are missing or non-contiguous';
  end if;
  if v_with_emb not in (0, v_batch_count) then
    raise exception using errcode = '22023', message = 'Inconsistent embedding presence across staged batches';
  end if;
  if v_total_passages not between 1 and 1000 then
    raise exception using errcode = '22023', message = 'Staged passages exceed indexing bounds';
  end if;

  v_doc_id := (v_source ->> 'document_id')::uuid;
  v_storage_obj_id := (v_source ->> 'storage_object_id')::uuid;
  v_storage_version := v_source ->> 'storage_version';

  select d.owner_id, o.metadata ->> 'mimetype'
    into v_owner, v_mime
    from public.documents d
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
   where d.id = v_doc_id
     and o.id = v_storage_obj_id
     and o.version is not distinct from v_storage_version
   for no key update of d
   for share of o;
  if not found then
    raise exception using errcode = '22023', message = 'Document source changed or is unavailable';
  end if;

  if v_has_evidence then
    if v_mime is distinct from 'application/pdf' and jsonb_array_length(p_pages) <> 1 then
      raise exception using errcode = '22023', message = 'Image evidence must have exactly one page';
    end if;
    if exists (
      select 1
        from document_internal.staged_pdf_batches b
        cross join lateral jsonb_to_recordset(b.passages) as p(page_number integer)
       where b.job_id = p_job_id and b.attempt = p_attempt
         and (p.page_number is null or p.page_number not between 1 and jsonb_array_length(p_pages))
    ) then
      raise exception using errcode = '22023', message = 'Passage page is missing from the manifest';
    end if;
  end if;

  -- Preserve previous vectors from this exact storage version when committing text-only retries
  with removed as (
    delete from public.document_pdf_passages p
     where p.owner_id = v_owner and p.document_id = v_doc_id
     returning p as passage_row
  )
  select array_agg(r.passage_row) into v_previous
    from removed r
   where (r.passage_row).storage_object_id = v_storage_obj_id
     and (r.passage_row).storage_version is not distinct from v_storage_version
     and (r.passage_row).embedding is not null;

  if v_with_emb = 0 then
    insert into public.document_pdf_passages (
      owner_id, document_id, storage_object_id, storage_version,
      page_number, passage_number, passage, extraction_method, embedding
    )
    select
      v_owner, v_doc_id, v_storage_obj_id, v_storage_version,
      item.page_number, item.passage_number, item.passage,
      coalesce(item.extraction_method, 'embedded_text'),
      prev.embedding
      from document_internal.staged_pdf_batches b
      cross join lateral jsonb_to_recordset(b.passages)
        as item(page_number integer, passage_number integer, passage text, extraction_method text)
      left join unnest(v_previous) prev
        on prev.page_number = item.page_number
       and prev.passage_number = item.passage_number
       and prev.passage = item.passage
       and prev.extraction_method = coalesce(item.extraction_method, 'embedded_text')
     where b.job_id = p_job_id and b.attempt = p_attempt;
  else
    insert into public.document_pdf_passages (
      owner_id, document_id, storage_object_id, storage_version,
      page_number, passage_number, passage, extraction_method, embedding
    )
    select
      v_owner, v_doc_id, v_storage_obj_id, v_storage_version,
      (p_el.value ->> 'page_number')::integer,
      (p_el.value ->> 'passage_number')::integer,
      p_el.value ->> 'passage',
      coalesce(p_el.value ->> 'extraction_method', 'embedded_text'),
      e_el.value::text::extensions.vector(384)
      from document_internal.staged_pdf_batches b
      cross join lateral jsonb_array_elements(b.passages) with ordinality p_el(value, pos)
      join lateral jsonb_array_elements(b.embeddings) with ordinality e_el(value, pos)
        on e_el.pos = p_el.pos
     where b.job_id = p_job_id and b.attempt = p_attempt
       and jsonb_typeof(e_el.value) = 'array';
  end if;

  get diagnostics v_inserted_count = row_count;
  if v_inserted_count <> v_total_passages then
    raise exception using errcode = '22023', message = 'Every staged passage requires a valid row and embedding';
  end if;

  if v_has_evidence then
    insert into document_internal.page_evidence (
      document_id, owner_id, storage_object_id, storage_version, source_sha256, pages
    ) values (
      v_doc_id, v_owner, v_storage_obj_id, v_storage_version, p_source_sha256, p_pages
    )
    on conflict (document_id) do update set
      owner_id = excluded.owner_id,
      storage_object_id = excluded.storage_object_id,
      storage_version = excluded.storage_version,
      source_sha256 = excluded.source_sha256,
      pages = excluded.pages;
  end if;

  delete from document_internal.staged_pdf_batches
   where job_id = p_job_id and attempt = p_attempt;

  perform pgmq.delete('getstudy_pdf_index', p_job_id);
  return v_inserted_count;
end $$;
revoke all on function document_internal.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function document_internal.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  to service_role;

create or replace function public.commit_staged_pdf_evidence_job(
  p_job_id bigint,
  p_attempt integer,
  p_source_sha256 text default null,
  p_pages jsonb default null
) returns integer
language sql
security invoker
set search_path = ''
as $$
  select document_internal.commit_staged_pdf_evidence_job(p_job_id, p_attempt, p_source_sha256, p_pages);
$$;
revoke all on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  to service_role;
