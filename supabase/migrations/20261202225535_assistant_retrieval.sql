create function public.find_assistant_documents(p_name text, p_chapter_id uuid default null)
returns table (document_id uuid, title text, file_name text, in_chapter boolean)
language sql stable security invoker set search_path = ''
as $$
  select d.id, d.title, d.file_name, exists (
    select 1 from public.chapter_documents cd
    where cd.owner_id = d.owner_id and cd.document_id = d.id and cd.chapter_id = p_chapter_id
  ) as in_chapter
  from public.library_documents d
  where d.owner_id = (select auth.uid()) and char_length(btrim(p_name)) between 1 and 255
    and (lower(normalize(btrim(d.title))) = lower(normalize(btrim(p_name)))
      or lower(normalize(btrim(d.file_name))) = lower(normalize(btrim(p_name))))
  order by in_chapter desc, d.id
  limit 6;
$$;

create function public.search_assistant_document(p_document_id uuid, p_query text, p_limit integer default 10)
returns table (
  document_id uuid, title text, page_number integer, passage_number integer,
  passage text, mime_type text, extraction_method text
)
language sql stable security invoker set search_path = ''
as $$
  with search_query as (
    select case when char_length(p_query) between 1 and 300
      then websearch_to_tsquery('simple'::regconfig, p_query)
    end as terms
  )
  select p.document_id, d.title, p.page_number, p.passage_number, p.passage, d.mime_type, p.extraction_method
  from public.document_pdf_passages p
  join public.library_documents d on d.owner_id = p.owner_id and d.id = p.document_id
  cross join search_query q
  where p.owner_id = (select auth.uid()) and p.document_id = p_document_id
    and querytree(q.terms) not in ('', 'T') and p.search_terms @@ q.terms
  order by ts_rank_cd(p.search_terms, q.terms) desc, p.page_number, p.passage_number
  limit least(greatest(coalesce(p_limit, 10), 1), 20);
$$;

revoke all on function public.find_assistant_documents(text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.search_assistant_document(uuid, text, integer) from public, anon, authenticated, service_role;
grant execute on function public.find_assistant_documents(text, uuid) to authenticated;
grant execute on function public.search_assistant_document(uuid, text, integer) to authenticated;

create schema assistant_internal;
revoke all on schema assistant_internal from public, anon, authenticated, service_role;
grant usage on schema assistant_internal to authenticated;

create table assistant_internal.query_windows (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  window_start timestamptz not null,
  used integer not null check (used between 1 and 30)
);
alter table assistant_internal.query_windows enable row level security;
revoke all on table assistant_internal.query_windows from public, anon, authenticated, service_role;

-- This operation updates only the quota for the verified session's account.
create function assistant_internal.consume_query()
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  request_time timestamptz := statement_timestamp();
  request_window timestamptz := date_trunc('minute', request_time);
begin
  if account_id is null then
    raise exception using errcode = '42501', message = 'A signed-in account is required';
  end if;

  insert into assistant_internal.query_windows as quota (owner_id, window_start, used)
  values (account_id, request_window, 1)
  on conflict (owner_id) do update
  set window_start = excluded.window_start,
      used = case when quota.window_start < excluded.window_start then 1 else quota.used + 1 end
  where quota.window_start < excluded.window_start
    or (quota.window_start = excluded.window_start and quota.used < 30);

  if found then
    return 0;
  end if;
  return greatest(1, ceil(extract(epoch from (request_window + interval '1 minute' - request_time)))::integer);
end;
$$;

create function public.consume_assistant_query()
returns integer
language sql security invoker set search_path = ''
as $$
  select assistant_internal.consume_query();
$$;

revoke all on function assistant_internal.consume_query() from public, anon, authenticated, service_role;
revoke all on function public.consume_assistant_query() from public, anon, authenticated, service_role;
grant execute on function assistant_internal.consume_query() to authenticated;
grant execute on function public.consume_assistant_query() to authenticated;
