alter table public.document_pdf_passages
  add column extraction_method text not null default 'embedded_text',
  add constraint document_passages_extraction_method_check
    check (extraction_method in ('embedded_text', 'ocr'));

create function public.get_document_index_source(p_document_id uuid)
returns table (storage_path text, storage_object_id uuid, storage_version text, mime_type text)
language sql stable security invoker set search_path = ''
as $$
  select d.storage_path, o.id, o.version, o.metadata ->> 'mimetype'
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
  where d.id = p_document_id
    and o.metadata ->> 'mimetype' in ('application/pdf', 'image/png', 'image/jpeg');
$$;

revoke all on function public.get_document_index_source(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_document_index_source(uuid) to service_role;

drop trigger study_documents_enqueue_pdf_index on storage.objects;
create trigger study_documents_enqueue_pdf_index
after insert or update of id, bucket_id, name, version, metadata on storage.objects
for each row
when (new.bucket_id = 'study-documents'
  and new.metadata ->> 'mimetype' in ('application/pdf', 'image/png', 'image/jpeg'))
execute function document_internal.enqueue_pdf_index();

create or replace function public.replace_document_pdf_passages(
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

  delete from public.document_pdf_passages p
  where p.owner_id = document_owner and p.document_id = p_document_id;

  insert into public.document_pdf_passages (
    owner_id, document_id, storage_object_id, storage_version, page_number, passage_number, passage, extraction_method
  )
  select document_owner, p_document_id, p_storage_object_id, p_storage_version,
    item.page_number, item.passage_number, item.passage, coalesce(item.extraction_method, 'embedded_text')
  from jsonb_to_recordset(p_passages)
    as item(page_number integer, passage_number integer, passage text, extraction_method text);

  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;

create function public.search_chapter_document_passages(
  p_chapter_id uuid, p_query text, p_document_id uuid default null, p_limit integer default 10,
  p_embedding text default null
)
returns table (
  document_id uuid, title text, page_number integer, passage_number integer,
  passage text, mime_type text, extraction_method text
)
language sql stable security invoker set search_path = ''
as $$
  with hits as (
    select k.* from public.search_chapter_pdf_passages(p_chapter_id, p_query, p_document_id, p_limit)
      with ordinality k(document_id, title, page_number, passage_number, passage, position)
    where p_embedding is null
    union all
    select h.* from public.search_chapter_pdf_hybrid(p_chapter_id, p_query, p_embedding, p_document_id, p_limit)
      with ordinality h(document_id, title, page_number, passage_number, passage, position)
    where p_embedding is not null
  )
  select h.document_id, h.title, h.page_number, h.passage_number, h.passage, d.mime_type, p.extraction_method
  from hits h
  join public.document_pdf_passages p on p.owner_id = (select auth.uid())
    and p.document_id = h.document_id and p.page_number = h.page_number and p.passage_number = h.passage_number
  join public.chapter_library_documents d on d.chapter_id = p_chapter_id and d.document_id = h.document_id
  order by h.position;
$$;

revoke all on function public.search_chapter_document_passages(uuid, text, uuid, integer, text)
  from public, anon, authenticated, service_role;
grant execute on function public.search_chapter_document_passages(uuid, text, uuid, integer, text) to authenticated;
