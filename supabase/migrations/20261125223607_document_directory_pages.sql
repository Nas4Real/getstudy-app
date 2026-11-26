create or replace view public.library_documents with (security_invoker = true) as
  select d.*, (o.metadata ->> 'size')::bigint as size_bytes, o.metadata ->> 'mimetype' as mime_type,
    coalesce(s.name, 'No subject') as subject_name, s.color as subject_color
  from public.documents d
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
  left join public.subjects s on s.owner_id = d.owner_id and s.id = d.subject_id;

create view public.pending_documents with (security_invoker = true) as
  select d.id, d.folder_id, d.title, d.file_name, d.created_at
  from public.documents d
  where not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'study-documents' and o.name = d.storage_path
  );

revoke all on public.pending_documents from public, anon, authenticated;
grant select on public.pending_documents to authenticated;
