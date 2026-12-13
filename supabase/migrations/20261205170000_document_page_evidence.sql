create table document_internal.page_evidence (
  document_id uuid primary key references public.documents(id) on delete cascade,
  owner_id uuid not null,
  storage_object_id uuid not null,
  storage_version text,
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  pages jsonb not null
);

alter table document_internal.page_evidence enable row level security;
revoke all on table document_internal.page_evidence from public, anon, authenticated, service_role;
grant usage on schema document_internal to service_role;
grant select, insert, update on table document_internal.page_evidence to service_role;

create function public.publish_pdf_evidence_job(
  p_job_id bigint, p_attempt integer, p_passages jsonb, p_embeddings jsonb,
  p_source_sha256 text, p_pages jsonb
)
returns integer
language plpgsql security invoker set search_path = ''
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
  -- The existing routine fences the attempt, publishes text and vectors, and acknowledges
  -- the job. Any subsequent failure here rolls all of that work back.
  indexed_count := public.publish_pdf_index_job(p_job_id, p_attempt, p_passages, p_embeddings);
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
end;
$$;

create function assistant_internal.get_page_evidence(p_document_id uuid, p_page integer)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select page.value
  from document_internal.page_evidence e
  join public.documents d on d.id = e.document_id and d.owner_id = e.owner_id
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    and o.id = e.storage_object_id and o.version is not distinct from e.storage_version
  cross join lateral jsonb_array_elements(e.pages) page
  where e.document_id = p_document_id and e.owner_id = (select auth.uid())
    and (page.value ->> 'page')::integer = p_page;
$$;

create function public.get_document_page_evidence(p_document_id uuid, p_page integer)
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select assistant_internal.get_page_evidence(p_document_id, p_page);
$$;

revoke all on function public.publish_pdf_evidence_job(bigint, integer, jsonb, jsonb, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_evidence_job(bigint, integer, jsonb, jsonb, text, jsonb) to service_role;
revoke all on function assistant_internal.get_page_evidence(uuid, integer) from public, anon, authenticated, service_role;
revoke all on function public.get_document_page_evidence(uuid, integer) from public, anon, authenticated, service_role;
grant execute on function assistant_internal.get_page_evidence(uuid, integer) to authenticated;
grant execute on function public.get_document_page_evidence(uuid, integer) to authenticated;
