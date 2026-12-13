create extension if not exists vector with schema extensions;

alter table public.document_pdf_passages
  add column embedding extensions.vector(384)
    check (extensions.vector_norm(embedding) > 0);

grant update (embedding) on public.document_pdf_passages to service_role;

create or replace function public.replace_document_pdf_passages_with_embeddings(
  p_document_id uuid, p_storage_object_id uuid, p_storage_version text,
  p_passages jsonb, p_embeddings jsonb
)
returns integer
language plpgsql security invoker set search_path = ''
as $$
declare
  indexed_count integer;
  embedded_count integer;
begin
  if jsonb_typeof(p_passages) is distinct from 'array'
      or jsonb_typeof(p_embeddings) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Expected arrays of passages and embeddings';
  end if;
  if jsonb_array_length(p_embeddings) <> jsonb_array_length(p_passages)
      or octet_length(p_embeddings::text) > 8000000 then
    raise exception using errcode = '22023', message = 'Expected one bounded embedding per passage';
  end if;

  indexed_count := public.replace_document_pdf_passages(
    p_document_id, p_storage_object_id, p_storage_version, p_passages
  );

  update public.document_pdf_passages p set embedding = e.value::text::extensions.vector(384)
  from jsonb_array_elements(p_passages) with ordinality item(value, position)
  join jsonb_array_elements(p_embeddings) with ordinality e(value, position) using (position)
  where p.owner_id = (select d.owner_id from public.documents d where d.id = p_document_id)
    and p.document_id = p_document_id and p.storage_object_id = p_storage_object_id
    and p.page_number = (item.value ->> 'page_number')::integer
    and p.passage_number = (item.value ->> 'passage_number')::integer
    and jsonb_typeof(e.value) = 'array';

  get diagnostics embedded_count = row_count;
  if embedded_count <> indexed_count then
    raise exception using errcode = '22023', message = 'Every passage requires a valid embedding';
  end if;
  return indexed_count;
end;
$$;

revoke all on function public.replace_document_pdf_passages_with_embeddings(uuid, uuid, text, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.replace_document_pdf_passages_with_embeddings(uuid, uuid, text, jsonb, jsonb)
  to service_role;

create function public.search_chapter_pdf_hybrid(
  p_chapter_id uuid, p_query text, p_embedding text, p_document_id uuid default null, p_limit integer default 10
)
returns table (
  document_id uuid, title text, page_number integer, passage_number integer, passage text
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
    with keywords as (
      select k.document_id, k.title, k.page_number, k.passage_number, k.passage, k.rank
      from public.search_chapter_pdf_passages(p_chapter_id, p_query, p_document_id, 20)
        with ordinality k(document_id, title, page_number, passage_number, passage, rank)
    ), closest as (
      select p.document_id, d.title, p.page_number, p.passage_number, p.passage,
        p.embedding operator(extensions.<=>) query_vector as distance
      from public.chapter_documents cd
      join public.document_pdf_passages p using (owner_id, document_id)
      join public.documents d on d.owner_id = p.owner_id and d.id = p.document_id
      where cd.owner_id = (select auth.uid()) and cd.chapter_id = p_chapter_id
        and (p_document_id is null or p.document_id = p_document_id)
        and p.embedding is not null
      order by distance, p.document_id, p.page_number, p.passage_number
      limit 20
    ), semantic as (
      select c.document_id, c.title, c.page_number, c.passage_number, c.passage,
        row_number() over (order by c.distance, c.document_id, c.page_number, c.passage_number) as rank
      from closest c
    ), candidates as (
      select * from keywords
      union all
      select * from semantic
    )
    select c.document_id, c.title, c.page_number, c.passage_number, c.passage
    from candidates c
    group by c.document_id, c.title, c.page_number, c.passage_number, c.passage
    order by sum(1.0 / (60 + c.rank)) desc, c.document_id, c.page_number, c.passage_number
    limit least(greatest(coalesce(p_limit, 10), 1), 20);
end;
$$;

revoke all on function public.search_chapter_pdf_hybrid(uuid, text, text, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.search_chapter_pdf_hybrid(uuid, text, text, uuid, integer)
  to authenticated;

create function public.renew_pdf_index_job(p_job_id bigint, p_attempt integer)
returns boolean
language sql security invoker set search_path = ''
as $$
  with renewed as (
    update pgmq.q_getstudy_pdf_index q set vt = clock_timestamp() + interval '180 seconds'
    where q.msg_id = p_job_id and q.read_ct = p_attempt and q.vt > clock_timestamp()
    returning 1
  )
  select exists (select 1 from renewed);
$$;

revoke all on function public.renew_pdf_index_job(bigint, integer) from public, anon, authenticated, service_role;
grant execute on function public.renew_pdf_index_job(bigint, integer) to service_role;

create function public.publish_pdf_index_job(
  p_job_id bigint, p_attempt integer, p_passages jsonb, p_embeddings jsonb default null
)
returns integer
language plpgsql security invoker set search_path = ''
as $$
declare
  source jsonb;
  indexed_count integer;
begin
  select q.message into source from pgmq.q_getstudy_pdf_index q
  where q.msg_id = p_job_id and q.read_ct = p_attempt and q.vt > clock_timestamp()
    and p_attempt between 1 and 3
  for update;
  if not found then
    return null;
  end if;

  if p_embeddings is null then
    indexed_count := public.replace_document_pdf_passages(
      (source ->> 'document_id')::uuid, (source ->> 'storage_object_id')::uuid,
      source ->> 'storage_version', p_passages
    );
  else
    indexed_count := public.replace_document_pdf_passages_with_embeddings(
      (source ->> 'document_id')::uuid, (source ->> 'storage_object_id')::uuid,
      source ->> 'storage_version', p_passages, p_embeddings
    );
  end if;

  perform pgmq.delete('getstudy_pdf_index', p_job_id);
  return indexed_count;
end;
$$;

revoke all on function public.publish_pdf_index_job(bigint, integer, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_pdf_index_job(bigint, integer, jsonb, jsonb)
  to service_role;
