create function assistant_internal.get_crop_source(p_document_id uuid, p_page integer, p_region integer)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'storage_path', d.storage_path,
    'storage_object_id', o.id,
    'storage_version', o.version,
    'source_sha256', e.source_sha256,
    'mime_type', o.metadata ->> 'mimetype',
    'bounds', case when p_region is null then jsonb_build_array(0, 0, 1, 1)
      else jsonb_build_array(region.value -> 'x0', region.value -> 'y0', region.value -> 'x1', region.value -> 'y1')
    end
  )
  from document_internal.page_evidence e
  join public.documents d on d.id = e.document_id and d.owner_id = e.owner_id
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    and o.id = e.storage_object_id and o.version is not distinct from e.storage_version
  cross join lateral (
    select e.pages -> (case when p_page between 1 and 500 then p_page - 1 end) as value
  ) page
  cross join lateral (
    select (page.value -> 'regions') -> (case when p_region between 1 and 128 then p_region - 1 end) as value
  ) region
  where e.document_id = p_document_id and e.owner_id = (select auth.uid())
    and o.metadata ->> 'mimetype' in ('application/pdf', 'image/png', 'image/jpeg')
    and page.value is not null and (p_region is null or region.value is not null);
$$;

create function public.get_document_crop_source(p_document_id uuid, p_page integer, p_region integer)
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select assistant_internal.get_crop_source(p_document_id, p_page, p_region);
$$;

revoke all on function assistant_internal.get_crop_source(uuid, integer, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.get_document_crop_source(uuid, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function assistant_internal.get_crop_source(uuid, integer, integer) to authenticated;
grant execute on function public.get_document_crop_source(uuid, integer, integer) to authenticated;
