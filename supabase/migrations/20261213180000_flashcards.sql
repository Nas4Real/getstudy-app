-- Supabase-backed Flashcards with owner RLS, cross-tenant subject FK protection,
-- least-privilege column grants, and atomic spaced-repetition review RPC.

create function public.flashcard_tags_valid(p_tags text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_tags is not null
    and (array_ndims(p_tags) is null or array_ndims(p_tags) = 1)
    and coalesce(array_length(p_tags, 1), 0) <= 12
    and not exists (
      select 1
      from unnest(p_tags) as item
      where item is null
        or char_length(btrim(item)) = 0
        or char_length(item) > 64
    );
$$;

revoke all on function public.flashcard_tags_valid(text[]) from public, anon, authenticated;
grant execute on function public.flashcard_tags_valid(text[]) to authenticated;

create table public.flashcards (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  subject_id uuid,
  front text not null,
  back text not null,
  formula text,
  tags text[] not null default array['Active Recall']::text[],
  chapter_number integer,
  mastery text not null default 'new',
  streak integer not null default 0,
  review_count integer not null default 0,
  correct_count integer not null default 0,
  next_review_date date not null default current_date,
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint flashcards_subject_owner_fkey foreign key (owner_id, subject_id)
    references public.subjects (owner_id, id) on delete set null (subject_id),
  constraint flashcards_front_valid check (char_length(front) <= 2000 and char_length(btrim(front)) >= 1),
  constraint flashcards_back_valid check (char_length(back) <= 4000 and char_length(btrim(back)) >= 1),
  constraint flashcards_formula_valid check (
    formula is null or (char_length(formula) <= 500 and char_length(btrim(formula)) >= 1)
  ),
  constraint flashcards_tags_valid check (public.flashcard_tags_valid(tags)),
  constraint flashcards_chapter_number_valid check (chapter_number is null or chapter_number between 1 and 999),
  constraint flashcards_mastery_valid check (mastery in ('new', 'learning', 'review', 'mastered')),
  constraint flashcards_streak_valid check (streak between 0 and 100000),
  constraint flashcards_review_count_valid check (review_count between 0 and 1000000 and review_count >= streak),
  constraint flashcards_correct_count_valid check (
    correct_count between 0 and 1000000
    and correct_count <= review_count
    and correct_count >= streak
  ),
  constraint flashcards_next_review_date_valid check (next_review_date between date '0001-01-01' and date '9999-12-31'),
  constraint flashcards_note_valid check (char_length(note) <= 4000)
);

create index flashcards_owner_due_idx on public.flashcards (owner_id, next_review_date, id);
create index flashcards_owner_subject_idx on public.flashcards (owner_id, subject_id);
create index flashcards_owner_created_idx on public.flashcards (owner_id, created_at desc, id desc);

alter table public.flashcards enable row level security;
alter table public.flashcards force row level security;

create policy flashcards_owner on public.flashcards for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

revoke all on public.flashcards from public, anon, authenticated;
grant select, delete on public.flashcards to authenticated;
grant insert (subject_id, front, back, formula, tags, chapter_number, next_review_date, note)
  on public.flashcards to authenticated;
grant update (
  subject_id, front, back, formula, tags, chapter_number,
  mastery, streak, review_count, correct_count, next_review_date, note
) on public.flashcards to authenticated;

create function public.touch_flashcard_timestamp()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := statement_timestamp();
  return new;
end;
$$;

revoke all on function public.touch_flashcard_timestamp() from public, anon, authenticated;
create trigger touch_flashcard_timestamp before update on public.flashcards
  for each row execute function public.touch_flashcard_timestamp();

create function public.record_flashcard_reviews(
  p_results jsonb,
  p_today date
)
returns setof public.flashcards
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_entry record;
  v_count integer := 0;
  v_seen_ids uuid[] := array[]::uuid[];
  v_intervals constant integer[] := array[0, 1, 3, 7, 14, 30];
  v_card_id uuid;
  v_outcome text;
  v_updated public.flashcards;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_today is null or p_today not between date '0001-01-01' and date '9999-12-31' then
    raise exception 'Invalid review date' using errcode = '22023';
  end if;
  if p_results is null or jsonb_typeof(p_results) <> 'object' then
    raise exception 'Review results must be a JSON object' using errcode = '22023';
  end if;

  -- Pass 1: validate every entry and reject duplicate canonical UUIDs before touching rows.
  for v_entry in
    select key, value
    from jsonb_each(p_results)
  loop
    v_count := v_count + 1;
    if v_count > 200 then
      raise exception 'Too many review results in a single batch' using errcode = '22023';
    end if;
    begin
      v_card_id := v_entry.key::uuid;
    exception when invalid_text_representation then
      raise exception 'Invalid flashcard id in review results' using errcode = '22023';
    end;
    if v_card_id = any(v_seen_ids) then
      raise exception 'Duplicate flashcard id in review results' using errcode = '22023';
    end if;
    v_seen_ids := array_append(v_seen_ids, v_card_id);
    if jsonb_typeof(v_entry.value) <> 'string' then
      raise exception 'Review outcome must be a string' using errcode = '22023';
    end if;
    v_outcome := v_entry.value #>> '{}';
    if v_outcome not in ('correct', 'incorrect') then
      raise exception 'Invalid review outcome: %', v_outcome using errcode = '22023';
    end if;
  end loop;

  if v_count = 0 then
    raise exception 'Review results cannot be empty' using errcode = '22023';
  end if;

  -- Pass 2: update rows strictly in canonical UUID ascending order to prevent lock-order deadlocks.
  for v_entry in
    select key::uuid as card_id, value #>> '{}' as outcome
    from jsonb_each(p_results)
    order by key::uuid asc
  loop
    update public.flashcards f
    set
      streak = case when v_entry.outcome = 'correct' then least(f.streak + 1, 100000) else 0 end,
      review_count = least(f.review_count + 1, 1000000),
      correct_count = least(f.correct_count + case when v_entry.outcome = 'correct' then 1 else 0 end, 1000000),
      mastery = case
        when (case when v_entry.outcome = 'correct' then least(f.streak + 1, 100000) else 0 end) >= 3 then 'mastered'
        when (case when v_entry.outcome = 'correct' then least(f.streak + 1, 100000) else 0 end) > 0 then 'review'
        else 'learning'
      end,
      next_review_date = case
        when p_today > date '9999-12-31' - v_intervals[
          least(
            (case when v_entry.outcome = 'correct' then least(f.streak + 1, 100000) else 0 end) + 1,
            array_length(v_intervals, 1)
          )
        ] then date '9999-12-31'
        else p_today + v_intervals[
          least(
            (case when v_entry.outcome = 'correct' then least(f.streak + 1, 100000) else 0 end) + 1,
            array_length(v_intervals, 1)
          )
        ]
      end
    where f.id = v_entry.card_id
      and f.owner_id = v_uid
    returning f.* into v_updated;

    if found then
      return next v_updated;
    end if;
  end loop;
end;
$$;

revoke all on function public.record_flashcard_reviews(jsonb, date) from public, anon, authenticated;
grant execute on function public.record_flashcard_reviews(jsonb, date) to authenticated;
