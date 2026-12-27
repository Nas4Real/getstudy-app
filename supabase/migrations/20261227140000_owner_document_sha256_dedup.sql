-- Per-owner whole-file document SHA-256 deduplication (strictly owner-scoped, zero cross-account disclosure).
-- Enables bounded client-side WebCrypto SHA-256 preflight before uploading a duplicate file
-- in the AI Assistant or Documents library:
--   1. Adds write-once `content_sha256` column on `public.documents` (granted INSERT only to authenticated; no UPDATE grant).
--   2. Adds partial indexes on `public.documents` and `document_internal.page_evidence` for O(log N) per-owner lookup.
--   3. Exposes `public.find_owner_document_by_sha256(p_content_sha256 text)` backed by
--      `assistant_internal.live_actor()` (live auth.sessions + non-anonymous + verified MFA -> aal2) and
--      `assistant_internal.get_documents_index_status(...)` as the single status source of truth.
--   4. Distinguishes worker-verified hashes (`hash_verified = true` via `document_internal.page_evidence.source_sha256`
--      bound to the current `storage_object_id` & `storage_version`) from provisional client-submitted hashes
--      (`hash_verified = false` via `public.documents.content_sha256` when no evidence exists for the current version).

alter table public.documents
  add column if not exists content_sha256 text
  constraint documents_content_sha256_valid
    check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$');

grant insert (content_sha256) on public.documents to authenticated;

create index if not exists documents_owner_content_sha256_idx
  on public.documents (owner_id, content_sha256, created_at desc)
  where content_sha256 is not null;

create index if not exists page_evidence_owner_sha256_idx
  on document_internal.page_evidence (owner_id, source_sha256);

create or replace function assistant_internal.find_owner_document_by_sha256(p_content_sha256 text)
returns table (
  document_id uuid,
  title text,
  file_name text,
  index_status text,
  can_retry boolean,
  hash_verified boolean,
  storage_object_id uuid,
  storage_version text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := assistant_internal.live_actor();
  v_sha text := lower(btrim(coalesce(p_content_sha256, '')));
begin
  if actor is null or v_sha !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  return query
  with verified_matches as (
    -- Branch 1: worker-verified evidence hash bound to the live storage object & version.
    -- Directly uses page_evidence_owner_sha256_idx (owner_id, source_sha256).
    select
      d.id,
      d.title,
      d.file_name,
      o.id as storage_object_id,
      coalesce(o.version, '') as storage_version,
      true as hash_verified,
      d.created_at
    from document_internal.page_evidence e
    join public.documents d
      on d.id = e.document_id
     and d.owner_id = actor
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
     and o.id = e.storage_object_id
     and o.version is not distinct from e.storage_version
    where e.owner_id = actor
      and e.source_sha256 = v_sha
      and course_ai.workspace_visible(d.storage_path)
    order by d.created_at desc
    limit 20
  ),
  provisional_matches as (
    -- Branch 2: provisional write-once client content_sha256 ONLY when no page_evidence
    -- row exists for this document (unindexed / in-progress / non-PDF). Blocks both forged
    -- client hashes and stale provisional fallback after storage object version replacement.
    -- Directly uses documents_owner_content_sha256_idx (owner_id, content_sha256, created_at desc).
    select
      d.id,
      d.title,
      d.file_name,
      o.id as storage_object_id,
      coalesce(o.version, '') as storage_version,
      false as hash_verified,
      d.created_at
    from public.documents d
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
    where d.owner_id = actor
      and d.content_sha256 = v_sha
      and course_ai.workspace_visible(d.storage_path)
      and not exists (
        select 1
        from document_internal.page_evidence e
        where e.owner_id = actor
          and e.document_id = d.id
      )
    order by d.created_at desc
    limit 20
  ),
  candidates as (
    select * from verified_matches
    union all
    select * from provisional_matches
  ),
  statuses as (
    select s.document_id, s.status, s.can_retry
    from assistant_internal.get_documents_index_status(
      (select coalesce(array_agg(c.id), '{}'::uuid[]) from candidates c)
    ) s
  )
  select
    c.id as document_id,
    c.title,
    c.file_name,
    coalesce(st.status, 'not_indexed') as index_status,
    coalesce(st.can_retry, false) as can_retry,
    c.hash_verified,
    c.storage_object_id,
    c.storage_version,
    c.created_at
  from candidates c
  left join statuses st on st.document_id = c.id
  order by
    c.hash_verified desc,
    case coalesce(st.status, 'not_indexed')
      when 'ready' then 1
      when 'indexing' then 2
      when 'queued' then 3
      when 'not_indexed' then 4
      when 'unsupported' then 5
      when 'failed' then 6
      else 7
    end,
    c.created_at desc
  limit 1;
end;
$$;

create or replace function public.find_owner_document_by_sha256(p_content_sha256 text)
returns table (
  document_id uuid,
  title text,
  file_name text,
  index_status text,
  can_retry boolean,
  hash_verified boolean,
  storage_object_id uuid,
  storage_version text,
  created_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select * from assistant_internal.find_owner_document_by_sha256(p_content_sha256);
$$;

revoke all on function assistant_internal.find_owner_document_by_sha256(text)
  from public, anon, authenticated, service_role;
revoke all on function public.find_owner_document_by_sha256(text)
  from public, anon, authenticated, service_role;
grant execute on function assistant_internal.find_owner_document_by_sha256(text) to authenticated;
grant execute on function public.find_owner_document_by_sha256(text) to authenticated;
