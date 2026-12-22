-- Stage 2.2: Zero-Lock Expression GIN Index for Corrective Accent-Folded FTS
-- and Partial B-Tree Index for Semantic Vector Scans.
-- Production Rollout Note: For populated production tables (>100k passages), run the two
-- CREATE INDEX statements manually with CONCURRENTLY outside a transaction block before
-- applying the migration (IF NOT EXISTS makes the migration idempotent).

create index if not exists document_pdf_passages_folded_gin_idx
  on public.document_pdf_passages
  using gin ((
    to_tsvector(
      'simple'::regconfig,
      translate(
        normalize(passage, NFC),
        'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
        'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
      )
    )
  ));

create index if not exists document_pdf_passages_owner_doc_emb_idx
  on public.document_pdf_passages (owner_id, document_id)
  where embedding is not null;

-- Update corrective passage search to match the exact indexed expression AST
create or replace function public.search_assistant_passages_corrective(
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
language plpgsql
stable
security invoker
set search_path = ''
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
          ts_rank_cd(
            to_tsvector(
              'simple'::regconfig,
              translate(
                normalize(p.passage, NFC),
                'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
              )
            ),
            v_or_tsq
          )::double precision
          + case
              when cardinality(v_clean_terms) > 1
               and to_tsvector(
                     'simple'::regconfig,
                     translate(
                       normalize(p.passage, NFC),
                       'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                       'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
                     )
                   ) @@ v_and_tsq
              then 0.5 * ts_rank_cd(
                to_tsvector(
                  'simple'::regconfig,
                  translate(
                    normalize(p.passage, NFC),
                    'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                    'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
                  )
                ),
                v_and_tsq
              )::double precision
              else 0.0::double precision
            end
        ) as lex_score
      from public.document_pdf_passages p
      join scoped_docs sd on sd.id = p.document_id
      where p.owner_id = v_account_id
        and to_tsvector(
              'simple'::regconfig,
              translate(
                normalize(p.passage, NFC),
                'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
              )
            ) @@ v_or_tsq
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
revoke all on function public.search_assistant_passages_corrective(text[], uuid, uuid, uuid[], integer) from public, anon, service_role;
grant execute on function public.search_assistant_passages_corrective(text[], uuid, uuid, uuid[], integer) to authenticated;

-- Update corrective document discovery to match the exact indexed expression AST
create or replace function public.discover_assistant_documents_corrective(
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
language plpgsql
stable
security invoker
set search_path = ''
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
          ts_rank_cd(
            to_tsvector(
              'simple'::regconfig,
              translate(
                normalize(p.passage, NFC),
                'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
              )
            ),
            v_or_tsq
          )::double precision
          + case
              when cardinality(v_clean_terms) > 1
               and to_tsvector(
                     'simple'::regconfig,
                     translate(
                       normalize(p.passage, NFC),
                       'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                       'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
                     )
                   ) @@ v_and_tsq
              then 0.5 * ts_rank_cd(
                to_tsvector(
                  'simple'::regconfig,
                  translate(
                    normalize(p.passage, NFC),
                    'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                    'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
                  )
                ),
                v_and_tsq
              )::double precision
              else 0.0::double precision
            end
        ) as lex_score,
        count(*)::integer as hit_count
      from public.document_pdf_passages p
      join visible_docs vd on vd.doc_id = p.document_id
      where p.owner_id = v_account_id
        and to_tsvector(
              'simple'::regconfig,
              translate(
                normalize(p.passage, NFC),
                'ÀÂÄÁÃÅÇÈÉÊËÌÎÏÍÑÒÔÖÓÕÙÛÜÚÝŸàâäáãåçèéêëìîïíñòôöóõùûüúýÿ',
                'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy'
              )
            ) @@ v_or_tsq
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
        ) as total_score,
        coalesce(pf.hit_count, 0) as p_hits,
        (coalesce(mf.meta_score, 0.0) > 0.0) as meta_match,
        exists (
          select 1
          from public.document_pdf_passages p2
          where p2.owner_id = v_account_id
            and p2.document_id = vd.doc_id
        ) as doc_has_passages
      from visible_docs vd
      left join passage_folded pf on pf.doc_id = vd.doc_id
      left join metadata_folded mf on mf.doc_id = vd.doc_id
      where coalesce(pf.hit_count, 0) > 0
         or coalesce(mf.meta_score, 0.0) > 0.0
    )
    select
      s.doc_id as document_id,
      s.doc_title as title,
      s.doc_file_name as file_name,
      s.doc_subject_name as subject_name,
      s.total_score as match_score,
      s.p_hits as passage_hits,
      s.meta_match as metadata_match,
      s.doc_has_passages as has_passages
    from scored s
    order by s.total_score desc, s.doc_has_passages desc, s.doc_created_at desc, s.doc_id asc
    limit v_limit;
end;
$$;
revoke all on function public.discover_assistant_documents_corrective(text[], integer) from public, anon, service_role;
grant execute on function public.discover_assistant_documents_corrective(text[], integer) to authenticated;
