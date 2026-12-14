-- Phase 5 Slice 3: Retrieval completeness (bounded neighboring passages) and
-- corrective accent/stem-folded lexical fallback.
-- Strictly additive, security invoker, fail-closed on assistant_internal.live_actor() + workspace_visible.

create function public.get_assistant_passage_neighbors(
  p_anchors jsonb,
  p_chapter_id uuid default null
)
returns table (
  anchor_document_id uuid,
  anchor_page_number integer,
  anchor_passage_number integer,
  relation text,
  document_id uuid,
  page_number integer,
  passage_number integer,
  passage text,
  extraction_method text
)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
begin
  if v_account_id is null then
    return;
  end if;

  if p_anchors is null or jsonb_typeof(p_anchors) is distinct from 'array' then
    return;
  end if;
  if jsonb_array_length(p_anchors) not between 1 and 6 or octet_length(p_anchors::text) > 4096 then
    return;
  end if;

  return query
    with raw_anchors as (
      select distinct
        case
          when (elem ->> 'document_id') ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
          then (elem ->> 'document_id')::uuid
        end as doc_id,
        case
          when (elem ->> 'page_number') ~ '^[0-9]{1,3}$'
          then (elem ->> 'page_number')::integer
        end as pg_num,
        case
          when (elem ->> 'passage_number') ~ '^[0-9]{1,4}$'
          then (elem ->> 'passage_number')::integer
        end as pass_num
      from jsonb_array_elements(p_anchors) as elem
      where jsonb_typeof(elem) = 'object'
    ),
    valid_anchors as (
      select a.doc_id, a.pg_num, a.pass_num
      from raw_anchors a
      join public.library_documents d on d.id = a.doc_id
      where a.doc_id is not null
        and a.pg_num between 1 and 500
        and a.pass_num between 1 and 1000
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
    neighbor_slots as (
      select a.doc_id, a.pg_num, a.pass_num, 'prev_same_page'::text as rel, a.pg_num as target_pg, a.pass_num - 1 as target_pass
      from valid_anchors a
      where a.pass_num > 1
      union all
      select a.doc_id, a.pg_num, a.pass_num, 'next_same_page'::text as rel, a.pg_num as target_pg, a.pass_num + 1 as target_pass
      from valid_anchors a
      where a.pass_num < 1000
      union all
      select a.doc_id, a.pg_num, a.pass_num, 'next_page_start'::text as rel, a.pg_num + 1 as target_pg, 1 as target_pass
      from valid_anchors a
      where a.pg_num < 500
    )
    select
      s.doc_id as anchor_document_id,
      s.pg_num as anchor_page_number,
      s.pass_num as anchor_passage_number,
      s.rel as relation,
      p.document_id,
      p.page_number,
      p.passage_number,
      p.passage,
      p.extraction_method
    from neighbor_slots s
    join public.document_pdf_passages p
      on p.owner_id = v_account_id
      and p.document_id = s.doc_id
      and p.page_number = s.target_pg
      and p.passage_number = s.target_pass
    order by
      s.doc_id asc,
      s.pg_num asc,
      s.pass_num asc,
      s.rel asc,
      p.page_number asc,
      p.passage_number asc
    limit 18;
end;
$$;

create function public.search_assistant_passages_corrective(
  p_folded_terms text[],
  p_document_id uuid default null,
  p_chapter_id uuid default null,
  p_document_ids uuid[] default null,
  p_limit integer default 20
)
returns table (
  document_id uuid,
  title text,
  page_number integer,
  passage_number integer,
  passage text,
  mime_type text,
  extraction_method text,
  lexical_score double precision,
  dense_score double precision,
  lexical_rank integer,
  dense_rank integer
)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
  v_clean_terms text[];
  v_or_expr text;
  v_and_expr text;
  v_or_tsq tsquery;
  v_and_tsq tsquery;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 20);
begin
  if v_account_id is null then
    return;
  end if;

  if p_document_id is null and p_chapter_id is null and p_document_ids is null then
    return;
  end if;
  if p_document_ids is not null and cardinality(p_document_ids) not between 1 and 5 then
    return;
  end if;
  if p_folded_terms is null or cardinality(p_folded_terms) not between 1 and 8 then
    return;
  end if;

  select array_agg(distinct t order by t)
  into v_clean_terms
  from unnest(p_folded_terms) as t
  where t ~ '^[a-z0-9]{3,24}$';

  if v_clean_terms is null or cardinality(v_clean_terms) = 0 then
    return;
  end if;

  select
    string_agg(case when char_length(t) >= 4 then t || ':*' else t end, ' | '),
    string_agg(case when char_length(t) >= 4 then t || ':*' else t end, ' & ')
  into v_or_expr, v_and_expr
  from unnest(v_clean_terms) as t;

  v_or_tsq := to_tsquery('simple'::regconfig, v_or_expr);
  v_and_tsq := to_tsquery('simple'::regconfig, v_and_expr);

  return query
    with scoped_docs as (
      select distinct d.id, d.title, d.mime_type
      from public.library_documents d
      where d.owner_id = v_account_id
        and course_ai.workspace_visible(d.storage_path)
        and (p_document_id is null or d.id = p_document_id)
        and (p_document_ids is null or d.id = any(p_document_ids))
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
    scored as (
      select
        p.document_id as doc_id,
        sd.title as doc_title,
        p.page_number as pg_num,
        p.passage_number as pass_num,
        p.passage as pass_text,
        sd.mime_type as doc_mime,
        p.extraction_method as ext_method,
        (
          ts_rank_cd(fv.vec, v_or_tsq)::double precision
          + case
              when cardinality(v_clean_terms) > 1 and fv.vec @@ v_and_tsq
              then 0.5 * ts_rank_cd(fv.vec, v_and_tsq)::double precision
              else 0.0::double precision
            end
        ) as lex_score
      from public.document_pdf_passages p
      join scoped_docs sd on sd.id = p.document_id
      cross join lateral (
        select to_tsvector(
          'simple'::regconfig,
          translate(
            lower(normalize(p.passage, NFC)),
            'àâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
            'aaaaaaceeeeiiiinooooouuuuyy'
          )
        ) as vec
      ) fv
      where p.owner_id = v_account_id
        and fv.vec @@ v_or_tsq
      order by lex_score desc, p.document_id asc, p.page_number asc, p.passage_number asc
      limit v_limit
    )
    select
      s.doc_id as document_id,
      s.doc_title as title,
      s.pg_num as page_number,
      s.pass_num as passage_number,
      s.pass_text as passage,
      s.doc_mime as mime_type,
      s.ext_method as extraction_method,
      s.lex_score as lexical_score,
      null::double precision as dense_score,
      row_number() over (order by s.lex_score desc, s.doc_id asc, s.pg_num asc, s.pass_num asc)::integer as lexical_rank,
      null::integer as dense_rank
    from scored s
    order by s.lex_score desc, s.doc_id asc, s.pg_num asc, s.pass_num asc;
end;
$$;

create function public.discover_assistant_documents_corrective(
  p_folded_terms text[],
  p_limit integer default 6
)
returns table (
  document_id uuid,
  title text,
  file_name text,
  subject_name text,
  match_score double precision,
  passage_hits integer,
  metadata_match boolean,
  has_passages boolean
)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
  v_clean_terms text[];
  v_or_expr text;
  v_and_expr text;
  v_or_tsq tsquery;
  v_and_tsq tsquery;
  v_limit integer := least(greatest(coalesce(p_limit, 6), 1), 10);
begin
  if v_account_id is null then
    return;
  end if;
  if p_folded_terms is null or cardinality(p_folded_terms) not between 1 and 8 then
    return;
  end if;

  select array_agg(distinct t order by t)
  into v_clean_terms
  from unnest(p_folded_terms) as t
  where t ~ '^[a-z0-9]{3,24}$';

  if v_clean_terms is null or cardinality(v_clean_terms) = 0 then
    return;
  end if;

  select
    string_agg(case when char_length(t) >= 4 then t || ':*' else t end, ' | '),
    string_agg(case when char_length(t) >= 4 then t || ':*' else t end, ' & ')
  into v_or_expr, v_and_expr
  from unnest(v_clean_terms) as t;

  v_or_tsq := to_tsquery('simple'::regconfig, v_or_expr);
  v_and_tsq := to_tsquery('simple'::regconfig, v_and_expr);

  return query
    with visible_docs as (
      select
        d.id as doc_id,
        d.title as doc_title,
        d.file_name as doc_file_name,
        coalesce(d.subject_name, 'No subject') as doc_subject_name,
        d.created_at as doc_created_at,
        coalesce((
          select string_agg(c.title, ' ')
          from public.chapter_documents cd
          join public.chapters c
            on c.owner_id = cd.owner_id and c.id = cd.chapter_id
          where cd.owner_id = v_account_id and cd.document_id = d.id
        ), '') as chapter_titles
      from public.library_documents d
      where d.owner_id = v_account_id
        and course_ai.workspace_visible(d.storage_path)
    ),
    passage_folded as (
      select
        p.document_id as doc_id,
        max(
          ts_rank_cd(fv.vec, v_or_tsq)::double precision
          + case
              when cardinality(v_clean_terms) > 1 and fv.vec @@ v_and_tsq
              then 0.5 * ts_rank_cd(fv.vec, v_and_tsq)::double precision
              else 0.0::double precision
            end
        ) as lex_score,
        count(*)::integer as hit_count
      from public.document_pdf_passages p
      join visible_docs vd on vd.doc_id = p.document_id
      cross join lateral (
        select to_tsvector(
          'simple'::regconfig,
          translate(
            lower(normalize(p.passage, NFC)),
            'àâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
            'aaaaaaceeeeiiiinooooouuuuyy'
          )
        ) as vec
      ) fv
      where p.owner_id = v_account_id
        and fv.vec @@ v_or_tsq
      group by p.document_id
    ),
    metadata_folded as (
      select
        vd.doc_id,
        case
          when mv.vec @@ v_or_tsq
          then ts_rank_cd(mv.vec, v_or_tsq)::double precision
          else 0.0::double precision
        end as meta_score
      from visible_docs vd
      cross join lateral (
        select to_tsvector(
          'simple'::regconfig,
          regexp_replace(
            translate(
              lower(normalize(
                coalesce(vd.doc_title, '') || ' '
                || coalesce(vd.doc_file_name, '') || ' '
                || coalesce(vd.doc_subject_name, '') || ' '
                || vd.chapter_titles,
                NFC
              )),
              'àâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
              'aaaaaaceeeeiiiinooooouuuuyy'
            ),
            '[._/\-]+',
            ' ',
            'g'
          )
        ) as vec
      ) mv
    ),
    scored as (
      select
        vd.doc_id,
        vd.doc_title,
        vd.doc_file_name,
        vd.doc_subject_name,
        vd.doc_created_at,
        (
          coalesce(pf.lex_score, 0.0::double precision) * 1.0
          + coalesce(mf.meta_score, 0.0::double precision) * 0.55
          + least(coalesce(pf.hit_count, 0), 5)::double precision * 0.02
        ) as combined_score,
        coalesce(pf.hit_count, 0)::integer as total_hits,
        (coalesce(mf.meta_score, 0.0::double precision) > 0.0) as is_meta_match,
        exists (
          select 1
          from public.document_pdf_passages p
          where p.owner_id = v_account_id and p.document_id = vd.doc_id
        ) as is_indexed
      from visible_docs vd
      left join passage_folded pf on pf.doc_id = vd.doc_id
      left join metadata_folded mf on mf.doc_id = vd.doc_id
    )
    select
      s.doc_id as document_id,
      s.doc_title as title,
      s.doc_file_name as file_name,
      s.doc_subject_name as subject_name,
      s.combined_score as match_score,
      s.total_hits as passage_hits,
      s.is_meta_match as metadata_match,
      s.is_indexed as has_passages
    from scored s
    where s.combined_score > 0.0
    order by
      s.combined_score desc,
      s.total_hits desc,
      s.is_meta_match desc,
      s.doc_created_at desc,
      s.doc_id asc
    limit v_limit;
end;
$$;

revoke all on function public.get_assistant_passage_neighbors(jsonb, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.get_assistant_passage_neighbors(jsonb, uuid)
  to authenticated;

revoke all on function public.search_assistant_passages_corrective(text[], uuid, uuid, uuid[], integer)
  from public, anon, authenticated, service_role;
grant execute on function public.search_assistant_passages_corrective(text[], uuid, uuid, uuid[], integer)
  to authenticated;

revoke all on function public.discover_assistant_documents_corrective(text[], integer)
  from public, anon, authenticated, service_role;
grant execute on function public.discover_assistant_documents_corrective(text[], integer)
  to authenticated;
