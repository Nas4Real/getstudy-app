-- Keep the original invoker RPC for existing clients and reuse its scheduling rules.
-- Receipts live outside PostgREST and disappear with the card. No card text is copied.
create schema flashcard_internal;
revoke all on schema flashcard_internal from public, anon, authenticated;
grant usage on schema flashcard_internal to authenticated;

create table flashcard_internal.review_receipts (
  card_id uuid not null references public.flashcards(id) on delete cascade,
  session_id uuid not null,
  outcome text not null check (outcome in ('correct', 'incorrect')),
  reviewed_on date not null,
  primary key (card_id, session_id)
);
alter table flashcard_internal.review_receipts enable row level security;
alter table flashcard_internal.review_receipts force row level security;
revoke all on flashcard_internal.review_receipts from public, anon, authenticated;
grant select, insert on flashcard_internal.review_receipts to authenticated;

-- Card IDs are globally unique. Ownership is inherited from the referenced card.
create policy own_review_receipt on flashcard_internal.review_receipts
  for all to authenticated using (
    exists (select from public.flashcards f where f.id = card_id and f.owner_id = (select auth.uid()))
  );

create function public.record_flashcard_session(p_session_id uuid, p_results jsonb, p_today date)
returns setof public.flashcards
language plpgsql security invoker set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_count integer;
  v_ids uuid[];
  v_new jsonb;
begin
  if v_owner is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_session_id is null or p_today is null or p_today not between date '0001-01-01' and date '9999-12-31'
    or jsonb_typeof(p_results) is distinct from 'object' then
    raise exception 'Invalid review session' using errcode = '22023';
  end if;

  select count(*) into v_count from jsonb_object_keys(p_results);
  if v_count not between 1 and 200 or exists (
    select from jsonb_each(p_results)
    where key !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       or value not in ('"correct"'::jsonb, '"incorrect"'::jsonb)
  ) then
    raise exception 'Invalid review results' using errcode = '22023';
  end if;

  -- Lock in the same order as the original RPC. A concurrent retry waits for
  -- the first transaction, then sees its receipts in the next statement.
  select array_agg(id) into v_ids from (
    select f.id from public.flashcards f
    where f.owner_id = v_owner and f.id in (select key::uuid from jsonb_object_keys(p_results) as ids(key))
    order by f.id for update
  ) owned;
  if v_ids is null then return; end if;

  if exists (
    select from flashcard_internal.review_receipts r
    where r.card_id = any(v_ids) and r.session_id = p_session_id
      and (r.outcome <> p_results->>r.card_id::text or r.reviewed_on <> p_today)
  ) then
    raise exception 'Review already recorded with different results' using errcode = '22023';
  end if;

  with claimed as (
    insert into flashcard_internal.review_receipts(card_id, session_id, outcome, reviewed_on)
    select id, p_session_id, p_results->>id::text, p_today from unnest(v_ids) as cards(id)
    on conflict (card_id, session_id) do nothing
    returning card_id, outcome
  )
  select jsonb_object_agg(card_id, outcome) into v_new from claimed;

  if v_new is not null then
    perform public.record_flashcard_reviews(v_new, p_today);
  end if;
  -- Return current state even after a lost response or a later study session.
  return query select f.* from public.flashcards f where f.owner_id = v_owner and f.id = any(v_ids) order by f.id;
end;
$$;

revoke all on function public.record_flashcard_session(uuid,jsonb,date) from public,anon,authenticated;
grant execute on function public.record_flashcard_session(uuid,jsonb,date) to authenticated;
