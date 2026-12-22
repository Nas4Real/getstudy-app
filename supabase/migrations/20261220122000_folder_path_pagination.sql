-- Owner-scoped server-side folder path resolution and keyset pagination
-- so workspaces with >1,000 folders resolve complete paths with cycle guards.

create or replace function public.list_document_folder_paths(
  p_search text default null,
  p_limit integer default 50,
  p_cursor_path text default null,
  p_cursor_id uuid default null
)
returns table (
  id uuid,
  name text,
  parent_id uuid,
  full_path text,
  depth integer
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 101);
  v_term text := lower(btrim(coalesce(p_search, '')));
  v_has_cursor boolean := (p_cursor_path is not null or p_cursor_id is not null);
  v_total_folders integer;
  v_reachable_folders integer;
begin
  if v_has_cursor and (p_cursor_path is null or p_cursor_id is null) then
    raise exception using errcode = '22023', message = 'Incomplete folder pagination cursor';
  end if;

  select count(*)::int into v_total_folders from public.document_folders;

  with recursive tree as (
    select
      f.id,
      f.name,
      f.parent_id,
      ('Documents / ' || f.name)::text as full_path,
      1 as depth,
      array[f.id] as visited
    from public.document_folders f
    where f.parent_id is null
    union all
    select
      c.id,
      c.name,
      c.parent_id,
      (t.full_path || ' / ' || c.name)::text as full_path,
      t.depth + 1 as depth,
      t.visited || c.id as visited
    from public.document_folders c
    join tree t on t.id = c.parent_id
    where not (c.id = any(t.visited))
      and t.depth < 64
  )
  select count(*)::int into v_reachable_folders from tree;

  if v_reachable_folders <> v_total_folders then
    raise exception using errcode = 'P0001', message = 'Incomplete or cyclic folder ancestry detected';
  end if;

  return query
  with recursive tree as (
    select
      f.id,
      f.name,
      f.parent_id,
      ('Documents / ' || f.name)::text as full_path,
      1 as depth,
      array[f.id] as visited
    from public.document_folders f
    where f.parent_id is null
    union all
    select
      c.id,
      c.name,
      c.parent_id,
      (t.full_path || ' / ' || c.name)::text as full_path,
      t.depth + 1 as depth,
      t.visited || c.id as visited
    from public.document_folders c
    join tree t on t.id = c.parent_id
    where not (c.id = any(t.visited))
      and t.depth < 64
  )
  select t.id, t.name, t.parent_id, t.full_path, t.depth
  from tree t
  where (v_term = '' or strpos(lower(t.full_path), v_term) > 0)
    and (
      not v_has_cursor
      or (t.full_path, t.id) > (p_cursor_path, p_cursor_id)
    )
  order by t.full_path asc, t.id asc
  limit v_limit;
end;
$$;

revoke all on function public.list_document_folder_paths(text, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.list_document_folder_paths(text, integer, text, uuid) to authenticated;
