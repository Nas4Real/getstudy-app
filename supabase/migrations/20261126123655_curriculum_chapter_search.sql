create function public.list_curriculum_chapters(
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
  offset greatest(0, p_offset);
$$;

revoke all on function public.list_curriculum_chapters(uuid, text, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.list_curriculum_chapters(uuid, text, text, text, integer, integer) to authenticated;
