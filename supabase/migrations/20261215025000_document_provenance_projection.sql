-- Sprint 1 (T1.5 / BUG-02): Authoritative read-only provenance projection
-- joining public.documents and document_internal.page_evidence under live owner check.
-- Keeps document_internal unexposed to PostgREST while providing real storage_version
-- and source_sha256 for canonical evidence spans (eliminating fabricated workspace-current).

create or replace function public.get_assistant_document_provenance(
  p_document_ids uuid[]
)
returns table (
  document_id uuid,
  storage_version text,
  source_sha256 text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
begin
  if v_uid is null or p_document_ids is null or cardinality(p_document_ids) = 0 then
    return;
  end if;

  return query
    select
      e.document_id,
      e.storage_version,
      e.source_sha256
    from document_internal.page_evidence e
    join public.documents d
      on d.id = e.document_id
     and d.owner_id = v_uid
    join storage.objects o
      on o.bucket_id = 'study-documents'
     and o.name = d.storage_path
     and o.id = e.storage_object_id
     and o.version is not distinct from e.storage_version
    where e.owner_id = v_uid
      and course_ai.workspace_visible(d.storage_path)
      and e.document_id = any(p_document_ids)
      and e.storage_version is not null
      and length(btrim(e.storage_version)) > 0
      and e.source_sha256 ~ '^[0-9a-f]{64}$';
end;
$$;

revoke all on function public.get_assistant_document_provenance(uuid[]) from public, anon, service_role;
grant execute on function public.get_assistant_document_provenance(uuid[]) to authenticated;
