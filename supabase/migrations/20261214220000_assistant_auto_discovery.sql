-- Phase 5 Slice 1: Automatic document discovery across a student's visible library.
-- Strictly additive, security invoker, and fail-closed on owner_id + course_ai.workspace_visible.

create function public.discover_assistant_documents(
  p_query text,
  p_embedding text default null,
  p_limit integer default 6,
  p_boost_all_terms boolean default true,
  p_document_ids uuid[] default null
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
  v_trimmed text;
  v_terms tsquery;
  v_and_terms tsquery;
  v_meta_query text;
  v_meta_terms tsquery;
  v_has_terms boolean := false;
  v_has_and_terms boolean := false;
  v_has_meta_terms boolean := false;
  v_query_vector extensions.vector(384);
  v_limit integer := least(greatest(coalesce(p_limit, 6), 1), 10);
begin
  if v_account_id is null then
    return;
  end if;

  v_trimmed := btrim(coalesce(p_query, ''));
  if char_length(v_trimmed) not between 1 and 300 then
    return;
  end if;

  if p_document_ids is not null and cardinality(p_document_ids) not between 1 and 10 then
    return;
  end if;

  if p_embedding is not null then
    if octet_length(p_embedding) not between 1 and 12000 then
      raise exception using errcode = '22023', message = 'Expected a bounded query embedding';
    end if;
    v_query_vector := p_embedding::extensions.vector(384);
    if extensions.vector_norm(v_query_vector) = 0 then
      raise exception using errcode = '22023', message = 'Query embedding cannot be zero';
    end if;
  end if;

  v_terms := websearch_to_tsquery('simple'::regconfig, v_trimmed);
  v_has_terms := querytree(v_terms) not in ('', 'T');

  if coalesce(p_boost_all_terms, true) and v_has_terms then
    v_and_terms := websearch_to_tsquery(
      'simple'::regconfig,
      regexp_replace(v_trimmed, '\s+OR\s+', ' ', 'g')
    );
    v_has_and_terms := querytree(v_and_terms) not in ('', 'T');
  end if;

  -- Preserve uppercase OR operator while folding French accents for metadata lookup.
  v_meta_query := translate(
    normalize(v_trimmed, NFC),
    'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
    'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
  );
  v_meta_terms := websearch_to_tsquery('simple'::regconfig, v_meta_query);
  v_has_meta_terms := querytree(v_meta_terms) not in ('', 'T');

  if not v_has_terms and not v_has_meta_terms and v_query_vector is null then
    return;
  end if;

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
        and (p_document_ids is null or d.id = any(p_document_ids))
    ),
    passage_lexical as (
      select
        p.document_id as doc_id,
        max(
          ts_rank_cd(p.search_terms, v_terms)::double precision
          + case
              when v_has_and_terms and p.search_terms @@ v_and_terms
              then 0.5 * ts_rank_cd(p.search_terms, v_and_terms)::double precision
              else 0.0
            end
        ) as lex_score,
        count(*)::integer as hit_count
      from public.document_pdf_passages p
      join visible_docs vd on vd.doc_id = p.document_id
      where v_has_terms
        and p.owner_id = v_account_id
        and p.search_terms @@ v_terms
      group by p.document_id
    ),
    passage_semantic as (
      select
        s.doc_id,
        max(greatest(0.0::double precision, 1.0::double precision - s.distance)) as sem_score,
        count(*)::integer as sem_hits
      from (
        select
          p.document_id as doc_id,
          (p.embedding operator(extensions.<=>) v_query_vector)::double precision as distance
        from public.document_pdf_passages p
        join visible_docs vd on vd.doc_id = p.document_id
        where v_query_vector is not null
          and p.owner_id = v_account_id
          and p.embedding is not null
        order by distance asc, p.document_id, p.page_number, p.passage_number
        limit 20
      ) s
      where s.distance < 0.45
      group by s.doc_id
    ),
    metadata_scores as (
      select
        vd.doc_id,
        case
          when v_has_meta_terms and m.meta_vec @@ v_meta_terms
          then ts_rank_cd(m.meta_vec, v_meta_terms)::double precision
          else 0.0::double precision
        end as meta_score
      from visible_docs vd
      cross join lateral (
        select to_tsvector(
          'simple'::regconfig,
          regexp_replace(
            translate(
              normalize(
                coalesce(vd.doc_title, '') || ' '
                || coalesce(vd.doc_file_name, '') || ' '
                || coalesce(vd.doc_subject_name, '') || ' '
                || vd.chapter_titles,
                NFC
              ),
              'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
              'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
            ),
            '[._/\-]+',
            ' ',
            'g'
          )
        ) as meta_vec
      ) m
    ),
    scored as (
      select
        vd.doc_id,
        vd.doc_title,
        vd.doc_file_name,
        vd.doc_subject_name,
        vd.doc_created_at,
        (
          coalesce(pl.lex_score, 0.0::double precision) * 1.0
          + coalesce(ps.sem_score, 0.0::double precision) * 0.85
          + coalesce(ms.meta_score, 0.0::double precision) * 0.55
          + least(coalesce(pl.hit_count, 0) + coalesce(ps.sem_hits, 0), 5)::double precision * 0.02
        ) as combined_score,
        (coalesce(pl.hit_count, 0) + coalesce(ps.sem_hits, 0))::integer as total_hits,
        (coalesce(ms.meta_score, 0.0::double precision) > 0.0) as is_meta_match,
        exists (
          select 1
          from public.document_pdf_passages p
          where p.owner_id = v_account_id and p.document_id = vd.doc_id
        ) as is_indexed
      from visible_docs vd
      left join passage_lexical pl on pl.doc_id = vd.doc_id
      left join passage_semantic ps on ps.doc_id = vd.doc_id
      left join metadata_scores ms on ms.doc_id = vd.doc_id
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

create function public.search_assistant_library(
  p_query text,
  p_document_ids uuid[],
  p_embedding text default null,
  p_limit integer default 10
)
returns table (
  document_id uuid,
  title text,
  page_number integer,
  passage_number integer,
  passage text,
  mime_type text,
  extraction_method text
)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_account_id uuid := assistant_internal.live_actor();
  v_trimmed text;
  v_terms tsquery;
  v_has_terms boolean := false;
  v_query_vector extensions.vector(384);
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 20);
begin
  if v_account_id is null then
    return;
  end if;

  v_trimmed := btrim(coalesce(p_query, ''));
  if char_length(v_trimmed) not between 1 and 300 then
    return;
  end if;

  if p_document_ids is not null and cardinality(p_document_ids) not between 1 and 10 then
    return;
  end if;

  if p_document_ids is null or cardinality(p_document_ids) not between 1 and 5 then
    return;
  end if;

  if p_embedding is not null then
    if octet_length(p_embedding) not between 1 and 12000 then
      raise exception using errcode = '22023', message = 'Expected a bounded query embedding';
    end if;
    v_query_vector := p_embedding::extensions.vector(384);
    if extensions.vector_norm(v_query_vector) = 0 then
      raise exception using errcode = '22023', message = 'Query embedding cannot be zero';
    end if;
  end if;

  v_terms := websearch_to_tsquery('simple'::regconfig, v_trimmed);
  v_has_terms := querytree(v_terms) not in ('', 'T');

  if not v_has_terms and v_query_vector is null then
    return;
  end if;

  if v_query_vector is null then
    return query
      with allowed_docs as (
        select distinct d.id, d.title, d.mime_type
        from public.library_documents d
        join unnest(p_document_ids) as req(doc_id) on req.doc_id = d.id
        where d.owner_id = v_account_id
          and course_ai.workspace_visible(d.storage_path)
      )
      select
        p.document_id,
        ad.title,
        p.page_number,
        p.passage_number,
        p.passage,
        ad.mime_type,
        p.extraction_method
      from public.document_pdf_passages p
      join allowed_docs ad on ad.id = p.document_id
      where p.owner_id = v_account_id
        and p.search_terms @@ v_terms
      order by ts_rank_cd(p.search_terms, v_terms) desc, p.document_id, p.page_number, p.passage_number
      limit v_limit;
    return;
  end if;

  return query
    with allowed_docs as (
      select distinct d.id, d.title, d.mime_type
      from public.library_documents d
      join unnest(p_document_ids) as req(doc_id) on req.doc_id = d.id
      where d.owner_id = v_account_id
        and course_ai.workspace_visible(d.storage_path)
    ),
    keyword as (
      select
        p.document_id,
        p.page_number,
        p.passage_number,
        row_number() over (
          order by ts_rank_cd(p.search_terms, v_terms) desc, p.document_id, p.page_number, p.passage_number
        ) as position
      from public.document_pdf_passages p
      join allowed_docs ad on ad.id = p.document_id
      where v_has_terms
        and p.owner_id = v_account_id
        and p.search_terms @@ v_terms
      order by ts_rank_cd(p.search_terms, v_terms) desc, p.document_id, p.page_number, p.passage_number
      limit 20
    ),
    closest as (
      select
        p.document_id,
        p.page_number,
        p.passage_number,
        (p.embedding operator(extensions.<=>) v_query_vector) as distance
      from public.document_pdf_passages p
      join allowed_docs ad on ad.id = p.document_id
      where p.owner_id = v_account_id
        and p.embedding is not null
      order by distance asc, p.document_id, p.page_number, p.passage_number
      limit 20
    ),
    candidates as (
      select k.document_id, k.page_number, k.passage_number, k.position
      from keyword k
      union all
      select
        c.document_id,
        c.page_number,
        c.passage_number,
        row_number() over (order by c.distance asc, c.document_id, c.page_number, c.passage_number)
      from closest c
    ),
    ranked as (
      select
        c.document_id,
        c.page_number,
        c.passage_number,
        sum(1.0 / (60 + c.position)) as score
      from candidates c
      group by c.document_id, c.page_number, c.passage_number
    )
    select
      p.document_id,
      ad.title,
      p.page_number,
      p.passage_number,
      p.passage,
      ad.mime_type,
      p.extraction_method
    from ranked r
    join public.document_pdf_passages p
      on p.owner_id = v_account_id
      and p.document_id = r.document_id
      and p.page_number = r.page_number
      and p.passage_number = r.passage_number
    join allowed_docs ad on ad.id = p.document_id
    order by r.score desc, p.document_id, p.page_number, p.passage_number
    limit v_limit;
end;
$$;

revoke all on function public.discover_assistant_documents(text, text, integer, boolean, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.discover_assistant_documents(text, text, integer, boolean, uuid[])
  to authenticated;

revoke all on function public.search_assistant_library(text, uuid[], text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.search_assistant_library(text, uuid[], text, integer)
  to authenticated;
