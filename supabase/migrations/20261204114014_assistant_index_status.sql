create index assistant_queue_document_idx on pgmq.q_getstudy_pdf_index
  ((message ->> 'document_id'), (message ->> 'storage_object_id'));
create index assistant_archive_document_idx on pgmq.a_getstudy_pdf_index
  ((message ->> 'document_id'), (message ->> 'storage_object_id'));

-- Expose only the status of the caller's current upload. Queue payloads stay private.
create function assistant_internal.get_index_status(p_document_id uuid)
returns text
language sql stable security definer set search_path = ''
as $$
  select coalesce((
    select case
      when exists (
        select 1 from public.document_pdf_passages p
        where p.owner_id = d.owner_id and p.document_id = d.id and p.storage_object_id = o.id
          and p.storage_version is not distinct from o.version
      ) then 'ready'
      when exists (
        select 1 from pgmq.q_getstudy_pdf_index q
        where q.message ->> 'document_id' = d.id::text and q.message ->> 'storage_object_id' = o.id::text
          and (q.message ->> 'storage_version') is not distinct from o.version
      ) then 'indexing'
      when exists (
        select 1 from pgmq.a_getstudy_pdf_index a
        where a.message ->> 'document_id' = d.id::text and a.message ->> 'storage_object_id' = o.id::text
          and (a.message ->> 'storage_version') is not distinct from o.version
      ) then 'index_failed'
      else 'not_indexed'
    end
    from public.documents d
    join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    where d.id = p_document_id and d.owner_id = (select auth.uid())
  ), 'not_found');
$$;

create function public.get_assistant_index_status(p_document_id uuid)
returns text
language sql stable security invoker set search_path = ''
as $$
  select assistant_internal.get_index_status(p_document_id);
$$;

revoke all on function assistant_internal.get_index_status(uuid) from public, anon, authenticated, service_role;
revoke all on function public.get_assistant_index_status(uuid) from public, anon, authenticated, service_role;
grant execute on function assistant_internal.get_index_status(uuid) to authenticated;
grant execute on function public.get_assistant_index_status(uuid) to authenticated;
