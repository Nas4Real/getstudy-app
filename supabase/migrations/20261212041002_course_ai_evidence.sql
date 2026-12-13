-- Local evidence-only pilot. The parser never receives a database credential.
create extension if not exists unaccent with schema extensions;
create schema course_ai;
revoke all on schema course_ai from public, anon, authenticated;
grant usage on schema course_ai to service_role, authenticated;

create table course_ai.sources (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  document_id uuid not null,
  object_id uuid not null,
  object_version text not null check (object_version <> ''),
  pdf bytea not null check (octet_length(pdf) between 1 and 5242880),
  digest text generated always as (encode(sha256(pdf),'hex')) stored,
  parser text not null check (length(parser) between 1 and 80),
  foreign key (owner_id,document_id) references public.documents(owner_id,id) on delete cascade,
  unique(document_id,object_id,object_version)
);
create index course_ai_owner on course_ai.sources(owner_id,document_id);

create table course_ai.pages (
  source_id uuid not null references course_ai.sources on delete cascade,
  page integer not null check (page between 1 and 100),
  label text check (length(label) <= 120),
  body text not null check (length(body) <= 100000),
  quality text not null check (quality in ('native','unsupported')),
  check ((quality = 'native') = (length(body)>0)),
  primary key(source_id,page)
);

create table course_ai.passages (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null,
  page integer not null,
  lo integer not null check (lo >= 0),
  hi integer not null check (hi > lo and hi <= lo+1000),
  label text,
  terms tsvector not null,
  foreign key (source_id,page) references course_ai.pages on delete cascade,
  unique(source_id,page,lo)
);
create index course_ai_labels on course_ai.passages(source_id,label) where label is not null;
create index course_ai_terms on course_ai.passages using gin(terms);

-- Deterministic synchronous reads commit all three ordered transitions or none.
-- Store only references. Re-materialize each quotation under current access.
create table course_ai.runs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  request_id uuid not null,
  fingerprint bytea not null,
  source_id uuid not null references course_ai.sources on delete cascade,
  admitted_at timestamptz not null default clock_timestamp(),
  hits uuid[] not null check (cardinality(hits) <= 6),
  outcome text not null check (outcome in ('excerpts','no_evidence','unsupported','clarify')),
  events jsonb not null,
  unique(owner_id,request_id)
);
create index course_ai_recent on course_ai.runs(owner_id,admitted_at desc);
create index course_ai_source_runs on course_ai.runs(source_id);

alter table course_ai.sources enable row level security;
alter table course_ai.pages enable row level security;
alter table course_ai.passages enable row level security;
alter table course_ai.runs enable row level security;
revoke all on all tables in schema course_ai from public, anon, authenticated;
grant select, insert on course_ai.sources, course_ai.pages, course_ai.passages to service_role;

-- A strict label is a hard scope. Ambiguous or unsupported identifiers must
-- never fall through to similarity search or prefix matching.
create or replace function course_ai.identifier(body text) returns text
language sql stable strict set search_path = '' as $$
  with labels as (
    select m[1] as kind, rtrim(m[2], '.,:;!?') as token
    from regexp_matches(lower(extensions.unaccent(body)),
      '\m(exercice|theoreme|chapitre|definition|proposition|lemme|figure|formule)\s+(?:n[°o]\s*)?([0-9][^[:space:])\]]*)','g') m
  )
  select case when count(*)=0 then null
              when lower(extensions.unaccent(body)) ~
                '\m[0-9]+(\.[0-9]+)*[a-z]?([,;]?\s+(et\s+|ou\s+)?[0-9]|\s+[a-z]\M)'
                then '?'
              when count(*)=1 and min(token) ~ '^[0-9]+(\.[0-9]+)*[a-z]?$'
                then min(kind)||' '||min(token)
              else '?' end from labels
$$;

-- Publisher obtains a fence before downloading from the existing private bucket.
create function public.course_ai_ticket(p_owner uuid, p_document uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('objectId',o.id,'version',o.version,'path',d.storage_path,
    'size',(o.metadata->>'size')::bigint)
  from public.documents d join storage.objects o on o.name=d.storage_path
  where d.owner_id=p_owner and d.id=p_document and o.bucket_id='study-documents'
    and o.version is not null and o.metadata->>'mimetype'='application/pdf'
    and (o.metadata->>'size')::bigint between 1 and 5242880
$$;

create function public.course_ai_publish(p_owner uuid,p_document uuid,p_object uuid,p_version text,
  p_pdf text,p_result jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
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
  if p_pdf is null or length(p_pdf)>6990508 then raise exception 'invalid input'; end if;
  bytes := decode(p_pdf,'base64');
  if substring(bytes from 1 for 5) <> convert_to('%PDF-','UTF8')
     or encode(sha256(bytes),'hex') is distinct from p_result->>'sha256'
     or jsonb_typeof(p_result->'pages') is distinct from 'array'
     or jsonb_array_length(p_result->'pages') not between 1 and 100
  then raise exception 'invalid extraction'; end if;

  perform 1 from public.documents d join storage.objects o on o.name=d.storage_path
    where d.id=p_document and d.owner_id=p_owner and o.bucket_id='study-documents'
      and o.id=p_object and o.version=p_version and o.metadata->>'mimetype'='application/pdf'
      and (o.metadata->>'size')::bigint=octet_length(bytes)
    for share of d,o;
  if not found then raise exception 'source changed'; end if;
  insert into course_ai.sources(owner_id,document_id,object_id,object_version,pdf,parser)
    values(p_owner,p_document,p_object,p_version,bytes,p_result->>'parser')
    on conflict (document_id,object_id,object_version) do nothing returning id into sid;
  if not found then
    select id into strict sid from course_ai.sources where document_id=p_document
      and owner_id=p_owner and object_id=p_object and object_version=p_version
      and digest=p_result->>'sha256' and parser=p_result->>'parser';
    return sid;
  end if;

  for item in select value from jsonb_array_elements(p_result->'pages') loop
    n := n+1;
    body := item->>'text';
    total := total+length(body);
    if (item->>'page')::int is distinct from n or total>500000 then raise exception 'invalid pages'; end if;
    insert into course_ai.pages values (sid,n,item->>'label',body,item->>'quality');
    -- Codepoint offsets, zero-based half-open. Never use a normalized string as the quote.
    pos := 0;
    while pos<length(body) loop
      stop := least(pos+1000,length(body));
      piece := substring(body from pos+1 for stop-pos);
      insert into course_ai.passages(source_id,page,lo,hi,label,terms)
        values(sid,n,pos,stop,course_ai.identifier(piece),
          to_tsvector('pg_catalog.french',extensions.unaccent(piece)));
      pos := stop;
    end loop;
  end loop;
  return sid;
end $$;

-- Every disclosure, including a replay with a valid but revoked access token,
-- checks the primary session, document and the *current* storage object.
create or replace function course_ai.actor() returns uuid
language sql stable set search_path = '' as $$
  select s.user_id from auth.sessions s join auth.users u on u.id=s.user_id
  where s.id=(auth.jwt()->>'session_id')::uuid and s.user_id=auth.uid()
    and (s.not_after is null or s.not_after > statement_timestamp())
    and u.is_anonymous is false and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= statement_timestamp())
    -- Only disposable test identities issued by the trusted local test harness.
    and u.raw_app_meta_data @> '{"getstudy_ai_fixture":true}'::jsonb
    and u.created_at > statement_timestamp()-interval '30 minutes'
$$;

create function course_ai.source(p_document uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'documentId',d.id,'sourceVersion',s.id,
    'status',case when s.id is null then 'not_indexed'
      when count(*) filter (where p.quality='native')=0 then 'unsupported'
      when bool_and(p.quality='native') then 'ready' else 'partial' end,
    'indexedPages',count(*) filter (where p.quality='native'),'pages',count(p.page))
  from public.documents d join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
  left join course_ai.sources s on s.document_id=d.id and s.owner_id=d.owner_id
    and s.object_id=o.id and s.object_version=o.version
  left join course_ai.pages p on p.source_id=s.id
  where d.id=p_document and d.owner_id=course_ai.actor()
  group by d.id,s.id
$$;

create function course_ai.snapshot(p_run uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('runId',r.id,'state','completed','outcome',r.outcome,
    'events',r.events,'citations',coalesce((
      select jsonb_agg(jsonb_build_object('documentId',s.document_id,'sourceVersion',s.id,
        'sourceSha256',s.digest,'parser',s.parser,'page',p.page,'printedLabel',p.label,
        'start',c.lo,'end',c.hi,'quote',q.body,'quoteSha256',encode(sha256(convert_to(q.body,'UTF8')),'hex'))
        order by h.ord)
      from unnest(r.hits) with ordinality h(id,ord)
      join course_ai.passages c on c.id=h.id and c.source_id=s.id
      join course_ai.pages p on p.source_id=c.source_id and p.page=c.page and p.quality='native'
      cross join lateral (select substring(p.body from c.lo+1 for c.hi-c.lo) body) q
    ),'[]'::jsonb))
  from course_ai.runs r join course_ai.sources s on s.id=r.source_id and s.owner_id=r.owner_id
  where r.id=p_run and r.owner_id=course_ai.actor()
    and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
$$;

-- Strip a single leading instructional phrase only. Preserve all actual content
-- terms together so "gravitation lunaire" cannot cite a generic definition.
create function course_ai.french_query(body text) returns tsquery
language sql stable strict set search_path = '' as $$
  select plainto_tsquery('pg_catalog.french', regexp_replace(
    extensions.unaccent(body),
    '^\s*((peux-tu|pouvez-vous)\s+)?(explique(-moi|r|z)?|definis|definir|definissez)\s+', '', 'i'))
$$;
revoke all on function course_ai.french_query from public,anon,authenticated;

create or replace function course_ai.run(p_request uuid,p_document uuid,p_source uuid,p_message text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := course_ai.actor();
  source_info jsonb;
  key_hash bytea;
  prior course_ai.runs;
  retry integer;
  query_label text;
  query_terms tsquery;
  hits uuid[] := '{}';
  outcome text;
  run_id uuid;
  transitions jsonb;
  admitted timestamptz := clock_timestamp();
begin
  if actor_id is null then return null; end if;
  if p_request is null or p_message is null or length(p_message) not between 1 and 4000
    or p_message !~ '[^[:space:]]' then return jsonb_build_object('error','invalid_request'); end if;

  transitions := jsonb_build_array(jsonb_build_object('seq',1,'state','queued','at',admitted));
  -- Serialize only short local reads for one account. Never wait here on an external worker.
  perform pg_advisory_xact_lock(hashtextextended(actor_id::text,143));
  source_info := course_ai.source(p_document);
  if p_source is null or source_info->>'sourceVersion' is distinct from p_source::text then return null; end if;
  key_hash := sha256(convert_to(jsonb_build_array(p_document,p_source,p_message)::text,'UTF8'));
  select * into prior from course_ai.runs where owner_id=actor_id and request_id=p_request;
  if found then
    if prior.fingerprint<>key_hash then return jsonb_build_object('error','conflict'); end if;
    return course_ai.snapshot(prior.id);
  end if;
  select ceil(extract(epoch from min(admitted_at)+interval '1 minute'-statement_timestamp()))::int
    into retry from course_ai.runs where owner_id=actor_id
    and admitted_at > statement_timestamp()-interval '1 minute' having count(*)>=30;
  if found then return jsonb_build_object('error','rate_limited','retryAfter',greatest(1,retry)); end if;

  transitions := transitions || jsonb_build_object('seq',2,'state','running','at',clock_timestamp());
  query_label := course_ai.identifier(p_message);
  if query_label='?' then
    outcome := 'clarify';
  elsif source_info->>'status'='unsupported' then
    outcome := 'unsupported';
  elsif query_label is not null then
    hits := array(select id from course_ai.passages where source_id=p_source and label=query_label
      order by page,lo limit 2);
    if cardinality(hits)>1 then outcome := 'clarify'; hits := '{}'; end if;
  else
    query_terms := course_ai.french_query(p_message);
    if numnode(query_terms) between 1 and 63 then
      hits := array(select id from course_ai.passages where source_id=p_source and query_terms @@ course_ai.passages.terms
        order by ts_rank_cd(course_ai.passages.terms,query_terms) desc,page,lo limit 6);
    end if;
  end if;
  outcome := coalesce(outcome,case when cardinality(hits)>0 then 'excerpts'
    when source_info->>'status'='partial' then 'unsupported' else 'no_evidence' end);
  if clock_timestamp() >= admitted+interval '3 seconds' then return jsonb_build_object('error','timeout'); end if;
  transitions := transitions || jsonb_build_object('seq',3,'state','completed','at',clock_timestamp());
  insert into course_ai.runs(owner_id,request_id,fingerprint,source_id,hits,outcome,events,admitted_at)
    values(actor_id,p_request,key_hash,p_source,hits,outcome,transitions,admitted) returning id into run_id;
  return course_ai.snapshot(run_id);
end $$;

-- Invoker wrappers are the only PostgREST entry points. No actor parameter.
create function public.course_ai_source(p_document uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$ select course_ai.source(p_document) $$;
create function public.course_ai_snapshot(p_run uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$ select course_ai.snapshot(p_run) $$;
create function public.course_ai_run(p_request uuid,p_document uuid,p_source uuid,p_message text) returns jsonb
language sql security invoker set search_path = '' as $$
  select course_ai.run(p_request,p_document,p_source,p_message)
$$;

revoke all on all functions in schema course_ai from public,anon,authenticated;
revoke all on function public.course_ai_ticket,public.course_ai_publish,
  public.course_ai_source,public.course_ai_snapshot,public.course_ai_run from public,anon,authenticated;
grant execute on function course_ai.identifier,public.course_ai_ticket,public.course_ai_publish to service_role;
grant execute on function course_ai.source,course_ai.snapshot,course_ai.run,
  public.course_ai_source,public.course_ai_snapshot,public.course_ai_run to authenticated;
