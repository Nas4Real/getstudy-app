-- PR B (Phase 2): Per-Owner Incremental Page OCR & Embedding Reuse (Default-Off Worker Feature).
--
-- Security, correctness, and operational invariants:
--   1. Separates three artifact classes:
--        - OCR text (`document_internal.owner_ocr_artifacts`): keyed by exact rendered OCR PNG input SHA-256
--          and `ocr_config_key` (explicitly supports empty scanned pages via `is_empty = true`).
--        - Passage embeddings (`document_internal.owner_embedding_artifacts`): keyed by exact UTF-8 passage
--          SHA-256 and `embedding_config_key` (separate invalidation from OCR).
--        - Destination page geometry & citations: ALWAYS generated freshly from the destination PDF; never reused.
--   2. Exact artifact-generation provenance: `document_internal.page_evidence.artifact_generation` rotates
--      on every publication (both v1 legacy and v2), binding reuse candidates to the exact published generation.
--   3. Lease-derived worker lookup RPCs (`lookup_pdf_ocr_reuse_lease`, `lookup_pdf_embedding_reuse_lease`):
--      NEVER accept `p_owner_id`; derive owner & destination strictly from the verified active lease,
--      enforce `is_pdf_ingestion_enabled()` and `course_ai.workspace_visible`, return <= 1 candidate per hash,
--      and strictly bound serialized response bytes.
--   4. Explicitly versioned atomic publication RPCs (`publish_pdf_evidence_lease_v2`,
--      `commit_staged_pdf_evidence_lease_v2` — zero overloaded PostgreSQL function signatures):
--      validate every reused `(source_document_id, source_artifact_generation)` inside the atomic transaction.
--      On invalidated source reuse, return typed `{"status": "reuse_invalidated", ...}` WITHOUT publishing,
--      acknowledging the queue job, or releasing the lease, so the worker performs fresh extraction outside DB locks.
--   5. Legacy-worker cache invalidation: legacy v1 publication/replace RPCs and storage object delete/replace
--      triggers purge stale reuse artifacts and rotate `artifact_generation`.

alter table document_internal.page_evidence
  add column if not exists artifact_generation uuid not null default gen_random_uuid();

create table if not exists document_internal.owner_ocr_artifacts (
  owner_id uuid not null,
  document_id uuid not null references public.documents(id) on delete cascade,
  storage_object_id uuid not null,
  storage_version text,
  artifact_generation uuid not null,
  page_number integer not null check (page_number between 1 and 500),
  ocr_config_key text not null
    check (char_length(ocr_config_key) between 1 and 256 and ocr_config_key !~ '[\x00-\x1f\x7f]'),
  ocr_input_sha256 text not null
    check (ocr_input_sha256 ~ '^[0-9a-f]{64}$'),
  is_empty boolean not null default false,
  ocr_text text not null
    check (
      char_length(ocr_text) <= 100000
      and ((is_empty and ocr_text = '') or (not is_empty and char_length(btrim(ocr_text)) > 0))
    ),
  created_at timestamptz not null default clock_timestamp(),
  primary key (document_id, page_number)
);

create index if not exists owner_ocr_artifacts_lookup_idx
  on document_internal.owner_ocr_artifacts (owner_id, ocr_config_key, ocr_input_sha256, created_at desc);

create index if not exists owner_ocr_artifacts_storage_idx
  on document_internal.owner_ocr_artifacts (storage_object_id, storage_version);

alter table document_internal.owner_ocr_artifacts enable row level security;
alter table document_internal.owner_ocr_artifacts force row level security;
revoke all on table document_internal.owner_ocr_artifacts
  from public, anon, authenticated, service_role;

create table if not exists document_internal.owner_embedding_artifacts (
  owner_id uuid not null,
  document_id uuid not null references public.documents(id) on delete cascade,
  storage_object_id uuid not null,
  storage_version text,
  artifact_generation uuid not null,
  embedding_config_key text not null
    check (char_length(embedding_config_key) between 1 and 256 and embedding_config_key !~ '[\x00-\x1f\x7f]'),
  passage_sha256 text not null
    check (passage_sha256 ~ '^[0-9a-f]{64}$'),
  embedding extensions.vector(384) not null
    check (extensions.vector_norm(embedding) between 0.95 and 1.05),
  created_at timestamptz not null default clock_timestamp(),
  primary key (document_id, embedding_config_key, passage_sha256)
);

create index if not exists owner_embedding_artifacts_lookup_idx
  on document_internal.owner_embedding_artifacts (owner_id, embedding_config_key, passage_sha256, created_at desc);

create index if not exists owner_embedding_artifacts_storage_idx
  on document_internal.owner_embedding_artifacts (storage_object_id, storage_version);

alter table document_internal.owner_embedding_artifacts enable row level security;
alter table document_internal.owner_embedding_artifacts force row level security;
revoke all on table document_internal.owner_embedding_artifacts
  from public, anon, authenticated, service_role;

-- Internal helper: purge cached OCR & embedding reuse artifacts for a single document.
create or replace function document_internal.invalidate_document_reuse_artifacts(p_document_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from document_internal.owner_ocr_artifacts where document_id = p_document_id;
  delete from document_internal.owner_embedding_artifacts where document_id = p_document_id;
end;
$$;

revoke all on function document_internal.invalidate_document_reuse_artifacts(uuid)
  from public, anon, authenticated, service_role;

-- Update storage/document cleanup trigger (rebased on 20261227121000 Q08) to purge staged_pdf_batches,
-- active_index_leases, and reuse artifacts immediately on storage deletion/version replacement or document delete.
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

    delete from document_internal.owner_ocr_artifacts
     where storage_object_id = old.id
       and storage_version is not distinct from old.version;
    delete from document_internal.owner_embedding_artifacts
     where storage_object_id = old.id
       and storage_version is not distinct from old.version;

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
    perform document_internal.invalidate_document_reuse_artifacts(old.id);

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

-- Legacy-worker cache invalidation: any direct or legacy replace_document_pdf_passages call purges reuse artifacts
-- and rotates page_evidence.artifact_generation so concurrent v2 workers observe stale provenance immediately.
create or replace function public.replace_document_pdf_passages(
  p_document_id uuid,
  p_storage_object_id uuid,
  p_storage_version text,
  p_passages jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  document_owner uuid;
  previous_passages public.document_pdf_passages[];
  inserted_count integer;
begin
  if jsonb_typeof(p_passages) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Expected an array of document passages';
  end if;
  if jsonb_array_length(p_passages) not between 1 and 1000 or octet_length(p_passages::text) > 2000000 then
    raise exception using errcode = '22023', message = 'Document passages exceed indexing bounds';
  end if;

  select d.owner_id into document_owner from public.documents d
  where d.id = p_document_id for no key update;

  if document_owner is null or not exists (
    select 1 from public.get_document_index_source(p_document_id) s
    where s.storage_object_id = p_storage_object_id and s.storage_version is not distinct from p_storage_version
  ) then
    raise exception using errcode = '22023', message = 'Document source changed or is unavailable';
  end if;

  -- Invalidate stale reuse artifacts and rotate page_evidence.artifact_generation (v2 re-upserts v_new_gen after).
  perform document_internal.invalidate_document_reuse_artifacts(p_document_id);
  update document_internal.page_evidence
     set artifact_generation = gen_random_uuid()
   where document_id = p_document_id;

  -- Retain the vectors from this version while replacing the passage set atomically.
  with removed as (
    delete from public.document_pdf_passages p
    where p.owner_id = document_owner and p.document_id = p_document_id
    returning p as passage_row
  )
  select array_agg(r.passage_row) into previous_passages
  from removed r
  where (r.passage_row).storage_object_id = p_storage_object_id
    and (r.passage_row).storage_version is not distinct from p_storage_version
    and (r.passage_row).embedding is not null;

  insert into public.document_pdf_passages (
    owner_id, document_id, storage_object_id, storage_version, page_number, passage_number, passage, extraction_method, embedding
  )
  select document_owner, p_document_id, p_storage_object_id, p_storage_version,
    item.page_number, item.passage_number, item.passage, coalesce(item.extraction_method, 'embedded_text'), previous.embedding
  from jsonb_to_recordset(p_passages)
    as item(page_number integer, passage_number integer, passage text, extraction_method text)
  left join unnest(previous_passages) previous
    on previous.page_number = item.page_number and previous.passage_number = item.passage_number
    and previous.passage = item.passage
    and previous.extraction_method = coalesce(item.extraction_method, 'embedded_text');

  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;

revoke all on function public.replace_document_pdf_passages(uuid, uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.replace_document_pdf_passages(uuid, uuid, text, jsonb) to service_role;

-- Legacy v1 evidence publisher rotates artifact_generation and clears stale reuse artifacts.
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
    document_id, owner_id, storage_object_id, storage_version, source_sha256, pages, artifact_generation
  ) values (
    (source ->> 'document_id')::uuid, source_owner, (source ->> 'storage_object_id')::uuid,
    source ->> 'storage_version', p_source_sha256, p_pages, gen_random_uuid()
  )
  on conflict (document_id) do update set
    owner_id = excluded.owner_id,
    storage_object_id = excluded.storage_object_id,
    storage_version = excluded.storage_version,
    source_sha256 = excluded.source_sha256,
    pages = excluded.pages,
    artifact_generation = gen_random_uuid();

  perform document_internal.invalidate_document_reuse_artifacts((source ->> 'document_id')::uuid);
  return indexed_count;
end $$;

revoke all on function document_internal.publish_pdf_evidence_lease_impl(bigint, integer, uuid, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated, service_role;

-- Trigger on page_evidence ensures legacy staged commits (commit_staged_pdf_evidence_job) ALSO rotate
-- artifact_generation and purge any obsolete reuse artifacts belonging to an older generation.
create or replace function document_internal.rotate_page_evidence_generation_tg()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.artifact_generation is not distinct from old.artifact_generation then
    new.artifact_generation := gen_random_uuid();
  end if;
  if new.artifact_generation is null then
    new.artifact_generation := gen_random_uuid();
  end if;
  return new;
end;
$$;

revoke all on function document_internal.rotate_page_evidence_generation_tg()
  from public, anon, authenticated, service_role;

drop trigger if exists page_evidence_rotate_generation_trg on document_internal.page_evidence;
create trigger page_evidence_rotate_generation_trg
  before insert or update on document_internal.page_evidence
  for each row execute function document_internal.rotate_page_evidence_generation_tg();

create or replace function document_internal.prune_stale_reuse_on_evidence_change_tg()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from document_internal.owner_ocr_artifacts
   where document_id = new.document_id
     and artifact_generation is distinct from new.artifact_generation;
  delete from document_internal.owner_embedding_artifacts
   where document_id = new.document_id
     and artifact_generation is distinct from new.artifact_generation;
  return null;
end;
$$;

revoke all on function document_internal.prune_stale_reuse_on_evidence_change_tg()
  from public, anon, authenticated, service_role;

drop trigger if exists page_evidence_prune_stale_reuse_trg on document_internal.page_evidence;
create trigger page_evidence_prune_stale_reuse_trg
  after insert or update on document_internal.page_evidence
  for each row execute function document_internal.prune_stale_reuse_on_evidence_change_tg();

-- Ensure legacy v1 staged-commit wrappers ALWAYS enforce Boundary 6 kill switch (course_ai.work_enabled(true)),
-- invalidate reuse caches, and rotate artifact_generation even if a legacy caller omits p_source_sha256/p_pages.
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
  v_doc_id uuid;
  v_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;
  if p_lease_token is null then
    return null;
  end if;
  select (q.message ->> 'document_id')::uuid into v_doc_id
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
    perform document_internal.invalidate_document_reuse_artifacts(v_doc_id);
    if p_pages is null then
      update document_internal.page_evidence
         set artifact_generation = gen_random_uuid()
       where document_id = v_doc_id;
    end if;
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
  v_doc_id uuid;
  v_count integer;
begin
  if not course_ai.work_enabled(true) then
    return null;
  end if;
  select (q.message ->> 'document_id')::uuid into v_doc_id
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
    perform document_internal.invalidate_document_reuse_artifacts(v_doc_id);
    if p_pages is null then
      update document_internal.page_evidence
         set artifact_generation = gen_random_uuid()
       where document_id = v_doc_id;
    end if;
    perform document_internal.release_index_lease(p_job_id);
  end if;
  return v_count;
end $$;

revoke all on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.commit_staged_pdf_evidence_job(bigint, integer, text, jsonb) to service_role;

-- Internal helper: derive owner & live destination strictly from an active token-fenced lease.
create or replace function document_internal.resolve_active_reuse_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid
)
returns table (
  owner_id uuid,
  document_id uuid,
  storage_object_id uuid,
  storage_version text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source jsonb;
  v_doc_id uuid;
  v_obj_id uuid;
  v_obj_ver text;
  v_owner uuid;
begin
  if p_job_id is null or p_attempt is null or p_attempt not between 1 and 3 or p_lease_token is null then
    return;
  end if;
  if not public.is_pdf_ingestion_enabled() then
    return;
  end if;

  select q.message into v_source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for share;
  if not found then
    return;
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return;
  end if;

  v_doc_id := (v_source ->> 'document_id')::uuid;
  v_obj_id := (v_source ->> 'storage_object_id')::uuid;
  v_obj_ver := v_source ->> 'storage_version';

  select d.owner_id into v_owner
    from public.documents d
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
     and o.id = v_obj_id
     and o.version is not distinct from v_obj_ver
   where d.id = v_doc_id
     and course_ai.workspace_visible(d.storage_path);
  if not found then
    return;
  end if;

  -- Confirm active lease row matches derived owner & destination coordinates.
  if not exists (
    select 1 from document_internal.active_index_leases l
     where l.job_id = p_job_id
       and l.attempt = p_attempt
       and l.lease_token = p_lease_token
       and l.owner_id = v_owner
       and l.document_id = v_doc_id
       and l.storage_object_id = v_obj_id
       and l.storage_version is not distinct from v_obj_ver
  ) then
    return;
  end if;

  return query select v_owner, v_doc_id, v_obj_id, v_obj_ver;
end;
$$;

revoke all on function document_internal.resolve_active_reuse_lease(bigint, integer, uuid)
  from public, anon, authenticated, service_role;

-- Lease-derived, byte-bounded OCR reuse lookup (zero p_owner_id parameter).
create or replace function public.lookup_pdf_ocr_reuse_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_ocr_config_key text,
  p_ocr_input_sha256s text[],
  p_max_response_bytes integer default 524288
)
returns table (
  ocr_input_sha256 text,
  ocr_text text,
  is_empty boolean,
  source_document_id uuid,
  source_artifact_generation uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx record;
  v_max_bytes integer := least(greatest(coalesce(p_max_response_bytes, 524288), 4096), 1048576);
begin
  if p_ocr_config_key is null or char_length(p_ocr_config_key) not between 1 and 256
     or p_ocr_config_key ~ '[\x00-\x1f\x7f]' then
    raise exception using errcode = '22023', message = 'Invalid ocr_config_key';
  end if;
  if p_ocr_input_sha256s is null or cardinality(p_ocr_input_sha256s) = 0 then
    return;
  end if;
  if cardinality(p_ocr_input_sha256s) > 100 then
    raise exception using errcode = '22023', message = 'At most 100 OCR fingerprints per lookup';
  end if;

  select * into v_ctx from document_internal.resolve_active_reuse_lease(p_job_id, p_attempt, p_lease_token);
  if not found then
    return;
  end if;

  return query
  with requested as (
    select distinct lower(btrim(h)) as sha
    from unnest(p_ocr_input_sha256s) as t(h)
    where h is not null and lower(btrim(h)) ~ '^[0-9a-f]{64}$'
  ),
  best_per_hash as (
    select distinct on (a.ocr_input_sha256)
      a.ocr_input_sha256,
      a.ocr_text,
      a.is_empty,
      a.document_id as source_document_id,
      a.artifact_generation as source_artifact_generation
    from requested r
    join document_internal.owner_ocr_artifacts a
      on a.owner_id = v_ctx.owner_id
     and a.ocr_config_key = p_ocr_config_key
     and a.ocr_input_sha256 = r.sha
     and a.document_id <> v_ctx.document_id
    join document_internal.page_evidence e
      on e.document_id = a.document_id
     and e.owner_id = v_ctx.owner_id
     and e.artifact_generation = a.artifact_generation
     and e.storage_object_id = a.storage_object_id
     and e.storage_version is not distinct from a.storage_version
    join public.documents d
      on d.id = a.document_id
     and d.owner_id = v_ctx.owner_id
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
     and o.id = a.storage_object_id
     and o.version is not distinct from a.storage_version
    where course_ai.workspace_visible(d.storage_path)
    order by a.ocr_input_sha256, a.created_at desc
  ),
  budgeted as (
    select
      b.*,
      sum(octet_length(b.ocr_text) + 256) over (order by b.ocr_input_sha256) as cum_bytes
    from best_per_hash b
  )
  select
    budgeted.ocr_input_sha256,
    budgeted.ocr_text,
    budgeted.is_empty,
    budgeted.source_document_id,
    budgeted.source_artifact_generation
  from budgeted
  where budgeted.cum_bytes <= v_max_bytes
  order by budgeted.ocr_input_sha256;
end;
$$;

revoke all on function public.lookup_pdf_ocr_reuse_lease(bigint, integer, uuid, text, text[], integer)
  from public, anon, authenticated, service_role;
grant execute on function public.lookup_pdf_ocr_reuse_lease(bigint, integer, uuid, text, text[], integer) to service_role;

-- Lease-derived, byte-bounded embedding reuse lookup (zero p_owner_id parameter).
create or replace function public.lookup_pdf_embedding_reuse_lease(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_embedding_config_key text,
  p_passage_sha256s text[],
  p_max_response_bytes integer default 1048576
)
returns table (
  passage_sha256 text,
  embedding_json text,
  source_document_id uuid,
  source_artifact_generation uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx record;
  v_max_bytes integer := least(greatest(coalesce(p_max_response_bytes, 1048576), 8192), 2097152);
begin
  if p_embedding_config_key is null or char_length(p_embedding_config_key) not between 1 and 256
     or p_embedding_config_key ~ '[\x00-\x1f\x7f]' then
    raise exception using errcode = '22023', message = 'Invalid embedding_config_key';
  end if;
  if p_passage_sha256s is null or cardinality(p_passage_sha256s) = 0 then
    return;
  end if;
  if cardinality(p_passage_sha256s) > 150 then
    raise exception using errcode = '22023', message = 'At most 150 passage hashes per lookup';
  end if;

  select * into v_ctx from document_internal.resolve_active_reuse_lease(p_job_id, p_attempt, p_lease_token);
  if not found then
    return;
  end if;

  return query
  with requested as (
    select distinct lower(btrim(h)) as sha
    from unnest(p_passage_sha256s) as t(h)
    where h is not null and lower(btrim(h)) ~ '^[0-9a-f]{64}$'
  ),
  best_per_hash as (
    select distinct on (a.passage_sha256)
      a.passage_sha256,
      a.embedding::text as embedding_json,
      a.document_id as source_document_id,
      a.artifact_generation as source_artifact_generation
    from requested r
    join document_internal.owner_embedding_artifacts a
      on a.owner_id = v_ctx.owner_id
     and a.embedding_config_key = p_embedding_config_key
     and a.passage_sha256 = r.sha
     and a.document_id <> v_ctx.document_id
    join document_internal.page_evidence e
      on e.document_id = a.document_id
     and e.owner_id = v_ctx.owner_id
     and e.artifact_generation = a.artifact_generation
     and e.storage_object_id = a.storage_object_id
     and e.storage_version is not distinct from a.storage_version
    join public.documents d
      on d.id = a.document_id
     and d.owner_id = v_ctx.owner_id
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
     and o.id = a.storage_object_id
     and o.version is not distinct from a.storage_version
    where course_ai.workspace_visible(d.storage_path)
    order by a.passage_sha256, a.created_at desc
  ),
  budgeted as (
    select
      b.*,
      sum(octet_length(b.embedding_json) + 256) over (order by b.passage_sha256) as cum_bytes
    from best_per_hash b
  )
  select
    budgeted.passage_sha256,
    budgeted.embedding_json,
    budgeted.source_document_id,
    budgeted.source_artifact_generation
  from budgeted
  where budgeted.cum_bytes <= v_max_bytes
  order by budgeted.passage_sha256;
end;
$$;

revoke all on function public.lookup_pdf_embedding_reuse_lease(bigint, integer, uuid, text, text[], integer)
  from public, anon, authenticated, service_role;
grant execute on function public.lookup_pdf_embedding_reuse_lease(bigint, integer, uuid, text, text[], integer) to service_role;

-- Internal helper: validate exact `(source_document_id, source_artifact_generation)` provenance in canonical
-- normalized `uuid` order across `{p_dest_document_id} U source_document_ids` (acquiring FOR UPDATE on
-- destination `page_evidence` and FOR SHARE on source `page_evidence` in one unified UUID order to eliminate
-- symmetric AB-BA deadlocks when two documents concurrently reuse from each other).
create or replace function document_internal.find_invalidated_reuse_sources(
  p_owner_id uuid,
  p_dest_document_id uuid,
  p_reused_sources jsonb
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rec record;
  v_invalid uuid[] := '{}'::uuid[];
begin
  if p_reused_sources is null or p_reused_sources = '[]'::jsonb then
    return '{}'::uuid[];
  end if;
  if jsonb_typeof(p_reused_sources) is distinct from 'array'
     or jsonb_array_length(p_reused_sources) > 500 then
    raise exception using errcode = '22023', message = 'Invalid p_reused_sources payload';
  end if;

  -- Validate format of all entries before acquiring any row locks.
  if exists (
    select 1
      from jsonb_array_elements(p_reused_sources) as item(value)
     where jsonb_typeof(item.value) is distinct from 'object'
        or (item.value ->> 'source_document_id') is null
        or (item.value ->> 'source_artifact_generation') is null
        or (item.value ->> 'source_document_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or (item.value ->> 'source_artifact_generation') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception using errcode = '22023', message = 'Malformed reused source provenance entry';
  end if;

  for v_rec in
    with parsed_sources as (
      select distinct
        ((item.value ->> 'source_document_id')::uuid) as doc_id,
        ((item.value ->> 'source_artifact_generation')::uuid) as gen_id,
        false as is_dest
      from jsonb_array_elements(p_reused_sources) as item(value)
    ),
    lock_plan as (
      select p_dest_document_id as doc_id, null::uuid as gen_id, true as is_dest
      union all
      select doc_id, gen_id, is_dest from parsed_sources
    )
    select doc_id, gen_id, is_dest
    from lock_plan
    order by doc_id asc, is_dest desc, gen_id asc nulls first
  loop
    if v_rec.is_dest then
      -- Acquire FOR UPDATE on existing destination page_evidence row in canonical UUID position.
      perform 1
        from document_internal.page_evidence e
       where e.document_id = p_dest_document_id
       for update;
      continue;
    end if;

    if v_rec.doc_id = p_dest_document_id then
      if not (v_rec.doc_id = any(v_invalid)) then
        v_invalid := array_append(v_invalid, v_rec.doc_id);
      end if;
      continue;
    end if;

    perform 1
      from document_internal.page_evidence e
      join public.documents d
        on d.id = e.document_id
       and d.owner_id = p_owner_id
      join storage.objects o
        on o.bucket_id = 'study-documents'
       and o.name = d.storage_path
       and o.id = e.storage_object_id
       and o.version is not distinct from e.storage_version
     where e.document_id = v_rec.doc_id
       and e.owner_id = p_owner_id
       and e.artifact_generation = v_rec.gen_id
       and course_ai.workspace_visible(d.storage_path)
     for share of e, o;

    if not found then
      if not (v_rec.doc_id = any(v_invalid)) then
        v_invalid := array_append(v_invalid, v_rec.doc_id);
      end if;
    end if;
  end loop;

  return v_invalid;
end;
$$;

revoke all on function document_internal.find_invalidated_reuse_sources(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;

-- Internal helper: atomically persist destination OCR & embedding reuse artifacts bound to v_new_generation.
-- Embedding artifacts are derived directly inside Postgres from the just-published `public.document_pdf_passages`
-- rows (zero duplicate 384d vectors over HTTP and guaranteed consistency with published passages).
create or replace function document_internal.store_document_reuse_artifacts(
  p_owner_id uuid,
  p_document_id uuid,
  p_storage_object_id uuid,
  p_storage_version text,
  p_artifact_generation uuid,
  p_ocr_config_key text,
  p_ocr_artifacts jsonb,
  p_embedding_config_key text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform document_internal.invalidate_document_reuse_artifacts(p_document_id);

  if p_ocr_artifacts is not null and p_ocr_artifacts <> '[]'::jsonb then
    if p_ocr_config_key is null or char_length(p_ocr_config_key) not between 1 and 256
       or p_ocr_config_key ~ '[\x00-\x1f\x7f]' then
      raise exception using errcode = '22023', message = 'Invalid ocr_config_key for OCR artifacts';
    end if;
    if jsonb_typeof(p_ocr_artifacts) is distinct from 'array'
       or jsonb_array_length(p_ocr_artifacts) > 500
       or octet_length(p_ocr_artifacts::text) > 4000000 then
      raise exception using errcode = '22023', message = 'OCR artifacts exceed bounds';
    end if;

    insert into document_internal.owner_ocr_artifacts (
      owner_id, document_id, storage_object_id, storage_version, artifact_generation,
      page_number, ocr_config_key, ocr_input_sha256, is_empty, ocr_text
    )
    select
      p_owner_id,
      p_document_id,
      p_storage_object_id,
      p_storage_version,
      p_artifact_generation,
      item.page_number,
      p_ocr_config_key,
      lower(btrim(item.ocr_input_sha256)),
      coalesce(item.is_empty, false),
      coalesce(item.ocr_text, '')
    from jsonb_to_recordset(p_ocr_artifacts) as item(
      page_number integer,
      ocr_input_sha256 text,
      is_empty boolean,
      ocr_text text
    )
    on conflict (document_id, page_number) do update set
      storage_object_id = excluded.storage_object_id,
      storage_version = excluded.storage_version,
      artifact_generation = excluded.artifact_generation,
      ocr_config_key = excluded.ocr_config_key,
      ocr_input_sha256 = excluded.ocr_input_sha256,
      is_empty = excluded.is_empty,
      ocr_text = excluded.ocr_text,
      created_at = clock_timestamp();
  end if;

  if p_embedding_config_key is not null then
    if char_length(p_embedding_config_key) not between 1 and 256
       or p_embedding_config_key ~ '[\x00-\x1f\x7f]' then
      raise exception using errcode = '22023', message = 'Invalid embedding_config_key for embedding artifacts';
    end if;

    insert into document_internal.owner_embedding_artifacts (
      owner_id, document_id, storage_object_id, storage_version, artifact_generation,
      embedding_config_key, passage_sha256, embedding
    )
    select distinct on (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.passage, 'UTF8')), 'hex'))
      p_owner_id,
      p_document_id,
      p_storage_object_id,
      p_storage_version,
      p_artifact_generation,
      p_embedding_config_key,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.passage, 'UTF8')), 'hex'),
      p.embedding
    from public.document_pdf_passages p
    where p.owner_id = p_owner_id
      and p.document_id = p_document_id
      and p.storage_object_id = p_storage_object_id
      and p.storage_version is not distinct from p_storage_version
      and p.embedding is not null
      and extensions.vector_norm(p.embedding) between 0.95 and 1.05
    order by
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.passage, 'UTF8')), 'hex'),
      p.page_number asc,
      p.passage_number asc
    on conflict (document_id, embedding_config_key, passage_sha256) do update set
      storage_object_id = excluded.storage_object_id,
      storage_version = excluded.storage_version,
      artifact_generation = excluded.artifact_generation,
      embedding = excluded.embedding,
      created_at = clock_timestamp();
  end if;
end;
$$;

revoke all on function document_internal.store_document_reuse_artifacts(
  uuid, uuid, uuid, text, uuid, text, jsonb, text
) from public, anon, authenticated, service_role;

-- Explicitly versioned atomic v2 publisher (direct payload):
-- Returns typed jsonb:
--   {"status": "published", "indexed_count": N, "artifact_generation": "..."}
--   {"status": "reuse_invalidated", "invalidated_source_ids": [...], "indexed_count": null}
--   {"status": "lease_lost", "indexed_count": null}
--   {"status": "ingestion_disabled", "indexed_count": null}
create or replace function public.publish_pdf_evidence_lease_v2(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_passages jsonb,
  p_embeddings jsonb,
  p_source_sha256 text,
  p_pages jsonb,
  p_reused_sources jsonb default '[]'::jsonb,
  p_ocr_config_key text default null,
  p_ocr_artifacts jsonb default '[]'::jsonb,
  p_embedding_config_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source jsonb;
  v_doc_id uuid;
  v_obj_id uuid;
  v_obj_ver text;
  v_owner uuid;
  v_mime text;
  v_invalid uuid[];
  v_indexed_count integer;
  v_new_gen uuid := gen_random_uuid();
begin
  if p_lease_token is null or p_job_id is null or p_attempt is null or p_attempt not between 1 and 3 then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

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

  if not public.is_pdf_ingestion_enabled() then
    return jsonb_build_object('status', 'ingestion_disabled', 'indexed_count', null);
  end if;

  -- Canonical lock order: pgmq.q_getstudy_pdf_index -> active_index_leases -> dest storage.objects -> source page_evidence/objects.
  select q.message into v_source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for update;
  if not found then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

  v_doc_id := (v_source ->> 'document_id')::uuid;
  v_obj_id := (v_source ->> 'storage_object_id')::uuid;
  v_obj_ver := v_source ->> 'storage_version';

  select d.owner_id, o.metadata ->> 'mimetype' into v_owner, v_mime
    from public.documents d
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
   where d.id = v_doc_id
     and o.id = v_obj_id
     and o.version is not distinct from v_obj_ver
     and course_ai.workspace_visible(d.storage_path)
   for share of o;
  if not found then
    raise exception using errcode = '22023', message = 'Document source changed or is unavailable';
  end if;
  if v_mime is distinct from 'application/pdf' and jsonb_array_length(p_pages) <> 1 then
    raise exception using errcode = '22023', message = 'Image evidence must have exactly one page';
  end if;

  -- Validate every reused source provenance BEFORE mutating passages/evidence/queue/lease.
  v_invalid := document_internal.find_invalidated_reuse_sources(v_owner, v_doc_id, p_reused_sources);
  if cardinality(v_invalid) > 0 then
    return jsonb_build_object(
      'status', 'reuse_invalidated',
      'invalidated_source_ids', to_jsonb(v_invalid),
      'indexed_count', null
    );
  end if;

  if p_embeddings is null then
    v_indexed_count := public.replace_document_pdf_passages(v_doc_id, v_obj_id, v_obj_ver, p_passages);
  else
    v_indexed_count := public.replace_document_pdf_passages_with_embeddings(
      v_doc_id, v_obj_id, v_obj_ver, p_passages, p_embeddings
    );
  end if;

  insert into document_internal.page_evidence (
    document_id, owner_id, storage_object_id, storage_version, source_sha256, pages, artifact_generation
  ) values (
    v_doc_id, v_owner, v_obj_id, v_obj_ver, p_source_sha256, p_pages, v_new_gen
  )
  on conflict (document_id) do update set
    owner_id = excluded.owner_id,
    storage_object_id = excluded.storage_object_id,
    storage_version = excluded.storage_version,
    source_sha256 = excluded.source_sha256,
    pages = excluded.pages,
    artifact_generation = v_new_gen;

  perform document_internal.store_document_reuse_artifacts(
    v_owner, v_doc_id, v_obj_id, v_obj_ver, v_new_gen,
    p_ocr_config_key, p_ocr_artifacts,
    case when p_embeddings is not null then p_embedding_config_key else null end
  );

  perform pgmq.delete('getstudy_pdf_index', p_job_id);
  perform document_internal.release_index_lease(p_job_id);

  return jsonb_build_object(
    'status', 'published',
    'indexed_count', v_indexed_count,
    'artifact_generation', v_new_gen
  );
end;
$$;

revoke all on function public.publish_pdf_evidence_lease_v2(
  bigint, integer, uuid, jsonb, jsonb, text, jsonb, jsonb, text, jsonb, text
) from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_evidence_lease_v2(
  bigint, integer, uuid, jsonb, jsonb, text, jsonb, jsonb, text, jsonb, text
) to service_role;

-- Explicitly versioned atomic v2 staged-batch commit RPC:
create or replace function public.commit_staged_pdf_evidence_lease_v2(
  p_job_id bigint,
  p_attempt integer,
  p_lease_token uuid,
  p_source_sha256 text,
  p_pages jsonb,
  p_reused_sources jsonb default '[]'::jsonb,
  p_ocr_config_key text default null,
  p_ocr_artifacts jsonb default '[]'::jsonb,
  p_embedding_config_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source jsonb;
  v_doc_id uuid;
  v_obj_id uuid;
  v_obj_ver text;
  v_owner uuid;
  v_invalid uuid[];
  v_has_embeddings boolean := false;
  v_indexed_count integer;
  v_new_gen uuid;
begin
  if p_lease_token is null or p_job_id is null or p_attempt is null or p_attempt not between 1 and 3 then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;
  if p_source_sha256 is null or p_pages is null then
    raise exception using errcode = '22023', message = 'Source sha256 and pages are required for v2 staged commit';
  end if;
  if not public.is_pdf_ingestion_enabled() then
    return jsonb_build_object('status', 'ingestion_disabled', 'indexed_count', null);
  end if;

  -- Canonical lock order: pgmq.q_getstudy_pdf_index -> active_index_leases -> dest storage.objects -> source page_evidence/objects.
  select q.message into v_source
    from pgmq.q_getstudy_pdf_index q
   where q.msg_id = p_job_id
     and q.read_ct = p_attempt
     and q.vt > clock_timestamp()
   for update;
  if not found then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

  if not document_internal.verify_active_index_lease(p_job_id, p_attempt, p_lease_token) then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

  v_doc_id := (v_source ->> 'document_id')::uuid;
  v_obj_id := (v_source ->> 'storage_object_id')::uuid;
  v_obj_ver := v_source ->> 'storage_version';

  select d.owner_id into v_owner
    from public.documents d
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
   where d.id = v_doc_id
     and o.id = v_obj_id
     and o.version is not distinct from v_obj_ver
     and course_ai.workspace_visible(d.storage_path)
   for share of o;
  if not found then
    raise exception using errcode = '22023', message = 'Document source changed or is unavailable';
  end if;

  v_invalid := document_internal.find_invalidated_reuse_sources(v_owner, v_doc_id, p_reused_sources);
  if cardinality(v_invalid) > 0 then
    -- Clear staged batches containing invalidated reuse so fresh retry starts clean, while preserving job & lease.
    delete from document_internal.staged_pdf_batches
     where job_id = p_job_id and attempt = p_attempt;
    return jsonb_build_object(
      'status', 'reuse_invalidated',
      'invalidated_source_ids', to_jsonb(v_invalid),
      'indexed_count', null
    );
  end if;

  select exists (
    select 1
      from document_internal.staged_pdf_batches
     where job_id = p_job_id
       and attempt = p_attempt
       and embeddings is not null
  ) into v_has_embeddings;

  v_indexed_count := document_internal.commit_staged_pdf_evidence_job(
    p_job_id, p_attempt, p_source_sha256, p_pages
  );
  if v_indexed_count is null then
    return jsonb_build_object('status', 'lease_lost', 'indexed_count', null);
  end if;

  select e.artifact_generation into v_new_gen
    from document_internal.page_evidence e
   where e.document_id = v_doc_id;

  perform document_internal.store_document_reuse_artifacts(
    v_owner, v_doc_id, v_obj_id, v_obj_ver, v_new_gen,
    p_ocr_config_key, p_ocr_artifacts,
    case when v_has_embeddings then p_embedding_config_key else null end
  );

  perform document_internal.release_index_lease(p_job_id);

  return jsonb_build_object(
    'status', 'published',
    'indexed_count', v_indexed_count,
    'artifact_generation', v_new_gen
  );
end;
$$;

revoke all on function public.commit_staged_pdf_evidence_lease_v2(
  bigint, integer, uuid, text, jsonb, jsonb, text, jsonb, text
) from public, anon, authenticated, service_role;
grant execute on function public.commit_staged_pdf_evidence_lease_v2(
  bigint, integer, uuid, text, jsonb, jsonb, text, jsonb, text
) to service_role;
