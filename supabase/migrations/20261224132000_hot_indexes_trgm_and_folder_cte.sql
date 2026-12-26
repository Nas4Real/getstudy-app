-- Stage 3 (Slice 3A.2 part 1 — C11, H11, H24):
-- 1. Plan-verified hot indexes + pg_trgm GIN indexes on documents(lower(title), lower(file_name)).
--    Production Rollout Note (H24): For populated production tables, create these indexes
--    with CREATE INDEX CONCURRENTLY outside a transaction first and verify validity via
--    scripts/verify-online-indexes.mjs (IF NOT EXISTS makes this migration idempotent).
-- 2. Explicit empty-search branch in search_attachable_library_documents + LIKE escape for trigram GIN.
-- 3. Bounded p_offset <= 5000 in list_curriculum_chapters (preserving exact 6-arg signature).
-- 4. Single-pass full-coverage recursive CTE in list_document_folder_paths (H11: catches empty-root
--    AND partly disconnected cyclic graphs in one scan).

create extension if not exists pg_trgm with schema extensions;

create index if not exists tasks_owner_completed_due_idx
  on public.tasks (owner_id, completed, due_date, id);

create index if not exists flashcards_owner_subject_due_idx
  on public.flashcards (owner_id, subject_id, next_review_date, id);

create index if not exists course_ai_runs_admitted_at_idx
  on course_ai.runs (admitted_at desc);

create index if not exists review_receipts_session_idx
  on flashcard_internal.review_receipts (session_id);

create index if not exists scoped_prefs_owner_source_idx
  on course_ai.scoped_preferences (owner_id, source_key_hash);

create index if not exists documents_title_trgm_idx
  on public.documents using gin (lower(title) extensions.gin_trgm_ops);

create index if not exists documents_file_name_trgm_idx
  on public.documents using gin (lower(file_name) extensions.gin_trgm_ops);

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
  v_like_pattern text;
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

  if v_term = '' then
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
    return;
  end if;

  -- Escape LIKE metacharacters so substring matching matches strpos() semantics exactly while enabling pg_trgm GIN.
  v_like_pattern := '%' || replace(replace(replace(v_term, '\', '\\'), '%', '\%'), '_', '\_') || '%';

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
      lower(d.title) like v_like_pattern escape '\'
      or lower(d.file_name) like v_like_pattern escape '\'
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

revoke all on function public.search_attachable_library_documents(uuid, uuid, text, integer, boolean, timestamptz, uuid)
  from public, anon, authenticated;
grant execute on function public.search_attachable_library_documents(uuid, uuid, text, integer, boolean, timestamptz, uuid)
  to authenticated;

create or replace function public.list_curriculum_chapters(
  p_subject_id uuid,
  p_search text default '',
  p_level text default 'all',
  p_difficulty text default 'all',
  p_offset integer default 0,
  p_limit integer default 25
)
returns setof public.chapters
language sql
stable
security invoker
set search_path = ''
as $$
  select c.*
  from public.chapters c
  join public.subjects s on s.id = c.subject_id and s.owner_id = c.owner_id
  where c.owner_id = (select auth.uid()) and c.subject_id = p_subject_id
    and (p_level = 'all' or c.level = p_level or
         (p_level = 'in_progress' and c.level in ('beginner', 'intermediate')))
    and (p_difficulty = 'all' or c.difficulty = p_difficulty)
    and (p_search = ''
         or strpos(lower(s.name), lower(p_search)) > 0
         or strpos(lower(c.title), lower(p_search)) > 0
         or strpos(lower(c.description), lower(p_search)) > 0)
  order by c.number, c.id
  limit greatest(1, least(coalesce(p_limit, 25), 100))
  offset least(greatest(0, coalesce(p_offset, 0)), 5000);
$$;

revoke all on function public.list_curriculum_chapters(uuid, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.list_curriculum_chapters(uuid, text, text, text, integer, integer)
  to authenticated;

-- Single-pass full-coverage recursive CTE (H11):
-- Verifies count(distinct tree.id) = total authorized folders AND no depth overflow (>= 64),
-- catching empty-root cycles, partly disconnected cyclic subgraphs, and inaccessible parents in one scan.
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
  v_depth_overflow boolean;
  v_rows jsonb;
begin
  if v_has_cursor and (p_cursor_path is null or p_cursor_id is null) then
    raise exception using errcode = '22023', message = 'Incomplete folder pagination cursor';
  end if;

  select count(*)::int into v_total_folders from public.document_folders;
  if v_total_folders = 0 then
    return;
  end if;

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
  ),
  stats as (
    select
      count(distinct t.id)::int as reachable_count,
      coalesce(bool_or(t.depth >= 64), false) as depth_overflow
    from tree t
  ),
  paged as (
    select t.id, t.name, t.parent_id, t.full_path, t.depth
    from tree t
    where (v_term = '' or strpos(lower(t.full_path), v_term) > 0)
      and (
        not v_has_cursor
        or (t.full_path, t.id) > (p_cursor_path, p_cursor_id)
      )
    order by t.full_path asc, t.id asc
    limit v_limit
  )
  select
    s.reachable_count,
    s.depth_overflow,
    coalesce((select jsonb_agg(to_jsonb(p) order by p.full_path asc, p.id asc) from paged p), '[]'::jsonb)
  into v_reachable_folders, v_depth_overflow, v_rows
  from stats s;

  if coalesce(v_reachable_folders, 0) <> v_total_folders or coalesce(v_depth_overflow, false) then
    raise exception using errcode = 'P0001', message = 'Incomplete or cyclic folder ancestry detected';
  end if;

  return query
  select
    r.id,
    r.name,
    r.parent_id,
    r.full_path,
    r.depth
  from jsonb_to_recordset(v_rows)
    as r(id uuid, name text, parent_id uuid, full_path text, depth integer);
end;
$$;

revoke all on function public.list_document_folder_paths(text, integer, text, uuid)
  from public, anon, authenticated;
grant execute on function public.list_document_folder_paths(text, integer, text, uuid)
  to authenticated;
