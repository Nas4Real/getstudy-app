-- Server-side search and keyset pagination for attachable library documents
-- so students with >100 files can find and attach any document reliably.

create or replace function public.search_attachable_library_documents(
  p_event_id uuid default null,
  p_preferred_subject_id uuid default null,
  p_search text default null,
  p_limit integer default 25,
  p_cursor_preferred boolean default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id uuid default null
)
returns table (
  id uuid,
  subject_id uuid,
  title text,
  file_name text,
  storage_path text,
  mime_type text,
  size_bytes bigint,
  created_at timestamptz,
  preferred_match boolean
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 51);
  v_term text := lower(btrim(coalesce(p_search, '')));
  v_has_cursor boolean := (
    p_cursor_preferred is not null
    or p_cursor_created_at is not null
    or p_cursor_id is not null
  );
begin
  if v_has_cursor and (
    p_cursor_preferred is null
    or p_cursor_created_at is null
    or p_cursor_id is null
  ) then
    raise exception using errcode = '22023', message = 'Incomplete pagination cursor';
  end if;

  return query
  select
    d.id,
    d.subject_id,
    d.title,
    d.file_name,
    d.storage_path,
    d.mime_type,
    d.size_bytes,
    d.created_at,
    coalesce(p_preferred_subject_id is not null and d.subject_id = p_preferred_subject_id, false) as preferred_match
  from public.library_documents d
  where course_ai.workspace_visible(d.storage_path)
    and (
      p_event_id is null
      or not exists (
        select 1
        from public.event_documents ed
        where ed.event_id = p_event_id
          and ed.document_id = d.id
      )
    )
    and (
      v_term = ''
      or strpos(lower(d.title), v_term) > 0
      or strpos(lower(d.file_name), v_term) > 0
    )
    and (
      not v_has_cursor
      or (
        coalesce(p_preferred_subject_id is not null and d.subject_id = p_preferred_subject_id, false),
        d.created_at,
        d.id
      ) < (p_cursor_preferred, p_cursor_created_at, p_cursor_id)
    )
  order by
    coalesce(p_preferred_subject_id is not null and d.subject_id = p_preferred_subject_id, false) desc,
    d.created_at desc,
    d.id desc
  limit v_limit;
end;
$$;

revoke all on function public.search_attachable_library_documents(uuid, uuid, text, integer, boolean, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.search_attachable_library_documents(uuid, uuid, text, integer, boolean, timestamptz, uuid) to authenticated;
