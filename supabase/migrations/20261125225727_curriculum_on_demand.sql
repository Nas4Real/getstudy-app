create function public.get_curriculum_subjects(
  p_subject_ids uuid[],
  p_search text default '',
  p_level text default 'all',
  p_difficulty text default 'all'
)
returns table (
  subject_id uuid,
  chapter_count bigint,
  mastered_count bigint,
  intermediate_count bigint,
  beginner_count bigint,
  hard_unmastered_count bigint,
  last_number integer,
  matching_count bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.id,
    count(c.id),
    count(c.id) filter (where c.level = 'mastered'),
    count(c.id) filter (where c.level = 'intermediate'),
    count(c.id) filter (where c.level = 'beginner'),
    count(c.id) filter (where c.difficulty = 'hard' and c.level <> 'mastered'),
    coalesce(max(c.number), 0),
    count(c.id) filter (where
      (p_level = 'all' or c.level = p_level or
        (p_level = 'in_progress' and c.level in ('beginner', 'intermediate')))
      and (p_difficulty = 'all' or c.difficulty = p_difficulty)
      and (p_search = ''
        or strpos(lower(s.name), lower(p_search)) > 0
        or strpos(lower(c.title), lower(p_search)) > 0
        or strpos(lower(c.description), lower(p_search)) > 0))
  from public.subjects s
  left join public.chapters c on c.owner_id = s.owner_id and c.subject_id = s.id
  where s.owner_id = (select auth.uid())
    and cardinality(p_subject_ids) <= 500 and s.id = any(p_subject_ids)
  group by s.id;
$$;

revoke all on function public.get_curriculum_subjects(uuid[], text, text, text) from public, anon, authenticated;
grant execute on function public.get_curriculum_subjects(uuid[], text, text, text) to authenticated;
