alter table public.subjects
  add column code text check (char_length(btrim(code)) between 1 and 40),
  add column professor text check (char_length(btrim(professor)) between 1 and 240),
  add column coefficient numeric check (coefficient > 0 and coefficient < 1000);

grant insert (code, professor, coefficient) on public.subjects to authenticated;

create table public.chapters (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid(),
  subject_id uuid not null,
  number integer not null check (number > 0),
  title text not null check (char_length(btrim(title)) between 1 and 240),
  description text check (char_length(description) <= 10000),
  level text not null default 'not_started'
    check (level in ('not_started', 'beginner', 'intermediate', 'mastered')),
  difficulty text check (difficulty in ('easy', 'medium', 'hard')),
  estimated_hours numeric check (estimated_hours >= 0 and estimated_hours < 1000),
  last_studied_at timestamptz check (isfinite(last_studied_at)),
  constraint chapters_subject_owner_fkey foreign key (owner_id, subject_id)
    references public.subjects (owner_id, id) on delete cascade,
  unique (owner_id, subject_id, number),
  unique (owner_id, subject_id, id)
);

alter table public.calendar_events
  add constraint calendar_events_owner_subject_id_kind_key unique (owner_id, subject_id, id, kind);

create table public.exam_chapters (
  owner_id uuid not null default auth.uid(),
  subject_id uuid not null,
  exam_id uuid not null,
  chapter_id uuid not null,
  event_kind text generated always as ('exam'::text) stored,
  primary key (owner_id, exam_id, chapter_id),
  constraint exam_chapters_exam_fkey foreign key (owner_id, subject_id, exam_id, event_kind)
    references public.calendar_events (owner_id, subject_id, id, kind) on delete cascade,
  constraint exam_chapters_chapter_fkey foreign key (owner_id, subject_id, chapter_id)
    references public.chapters (owner_id, subject_id, id) on delete cascade
);

create index exam_chapters_chapter_idx on public.exam_chapters (owner_id, subject_id, chapter_id);

alter table public.chapters enable row level security;
alter table public.exam_chapters enable row level security;

create policy chapters_owner on public.chapters for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy exam_chapters_owner on public.exam_chapters for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

revoke all on public.chapters, public.exam_chapters from public, anon, authenticated;
grant select, delete on public.chapters to authenticated;
grant insert (
  subject_id, number, title, description, level, difficulty, estimated_hours, last_studied_at
), update (
  number, title, description, level, difficulty, estimated_hours, last_studied_at
) on public.chapters to authenticated;
grant select, delete on public.exam_chapters to authenticated;
grant insert (subject_id, exam_id, chapter_id) on public.exam_chapters to authenticated;

create function public.get_subject_progress()
returns table (
  subject_id uuid,
  chapter_count bigint,
  mastered_count bigint,
  progress integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.id,
    count(c.id),
    count(c.id) filter (where c.level = 'mastered'),
    coalesce(round(avg(case c.level
      when 'not_started' then 0
      when 'beginner' then 35
      when 'intermediate' then 70
      when 'mastered' then 100
    end)), 0)::integer
  from public.subjects s
  left join public.chapters c on c.owner_id = s.owner_id and c.subject_id = s.id
  where s.owner_id = (select auth.uid())
  group by s.id;
$$;

revoke all on function public.get_subject_progress() from public, anon, authenticated;
grant execute on function public.get_subject_progress() to authenticated;
