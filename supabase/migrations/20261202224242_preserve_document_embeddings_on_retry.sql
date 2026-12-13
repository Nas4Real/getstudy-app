create or replace function public.replace_document_pdf_passages(
  p_document_id uuid, p_storage_object_id uuid, p_storage_version text, p_passages jsonb
)
returns integer
language plpgsql security invoker set search_path = ''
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
