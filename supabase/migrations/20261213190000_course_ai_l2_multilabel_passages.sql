-- Karpathy Experiment E5 (L2 real-PDF multi-label passage indexing & technical token normalization):
-- 1. Extract all distinct valid singular exercise/theorem/definition labels per passage chunk
--    into course_ai.passages.labels (text[] + GIN index) so multi-exercise university TD sheets
--    match exact queries instead of collapsing to '?' (ambiguous).
-- 2. Deduplicate identifier hits by page in course_ai.finish_run so a label spanning two chunks
--    on one page returns excerpts while a label appearing on two distinct pages clarifies.
-- 3. Preserve C/C++/code angle-bracket header tokens (<string.h>, <stdio.h>) by translating
--    '<' and '>' to spaces before PostgreSQL FTS parsing (canonical page body/quotes unchanged).

create or replace function course_ai.lexical_text(body text) returns text
language sql stable strict set search_path = '' as $$
  select translate(extensions.unaccent(body), '<>', '  ')
$$;

create or replace function course_ai.passage_identifiers(body text) returns text[]
language sql stable strict set search_path = '' as $$
  select coalesce(array(
    select distinct m[1] || ' ' || rtrim(m[2], '.,:;!?')
    from regexp_matches(
      lower(extensions.unaccent(body)),
      '\m(exercice|theoreme|chapitre|definition|proposition|lemme|figure|formule)\s+(?:n[°o]\s*)?([0-9][^[:space:])\]]*)',
      'g'
    ) m
    where rtrim(m[2], '.,:;!?') ~ '^[0-9]+(\.[0-9]+)*[a-z]?$'
    order by 1
  ), '{}'::text[])
$$;

revoke all on function course_ai.lexical_text(text) from public, anon, authenticated;
grant execute on function course_ai.lexical_text(text) to service_role;

revoke all on function course_ai.passage_identifiers(text) from public, anon, authenticated;
grant execute on function course_ai.passage_identifiers(text) to service_role;

alter table course_ai.passages
  add column if not exists labels text[] not null default '{}'::text[];

create index if not exists course_ai_passages_labels_gin
  on course_ai.passages using gin (labels);

update course_ai.passages c
set
  labels = course_ai.passage_identifiers(substring(p.body from c.lo + 1 for c.hi - c.lo)),
  terms = to_tsvector('pg_catalog.french', course_ai.lexical_text(substring(p.body from c.lo + 1 for c.hi - c.lo)))
from course_ai.pages p
where p.source_id = c.source_id
  and p.page = c.page;

create or replace function course_ai.french_query(body text) returns tsquery
language sql stable strict set search_path = '' as $$
  select plainto_tsquery('pg_catalog.french', regexp_replace(
    course_ai.lexical_text(body),
    '^\s*(?:(?:peux-tu|pouvez-vous|pourrais-tu|pourriez-vous)\s+)?(?:(?:(?:m[''’]|me\s+|nous\s+)?(?:explique(?:-moi|r|z)?|definis|definir|definissez|donne(?:-moi|r|z)?|rappelle(?:-moi|r|z)?|montre(?:-moi|r|z)?|resumer?|resumez))(?:\s+|\s*[?!.:]*$)|(?:c[''’]est\s+quoi|qu[''’]est-ce\s+qu(?:e(?:\s+|$)|[''’]))(?:\s*|[?!.:]*$)|quel(?:le)?s?\s+(?:est|sont)(?:\s+(?:la\s+definition|la\s+formule|le\s+principe|le\s+role|l[''’]expression)(?:\s+(?:de\s+la|de\s+l[''’]|du|des|d[''’]|de))?)?(?:\s+|\s*[?!.:]*$)|comment\s+(?:calculer|determiner|trouver|demontrer|resoudre|fonctionne(?:nt)?)(?:\s+|\s*[?!.:]*$))',
    '', 'i'))
$$;

revoke all on function course_ai.french_query(text) from public, anon, authenticated;

create or replace function course_ai.course_ai_publish(
  p_owner uuid,
  p_document uuid,
  p_object uuid,
  p_version text,
  p_pdf text,
  p_result jsonb
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  bytes bytea;
  sid uuid;
  item jsonb;
  n integer := 0;
  body text;
  total integer := 0;
  pos integer;
  stop integer;
  piece text;
begin
  if p_pdf is null or length(p_pdf) > 6990508 then raise exception 'invalid input'; end if;
  bytes := decode(p_pdf, 'base64');
  if substring(bytes from 1 for 5) <> convert_to('%PDF-', 'UTF8')
     or encode(sha256(bytes), 'hex') is distinct from p_result->>'sha256'
     or jsonb_typeof(p_result->'pages') is distinct from 'array'
     or jsonb_array_length(p_result->'pages') not between 1 and 100
  then raise exception 'invalid extraction'; end if;

  perform 1 from public.documents d join storage.objects o on o.name = d.storage_path
    where d.id = p_document and d.owner_id = p_owner and o.bucket_id = 'study-documents'
      and o.id = p_object and o.version = p_version and o.metadata->>'mimetype' = 'application/pdf'
      and (o.metadata->>'size')::bigint = octet_length(bytes)
    for share of d, o;
  if not found then raise exception 'source changed'; end if;
  insert into course_ai.sources(owner_id, document_id, object_id, object_version, pdf, parser)
    values(p_owner, p_document, p_object, p_version, bytes, p_result->>'parser')
    on conflict (document_id, object_id, object_version) do nothing returning id into sid;
  if not found then
    select id into strict sid from course_ai.sources where document_id = p_document
      and owner_id = p_owner and object_id = p_object and object_version = p_version
      and digest = p_result->>'sha256' and parser = p_result->>'parser';
    return sid;
  end if;

  for item in select value from jsonb_array_elements(p_result->'pages') loop
    n := n + 1;
    body := item->>'text';
    total := total + length(body);
    if (item->>'page')::int is distinct from n or total > 500000 then raise exception 'invalid pages'; end if;
    insert into course_ai.pages values (sid, n, item->>'label', body, item->>'quality');
    -- Codepoint offsets, zero-based half-open. Never use a normalized string as the quote.
    pos := 0;
    while pos < length(body) loop
      stop := least(pos + 1000, length(body));
      piece := substring(body from pos + 1 for stop - pos);
      insert into course_ai.passages(source_id, page, lo, hi, label, labels, terms)
        values(
          sid, n, pos, stop,
          course_ai.identifier(piece),
          course_ai.passage_identifiers(piece),
          to_tsvector('pg_catalog.french', course_ai.lexical_text(piece))
        );
      pos := stop;
    end loop;
  end loop;
  return sid;
end $$;

revoke all on function course_ai.course_ai_publish(uuid, uuid, uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function course_ai.course_ai_publish(uuid, uuid, uuid, text, text, jsonb) to service_role;

create or replace function course_ai.finish_run(p_run uuid, p_attempt integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  job course_ai.run_jobs;
  hits uuid[] := '{}';
  outcome text;
  coverage text;
begin
  -- Same lock order as retirement. Never lock a job while waiting for its
  -- Storage row. All retrieval here is local, with no external I/O.
  perform 1 from course_ai.run_jobs j
    join course_ai.sources s on s.id = j.source_id and s.owner_id = j.owner_id
    join public.documents d on d.id = s.document_id and d.owner_id = s.owner_id
    join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
      and o.id = s.object_id and o.version = s.object_version
    where j.id = p_run and j.state = 'running' and j.attempt = p_attempt for share of o;
  if not found then return false; end if;
  select * into job from course_ai.run_jobs
    where id = p_run and state = 'running' and attempt = p_attempt for update;
  if not found then return false; end if;
  if clock_timestamp() >= job.deadline or not course_ai.can_execute(job) then
    perform course_ai.stop_job(p_run, case when clock_timestamp() >= job.deadline then 'timeout' else 'unavailable' end);
    return false;
  end if;
  if clock_timestamp() >= job.lease_until then return false; end if;
  select case when count(*) filter (where quality = 'native') = 0 then 'unsupported'
    when bool_and(quality = 'native') then 'ready' else 'partial' end
    into coverage from course_ai.pages where source_id = job.source_id;
  if job.query_label = '?' then
    outcome := 'clarify';
  elsif coverage = 'unsupported' then
    outcome := 'unsupported';
  elsif job.query_label is not null then
    hits := array(
      select id from (
        select distinct on (page) id, page, lo
        from course_ai.passages
        where source_id = job.source_id
          and (labels @> array[job.query_label] or label = job.query_label)
        order by page, lo
      ) matched_pages
      order by page, lo
      limit 2
    );
    if cardinality(hits) > 1 then outcome := 'clarify'; hits := '{}'; end if;
  else
    if numnode(job.query_terms) between 1 and 63 then
      hits := array(
        select id from course_ai.passages
        where source_id = job.source_id and job.query_terms @@ course_ai.passages.terms
        order by ts_rank_cd(course_ai.passages.terms, job.query_terms) desc, page, lo
        limit 6
      );
    end if;
  end if;
  outcome := coalesce(outcome, case when cardinality(hits) > 0 then 'excerpts'
    when coverage = 'partial' then 'unsupported' else 'no_evidence' end);

  if clock_timestamp() >= job.deadline or not course_ai.can_execute(job) then
    perform course_ai.stop_job(p_run, case when clock_timestamp() >= job.deadline then 'timeout' else 'unavailable' end);
    return false;
  end if;
  if clock_timestamp() >= job.lease_until then return false; end if;
  insert into course_ai.runs(id, owner_id, request_id, fingerprint, source_id, hits, outcome, events, admitted_at)
    values(job.id, job.owner_id, job.request_id, job.fingerprint, job.source_id, hits, outcome,
      course_ai.append_event(job.events, 'completed'), job.admitted_at);
  delete from course_ai.run_jobs where id = job.id;
  return true;
end $$;

revoke all on function course_ai.finish_run(uuid, integer) from public, anon, authenticated;
