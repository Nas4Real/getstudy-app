-- GetStudy AI Assistant v2 (Slice 1): Owner-scoped SECURITY INVOKER page-direct retrieval RPCs.
--
-- Security & fairness invariants (Audit v2 + Re-Audit Guardrails G2, G3):
--   1. SECURITY INVOKER (inherits document_pdf_passages RLS: live_actor, session_assurance_valid,
--      and exact storage.objects.version match — zero stale-version passage/hash drift).
--   2. Strict input validation: p_document_id non-null, p_pages 1..3 non-null elements in 1..500,
--      p_limit clamped 1..12.
--   3. Zero existence oracle: foreign, deleted, non-visible, or unlinked-chapter docs return 0 rows.
--   4. Page-balanced selection INSIDE SQL (G2): distributes retrieval capacity across requested pages
--      via ROW_NUMBER() OVER (PARTITION BY page_number ORDER BY passage_number ASC) BEFORE applying
--      the global LIMIT, then re-orders by (page_number ASC, passage_number ASC).
--   5. Authorized physical page count independent of returned rows (G3): companion
--      get_assistant_document_page_summary returns (document_id, max_page, passage_count)
--      for authorized indexed documents (0 rows for unauthorized/deleted/unindexed docs).

create or replace function public.get_assistant_document_pages(
  p_document_id uuid,
  p_pages integer[],
  p_chapter_id uuid default null,
  p_limit integer default 12
)
returns table (
  document_id uuid,
  title text,
  page_number integer,
  passage_number integer,
  passage text,
  mime_type text,
  extraction_method text,
  storage_version text,
  page_total_passages integer,
  document_max_page integer
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
  v_limit integer := least(greatest(coalesce(p_limit, 12), 1), 12);
  v_valid_pages integer[];
begin
  if v_account_id is null or p_document_id is null or p_pages is null then
    return;
  end if;

  if cardinality(p_pages) not between 1 and 3 then
    return;
  end if;

  if exists (
    select 1
    from unnest(p_pages) as pg
    where pg is null or pg not between 1 and 500
  ) then
    return;
  end if;

  select array_agg(distinct pg order by pg)
  into v_valid_pages
  from unnest(p_pages) as pg;

  if v_valid_pages is null or cardinality(v_valid_pages) not between 1 and 3 then
    return;
  end if;

  return query
    with authorized_doc as (
      select d.id, d.title, d.mime_type
      from public.library_documents d
      where d.id = p_document_id
        and d.owner_id = v_account_id
        and course_ai.workspace_visible(d.storage_path)
        and (
          p_chapter_id is null
          or exists (
            select 1
            from public.chapter_documents cd
            where cd.owner_id = v_account_id
              and cd.chapter_id = p_chapter_id
              and cd.document_id = d.id
          )
        )
    ),
    doc_max as (
      select max(p.page_number)::integer as max_page
      from public.document_pdf_passages p
      join authorized_doc d on d.id = p.document_id
      where p.owner_id = v_account_id
    ),
    ranked as (
      select
        p.document_id,
        d.title,
        p.page_number,
        p.passage_number,
        p.passage,
        d.mime_type,
        p.extraction_method,
        p.storage_version,
        row_number() over (partition by p.page_number order by p.passage_number asc) as rn_in_page,
        count(*) over (partition by p.page_number)::integer as page_total_passages,
        coalesce(dm.max_page, p.page_number)::integer as document_max_page
      from public.document_pdf_passages p
      join authorized_doc d on d.id = p.document_id
      cross join doc_max dm
      where p.owner_id = v_account_id
        and p.page_number = any(v_valid_pages)
    ),
    balanced as (
      select
        r.document_id,
        r.title,
        r.page_number,
        r.passage_number,
        r.passage,
        r.mime_type,
        r.extraction_method,
        r.storage_version,
        r.page_total_passages,
        r.document_max_page
      from ranked r
      order by r.rn_in_page asc, r.page_number asc, r.passage_number asc
      limit v_limit
    )
    select
      b.document_id,
      b.title,
      b.page_number,
      b.passage_number,
      b.passage,
      b.mime_type,
      b.extraction_method,
      b.storage_version,
      b.page_total_passages,
      b.document_max_page
    from balanced b
    order by b.page_number asc, b.passage_number asc;
end;
$$;

revoke all on function public.get_assistant_document_pages(uuid, integer[], uuid, integer)
  from public, anon, service_role;
grant execute on function public.get_assistant_document_pages(uuid, integer[], uuid, integer)
  to authenticated;

create or replace function public.get_assistant_document_page_summary(
  p_document_id uuid,
  p_chapter_id uuid default null
)
returns table (
  document_id uuid,
  max_page integer,
  passage_count integer
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
begin
  if v_account_id is null or p_document_id is null then
    return;
  end if;

  return query
    select
      d.id as document_id,
      max(p.page_number)::integer as max_page,
      count(*)::integer as passage_count
    from public.library_documents d
    join public.document_pdf_passages p
      on p.owner_id = v_account_id
     and p.document_id = d.id
    where d.id = p_document_id
      and d.owner_id = v_account_id
      and course_ai.workspace_visible(d.storage_path)
      and (
        p_chapter_id is null
        or exists (
          select 1
          from public.chapter_documents cd
          where cd.owner_id = v_account_id
            and cd.chapter_id = p_chapter_id
            and cd.document_id = d.id
        )
      )
    group by d.id
    having count(*) > 0;
end;
$$;

revoke all on function public.get_assistant_document_page_summary(uuid, uuid)
  from public, anon, service_role;
grant execute on function public.get_assistant_document_page_summary(uuid, uuid)
  to authenticated;
