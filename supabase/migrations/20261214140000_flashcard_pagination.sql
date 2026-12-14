-- Additive server-side flashcard deck aggregation, keyset pagination,
-- and bounded study-session queue RPCs.
-- All RPCs run as security invoker under public.flashcards owner RLS.

create index if not exists flashcards_owner_subject_created_idx
  on public.flashcards (owner_id, subject_id, created_at desc, id desc);

create or replace function public.get_flashcard_deck_summary(
  p_today date
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_total_cards bigint := 0;
  v_total_due bigint := 0;
  v_decks jsonb := '[]'::jsonb;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_today is null or p_today not between date '0001-01-01' and date '9999-12-31' then
    raise exception 'Invalid review date' using errcode = '22023';
  end if;

  with grouped as (
    select
      f.subject_id,
      count(*)::bigint as total_cards,
      count(*) filter (where f.next_review_date <= p_today)::bigint as due_cards,
      count(*) filter (where f.mastery = 'mastered')::bigint as mastered_cards,
      max(f.created_at) as latest_created_at
    from public.flashcards f
    where f.owner_id = v_uid
    group by f.subject_id
  )
  select
    coalesce(sum(g.total_cards), 0)::bigint,
    coalesce(sum(g.due_cards), 0)::bigint,
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'subjectId', g.subject_id,
          'totalCards', g.total_cards,
          'dueCards', g.due_cards,
          'masteredCards', g.mastered_cards
        )
        order by g.latest_created_at desc, g.subject_id asc nulls last
      ),
      '[]'::jsonb
    )
  into v_total_cards, v_total_due, v_decks
  from grouped g;

  return jsonb_build_object(
    'totalCards', v_total_cards,
    'totalDueCount', v_total_due,
    'decks', v_decks
  );
end;
$$;

revoke all on function public.get_flashcard_deck_summary(date) from public, anon, authenticated;
grant execute on function public.get_flashcard_deck_summary(date) to authenticated;

create or replace function public.list_flashcards_page(
  p_today date,
  p_subject_id uuid default null,
  p_general_only boolean default false,
  p_review_filter text default 'all',
  p_mastery_filter text default 'all',
  p_hide_mastered boolean default false,
  p_search text default null,
  p_cursor_created_at timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 50
)
returns setof public.flashcards
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_general_only boolean := coalesce(p_general_only, false);
  v_hide_mastered boolean := coalesce(p_hide_mastered, false);
  v_review_filter text := coalesce(p_review_filter, 'all');
  v_mastery_filter text := coalesce(p_mastery_filter, 'all');
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_like text := null;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_today is null or p_today not between date '0001-01-01' and date '9999-12-31' then
    raise exception 'Invalid review date' using errcode = '22023';
  end if;
  if p_subject_id is not null and v_general_only then
    raise exception 'Cannot combine subject filter with general deck filter' using errcode = '22023';
  end if;
  if v_review_filter not in ('all', 'due', 'scheduled') then
    raise exception 'Invalid review filter' using errcode = '22023';
  end if;
  if v_mastery_filter not in ('all', 'new', 'learning', 'review', 'mastered') then
    raise exception 'Invalid mastery filter' using errcode = '22023';
  end if;
  if (p_cursor_created_at is null) <> (p_cursor_id is null) then
    raise exception 'Incomplete pagination cursor' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'Page limit must be between 1 and 100' using errcode = '22023';
  end if;
  if v_search is not null then
    if char_length(v_search) > 200 then
      raise exception 'Search query is too long' using errcode = '22023';
    end if;
    v_like := '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  return query
  select f.*
  from public.flashcards f
  left join public.subjects s
    on s.id = f.subject_id
   and s.owner_id = v_uid
  where f.owner_id = v_uid
    and (
      (not v_general_only and p_subject_id is null)
      or (v_general_only and f.subject_id is null)
      or (p_subject_id is not null and f.subject_id = p_subject_id)
    )
    and (
      v_review_filter = 'all'
      or (v_review_filter = 'due' and f.next_review_date <= p_today)
      or (v_review_filter = 'scheduled' and f.next_review_date > p_today)
    )
    and (
      v_mastery_filter = 'all'
      or f.mastery = v_mastery_filter
    )
    and (
      not v_hide_mastered
      or f.mastery <> 'mastered'
    )
    and (
      v_like is null
      or f.front ilike v_like escape '\'
      or f.back ilike v_like escape '\'
      or coalesce(f.formula, '') ilike v_like escape '\'
      or coalesce(s.name, 'General') ilike v_like escape '\'
      or array_to_string(f.tags, ' ') ilike v_like escape '\'
    )
    and (
      p_cursor_created_at is null
      or (f.created_at, f.id) < (p_cursor_created_at, p_cursor_id)
    )
  order by f.created_at desc, f.id desc
  limit p_limit + 1;
end;
$$;

revoke all on function public.list_flashcards_page(
  date, uuid, boolean, text, text, boolean, text, timestamptz, uuid, integer
) from public, anon, authenticated;
grant execute on function public.list_flashcards_page(
  date, uuid, boolean, text, text, boolean, text, timestamptz, uuid, integer
) to authenticated;

create or replace function public.list_study_flashcards(
  p_today date,
  p_subject_id uuid default null,
  p_general_only boolean default false,
  p_due_only boolean default true,
  p_formulas_only boolean default false,
  p_chapter_number integer default null,
  p_card_id uuid default null,
  p_limit integer default 200
)
returns setof public.flashcards
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_general_only boolean := coalesce(p_general_only, false);
  v_due_only boolean := coalesce(p_due_only, true);
  v_formulas_only boolean := coalesce(p_formulas_only, false);
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_today is null or p_today not between date '0001-01-01' and date '9999-12-31' then
    raise exception 'Invalid review date' using errcode = '22023';
  end if;
  if p_subject_id is not null and v_general_only then
    raise exception 'Cannot combine subject filter with general deck filter' using errcode = '22023';
  end if;
  if p_chapter_number is not null and (p_chapter_number < 1 or p_chapter_number > 999) then
    raise exception 'Invalid chapter number' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 200 then
    raise exception 'Study queue limit must be between 1 and 200' using errcode = '22023';
  end if;

  return query
  select f.*
  from public.flashcards f
  where f.owner_id = v_uid
    and (
      (not v_general_only and p_subject_id is null)
      or (v_general_only and f.subject_id is null)
      or (p_subject_id is not null and f.subject_id = p_subject_id)
    )
    and (p_card_id is null or f.id = p_card_id)
    and (not v_due_only or f.next_review_date <= p_today)
    and (not v_formulas_only or f.formula is not null)
    and (p_chapter_number is null or f.chapter_number = p_chapter_number)
  order by f.next_review_date asc, f.created_at desc, f.id desc
  limit p_limit;
end;
$$;

revoke all on function public.list_study_flashcards(
  date, uuid, boolean, boolean, boolean, integer, uuid, integer
) from public, anon, authenticated;
grant execute on function public.list_study_flashcards(
  date, uuid, boolean, boolean, boolean, integer, uuid, integer
) to authenticated;
