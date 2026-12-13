create function public.search_assistant_document_hybrid(
  p_document_id uuid, p_query text, p_embedding text, p_limit integer default 10
)
returns table (
  document_id uuid, title text, page_number integer, passage_number integer,
  passage text, mime_type text, extraction_method text
)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  query_vector extensions.vector(384);
begin
  if p_query is null or char_length(btrim(p_query)) not between 1 and 300 then
    return;
  end if;
  if p_embedding is null or octet_length(p_embedding) not between 1 and 12000 then
    raise exception using errcode = '22023', message = 'Expected a bounded query embedding';
  end if;
  query_vector := p_embedding::extensions.vector(384);
  if extensions.vector_norm(query_vector) = 0 then
    raise exception using errcode = '22023', message = 'Query embedding cannot be zero';
  end if;

  return query
    with keyword as (
      select k.page_number, k.passage_number, k.position
      from public.search_assistant_document(p_document_id, p_query, 20)
        with ordinality k(document_id, title, page_number, passage_number, passage, mime_type, extraction_method, position)
    ), closest as (
      select p.page_number, p.passage_number, p.embedding operator(extensions.<=>) query_vector as distance
      from public.document_pdf_passages p
      where p.owner_id = (select auth.uid()) and p.document_id = p_document_id and p.embedding is not null
      order by distance, p.page_number, p.passage_number
      limit 20
    ), candidates as (
      select * from keyword
      union all
      select c.page_number, c.passage_number,
        row_number() over (order by c.distance, c.page_number, c.passage_number)
      from closest c
    ), ranked as (
      select c.page_number, c.passage_number, sum(1.0 / (60 + c.position)) as score
      from candidates c
      group by c.page_number, c.passage_number
    )
    select p.document_id, d.title, p.page_number, p.passage_number, p.passage, d.mime_type, p.extraction_method
    from ranked r
    join public.document_pdf_passages p on p.owner_id = (select auth.uid()) and p.document_id = p_document_id
      and p.page_number = r.page_number and p.passage_number = r.passage_number
    join public.library_documents d on d.owner_id = p.owner_id and d.id = p.document_id
    order by r.score desc, p.page_number, p.passage_number
    limit least(greatest(coalesce(p_limit, 10), 1), 20);
end;
$$;

revoke all on function public.search_assistant_document_hybrid(uuid, text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.search_assistant_document_hybrid(uuid, text, text, integer) to authenticated;
