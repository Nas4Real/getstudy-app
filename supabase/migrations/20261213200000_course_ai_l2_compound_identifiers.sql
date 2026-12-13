-- Karpathy Experiment E8 (L2 compound sheet+item identifier resolution):
-- 1. Extract explicit sheet headers (TD/TP, including TD4 / TD N° 4 / TP 1) via
--    course_ai.sheet_identifier(text) and propagate contiguous sheet membership across
--    multi-page TD/TP sheets via course_ai.compute_sheet_labels(text[]) (stopping at
--    k/k sheet-end markers or new Chapitre headers).
-- 2. Extend course_ai.identifier(text) to recognize single sheets ('td 4') and
--    compound sheet+item queries ('td 2 :: exercice 1') while preserving exact
--    item-only behavior and fail-closed '?' ambiguity guards.
-- 3. Resolve compound ('sheet :: item'), sheet-only ('td N'/'tp N'), and item-only
--    queries deterministically in course_ai.finish_run.

create or replace function course_ai.sheet_identifier(body text) returns text
language sql stable strict set search_path = '' as $$
  with matches as (
    select distinct m[1] || ' ' || rtrim(m[2], '.,:;!?') as sheet
    from regexp_matches(
      left(lower(extensions.unaccent(body)), 260),
      '\m(td|tp)(?:(?:\s+n[°o]|\s*n°)\s*|\s*)([0-9][^[:space:])\]]*)',
      'g'
    ) m
    where rtrim(m[2], '.,:;!?') ~ '^[0-9]+(\.[0-9]+)*[a-z]?$'
  )
  select case when count(*) = 1 then min(sheet) else null end
  from matches
$$;

revoke all on function course_ai.sheet_identifier(text) from public, anon, authenticated;
grant execute on function course_ai.sheet_identifier(text) to service_role;

create or replace function course_ai.compute_sheet_labels(p_bodies text[]) returns text[]
language plpgsql stable strict set search_path = '' as $$
declare
  n integer := coalesce(array_length(p_bodies, 1), 0);
  res text[] := '{}'::text[];
  active_sheet text := null;
  cur_sheet text;
  hdr text;
  body text;
  i integer;
begin
  for i in 1 .. n loop
    body := coalesce(p_bodies[i], '');
    hdr := course_ai.sheet_identifier(body);
    if hdr is not null then
      active_sheet := hdr;
      cur_sheet := hdr;
    elsif left(lower(extensions.unaccent(body)), 260) ~ '\mchapitre\s+(?:n[°o]\s*)?[0-9]' then
      active_sheet := null;
      cur_sheet := null;
    else
      cur_sheet := active_sheet;
    end if;

    res := array_append(res, cur_sheet);

    -- Reset active_sheet after explicit sheet-end pagination (e.g. 2/2, 3/3, page 4 / 4)
    -- in the page header/footer without matching dates like 02/02/2020.
    if cur_sheet is not null
       and (left(body, 260) || E'\n' || right(body, 180)) ~* '(?:^|[^0-9/])(?:page\s+)?([1-9][0-9]?)\s*/\s*\1(?:$|[^0-9/])'
    then
      active_sheet := null;
    end if;
  end loop;
  return res;
end $$;

revoke all on function course_ai.compute_sheet_labels(text[]) from public, anon, authenticated;
grant execute on function course_ai.compute_sheet_labels(text[]) to service_role;

alter table course_ai.pages
  add column if not exists sheet_label text;

create index if not exists course_ai_pages_source_sheet_idx
  on course_ai.pages (source_id, sheet_label, page);

with ordered as (
  select
    source_id,
    array_agg(page order by page) as pages,
    course_ai.compute_sheet_labels(array_agg(body order by page)) as sheets
  from course_ai.pages
  group by source_id
),
expanded as (
  select
    o.source_id,
    u.page,
    u.sheet_label
  from ordered o,
    lateral unnest(o.pages, o.sheets) as u(page, sheet_label)
)
update course_ai.pages p
set sheet_label = e.sheet_label
from expanded e
where p.source_id = e.source_id
  and p.page = e.page;

create or replace function course_ai.identifier(body text) returns text
language sql stable strict set search_path = '' as $$
  with norm as (
    select lower(extensions.unaccent(body)) as txt
  ),
  sheets as (
    select m[1] as kind, m[2] as plural, rtrim(m[3], '.,:;!?') as token
    from norm,
      regexp_matches(
        norm.txt,
        '\m(td|tp)(s?)(?:(?:\s+n[°o]|\s*n°)\s*|\s*)([0-9][^[:space:])\]]*)',
        'g'
      ) m
  ),
  items as (
    select m[1] as kind, m[2] as plural, rtrim(m[3], '.,:;!?') as token
    from norm,
      regexp_matches(
        norm.txt,
        '\m(exercice|theoreme|chapitre|definition|proposition|lemme|figure|formule)(s?)\s+(?:n[°o]\s*)?([0-9][^[:space:])\]]*)',
        'g'
      ) m
  ),
  summary as (
    select
      (select count(*) from sheets) as sheet_cnt,
      (select count(*) from items) as item_cnt,
      (select bool_or(plural <> '' or token !~ '^[0-9]+(\.[0-9]+)*[a-z]?$') from sheets) as sheet_bad,
      (select bool_or(plural <> '' or token !~ '^[0-9]+(\.[0-9]+)*[a-z]?$') from items) as item_bad,
      (select min(kind || ' ' || token) from sheets) as sheet_val,
      (select min(kind || ' ' || token) from items) as item_val,
      (select txt ~ '\m[0-9]+(\.[0-9]+)*[a-z]?([,;]?\s+(et\s+|ou\s+)?[0-9]|\s+[a-z]\M)' from norm) as multi_num
  )
  select case
    when sheet_cnt = 0 and item_cnt = 0 then null
    when multi_num
      or coalesce(sheet_bad, false)
      or coalesce(item_bad, false)
      or sheet_cnt > 1
      or item_cnt > 1
      then '?'
    when sheet_cnt = 1 and item_cnt = 1 then sheet_val || ' :: ' || item_val
    when sheet_cnt = 1 then sheet_val
    else item_val
  end
  from summary
$$;

revoke all on function course_ai.identifier(text) from public, anon, authenticated;
grant execute on function course_ai.identifier(text) to service_role;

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
  p_bodies text[];
  sheet_labels text[];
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

  p_bodies := array(
    select coalesce(t.val->>'text', '')
    from jsonb_array_elements(p_result->'pages') with ordinality as t(val, ord)
    order by t.ord
  );
  sheet_labels := course_ai.compute_sheet_labels(p_bodies);

  for item in select value from jsonb_array_elements(p_result->'pages') loop
    n := n + 1;
    body := item->>'text';
    total := total + length(body);
    if (item->>'page')::int is distinct from n or total > 500000 then raise exception 'invalid pages'; end if;
    insert into course_ai.pages(source_id, page, label, body, quality, sheet_label)
      values (sid, n, item->>'label', body, item->>'quality', sheet_labels[n]);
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
  sheet_part text;
  item_part text;
begin
  -- Same lock order as retirement. Never lock a job while waiting for its
  -- Storage row. All retrieval here is local, with no external I/O.
  perform 1 from course_ai.run_jobs j
    join course_ai.sources s on s.id = j.source_id and s.owner_id = j.owner_id
    join public.documents d on d.id = s.document_id and d.owner_id = j.owner_id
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
  elsif job.query_label is not null and position(' :: ' in job.query_label) > 0 then
    sheet_part := split_part(job.query_label, ' :: ', 1);
    item_part := split_part(job.query_label, ' :: ', 2);
    hits := array(
      select id from (
        select distinct on (c.page) c.id, c.page, c.lo
        from course_ai.passages c
        join course_ai.pages pg
          on pg.source_id = c.source_id and pg.page = c.page
        where c.source_id = job.source_id
          and pg.sheet_label = sheet_part
          and (c.labels @> array[item_part] or c.label = item_part)
        order by c.page, c.lo
      ) matched_pages
      order by page, lo
      limit 2
    );
    if cardinality(hits) > 1 then outcome := 'clarify'; hits := '{}'; end if;
  elsif job.query_label is not null and job.query_label ~ '^(td|tp) ' then
    hits := array(
      select id from (
        select distinct on (c.page) c.id, c.page, c.lo
        from course_ai.passages c
        join course_ai.pages pg
          on pg.source_id = c.source_id and pg.page = c.page
        where c.source_id = job.source_id
          and pg.sheet_label = job.query_label
        order by c.page, c.lo
      ) matched_pages
      order by page, lo
      limit 6
    );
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
grant execute on function course_ai.finish_run(uuid, integer) to service_role;
