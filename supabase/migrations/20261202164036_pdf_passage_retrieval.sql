create table public.document_pdf_passages (
  owner_id uuid not null,
  document_id uuid not null,
  storage_object_id uuid not null,
  storage_version text,
  page_number integer not null check (page_number between 1 and 500),
  passage_number integer not null check (passage_number between 1 and 1000),
  passage text not null check (char_length(btrim(passage)) between 1 and 1600),
  search_terms tsvector generated always as (to_tsvector('simple'::regconfig, passage)) stored,
  primary key (owner_id, document_id, page_number, passage_number),
  foreign key (owner_id, document_id) references public.documents (owner_id, id) on delete cascade
);

create index document_pdf_passages_search_idx on public.document_pdf_passages using gin (search_terms);

alter table public.document_pdf_passages enable row level security;
create policy document_pdf_passages_owner on public.document_pdf_passages for select to authenticated
  using (
    owner_id = (select auth.uid())
    and exists (
      select 1
      from storage.objects o
      where o.id = document_pdf_passages.storage_object_id
        and o.bucket_id = 'study-documents'
        and o.name = document_pdf_passages.owner_id::text || '/' || document_pdf_passages.document_id::text
        and o.version is not distinct from document_pdf_passages.storage_version
    )
  );

revoke all on public.document_pdf_passages from public, anon, authenticated, service_role;
grant select on public.document_pdf_passages to authenticated;
grant select, insert, delete on public.document_pdf_passages to service_role;

create function public.get_document_pdf_source(p_document_id uuid)
returns table (storage_path text, storage_object_id uuid, storage_version text)
language sql stable security invoker set search_path = ''
as $$
  select d.storage_path, o.id, o.version
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
  where d.id = p_document_id and o.metadata ->> 'mimetype' = 'application/pdf';
$$;

revoke all on function public.get_document_pdf_source(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_document_pdf_source(uuid) to service_role;

create function public.replace_document_pdf_passages(
  p_document_id uuid, p_storage_object_id uuid, p_storage_version text, p_passages jsonb
)
returns integer
language plpgsql security invoker set search_path = ''
as $$
declare
  document_owner uuid;
  inserted_count integer;
begin
  if jsonb_typeof(p_passages) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Expected an array of PDF passages';
  end if;
  if jsonb_array_length(p_passages) not between 1 and 1000 or octet_length(p_passages::text) > 2000000 then
    raise exception using errcode = '22023', message = 'PDF passages exceed indexing bounds';
  end if;

  select d.owner_id into document_owner from public.documents d
  where d.id = p_document_id for no key update;

  if document_owner is null or not exists (
    select 1 from public.get_document_pdf_source(p_document_id) s
    where s.storage_object_id = p_storage_object_id and s.storage_version is not distinct from p_storage_version
  ) then
    raise exception using errcode = '22023', message = 'PDF source changed or is unavailable';
  end if;

  delete from public.document_pdf_passages p
  where p.owner_id = document_owner and p.document_id = p_document_id;

  insert into public.document_pdf_passages (
    owner_id, document_id, storage_object_id, storage_version, page_number, passage_number, passage
  )
  select document_owner, p_document_id, p_storage_object_id, p_storage_version,
    item.page_number, item.passage_number, item.passage
  from jsonb_to_recordset(p_passages) as item(page_number integer, passage_number integer, passage text);

  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;

revoke all on function public.replace_document_pdf_passages(uuid, uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.replace_document_pdf_passages(uuid, uuid, text, jsonb) to service_role;

create function public.search_chapter_pdf_passages(
  p_chapter_id uuid, p_query text, p_document_id uuid default null, p_limit integer default 10
)
returns table (
  document_id uuid, title text, page_number integer, passage_number integer, passage text
)
language sql stable security invoker set search_path = ''
as $$
  with search_query as (
    select case when char_length(p_query) between 1 and 300
      then websearch_to_tsquery('simple'::regconfig, p_query)
    end as terms
  )
  select p.document_id, d.title, p.page_number, p.passage_number, p.passage
  from public.chapter_documents cd
  join public.document_pdf_passages p using (owner_id, document_id)
  join public.documents d on d.owner_id = p.owner_id and d.id = p.document_id
  cross join search_query q
  where cd.owner_id = (select auth.uid())
    and cd.chapter_id = p_chapter_id
    and (p_document_id is null or p.document_id = p_document_id)
    and querytree(q.terms) not in ('', 'T')
    and p.search_terms @@ q.terms
  order by ts_rank_cd(p.search_terms, q.terms) desc, p.document_id, p.page_number, p.passage_number
  limit least(greatest(coalesce(p_limit, 10), 1), 20);
$$;

revoke all on function public.search_chapter_pdf_passages(uuid, text, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.search_chapter_pdf_passages(uuid, text, uuid, integer) to authenticated;
