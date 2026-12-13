-- Local synthetic evidence only. No retroactive deletion or Storage writes.
-- Keep request admission independent of content, so erasing evidence cannot
-- reopen a request ID or bypass the rolling request limit.
create table course_ai.admissions (
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_key bytea not null check (octet_length(request_key)=32),
  admitted_at timestamptz not null,
  primary key(owner_id,request_key)
);
create index course_ai_admissions_recent on course_ai.admissions(owner_id,admitted_at desc);
insert into course_ai.admissions(owner_id,request_key,admitted_at)
  select owner_id,sha256(uuid_send(request_id)),admitted_at from course_ai.runs;

-- No owner, filename, document contents or document foreign key. This record
-- must outlive deletion of the document. It is NOT an independent backup.
create table course_ai.retirements (
  generation_key bytea primary key check (octet_length(generation_key)=32),
  retired_at timestamptz not null default clock_timestamp()
);
alter table course_ai.admissions enable row level security;
alter table course_ai.retirements enable row level security;
revoke all on course_ai.admissions,course_ai.retirements from public,anon,authenticated,service_role;

create function course_ai.generation_key(p_object uuid,p_version text)
returns bytea language sql immutable strict set search_path = '' as $$
  select sha256(uuid_send(p_object)||convert_to(p_version,'UTF8'))
$$;

-- Both publishers share one source generation. Only delete the corresponding
-- legacy material if we actually removed a pilot source. Never touch the
-- Storage object or a job row which may be locked by a publisher.
create function course_ai.purge_generation(p_owner uuid,p_document uuid,p_object uuid,p_version text)
returns void language plpgsql set search_path = '' as $$
begin
  delete from course_ai.index_controls
    where owner_id=p_owner and document_id=p_document and object_id=p_object and object_version=p_version;
  delete from course_ai.sources
    where owner_id=p_owner and document_id=p_document and object_id=p_object and object_version=p_version;
  if found then
    delete from public.document_pdf_passages
      where owner_id=p_owner and document_id=p_document and storage_object_id=p_object and storage_version=p_version;
    delete from document_internal.page_evidence
      where owner_id=p_owner and document_id=p_document and storage_object_id=p_object and storage_version=p_version;
  end if;
end $$;

-- Fired by the Storage service, including after an account loses its fixture
-- role. Authority is the exact OLD storage row and its private pilot records.
create function course_ai.on_storage_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  doc uuid;
  actor uuid;
begin
  if tg_op='UPDATE' and (old.id,old.version,old.name,old.bucket_id)
      is not distinct from (new.id,new.version,new.name,new.bucket_id) then return null; end if;

  if tg_op<>'INSERT' and old.bucket_id='study-documents' and old.version is not null then
    select d.id,d.owner_id into doc,actor from public.documents d where d.storage_path=old.name;
    if found and (exists(select from course_ai.sources s where s.owner_id=actor and s.document_id=doc
                            and s.object_id=old.id and s.object_version=old.version)
               or exists(select from course_ai.index_controls c where c.owner_id=actor and c.document_id=doc
                            and c.object_id=old.id and c.object_version=old.version)) then
      insert into course_ai.retirements(generation_key) values(course_ai.generation_key(old.id,old.version))
        on conflict do nothing;
      perform course_ai.purge_generation(actor,doc,old.id,old.version);
    end if;
  end if;
  if tg_op<>'DELETE' and new.bucket_id='study-documents' and exists(
    select from course_ai.retirements where generation_key=course_ai.generation_key(new.id,new.version)
  ) then raise exception using errcode='23514',message='Retired document generation'; end if;
  return null;
end $$;

create trigger course_ai_storage_lifecycle
after insert or delete or update of id,version,bucket_id,name on storage.objects
for each row execute function course_ai.on_storage_change();

-- Offline restore drill only, after importing all trusted external denials.
-- A positive result covers only the independently checkpointed keys.
-- Do not derive the expected digest from the database being restored.
-- If the restored bucket
-- still contains a denied generation, keep access closed and reconcile it
-- via Storage, then repeat. No direct writes to managed Storage tables.
create or replace function course_ai.reconcile_retirements() returns boolean
language plpgsql set search_path = '' as $$
declare
  item record;
  expected text := current_setting('course_ai.expected_journal_sha256',true);
  actual text;
begin
  if expected is null or expected !~ '^[0-9a-f]{64}$' then return false; end if;
  lock table course_ai.retirements in share mode;
  -- Fixed-width hex keys sorted by raw bytes, concatenated without separators.
  select encode(sha256(convert_to(string_agg(encode(generation_key,'hex'),'' order by generation_key),'UTF8')),'hex')
    into actual from course_ai.retirements;
  if actual is distinct from expected then return false; end if;

  for item in
    select g.* from (
      select owner_id,document_id,object_id,object_version from course_ai.sources
      union
      select owner_id,document_id,object_id,object_version from course_ai.index_controls
    ) g join course_ai.retirements r on r.generation_key=course_ai.generation_key(g.object_id,g.object_version)
  loop
    perform course_ai.purge_generation(item.owner_id,item.document_id,item.object_id,item.object_version);
  end loop;
  return not exists(
    select from storage.objects o join course_ai.retirements r
      on r.generation_key=course_ai.generation_key(o.id,o.version)
    where o.bucket_id='study-documents'
  );
end $$;
revoke all on function course_ai.generation_key,course_ai.purge_generation,
  course_ai.on_storage_change,course_ai.reconcile_retirements from public,anon,authenticated,service_role;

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
  -- A concurrent Storage change must either retire this completed run or
  -- win first. Pin only this actor's file during the short local transaction.
  perform 1 from public.documents d join storage.objects o
    on o.bucket_id='study-documents' and o.name=d.storage_path
    where d.id=p_document and d.owner_id=actor_id for share of o;
  if not found then return null; end if;
  source_info := course_ai.source(p_document);
  if p_source is null or source_info->>'sourceVersion' is distinct from p_source::text then return null; end if;
  key_hash := sha256(convert_to(jsonb_build_array(p_document,p_source,p_message)::text,'UTF8'));
  select * into prior from course_ai.runs where owner_id=actor_id and request_id=p_request;
  if found then
    if prior.fingerprint<>key_hash then return jsonb_build_object('error','conflict'); end if;
    return course_ai.snapshot(prior.id);
  end if;
  if exists(select from course_ai.admissions where owner_id=actor_id
            and request_key=sha256(uuid_send(p_request))) then
    return jsonb_build_object('error','conflict');
  end if;
  select ceil(extract(epoch from min(admitted_at)+interval '1 minute'-statement_timestamp()))::int
    into retry from course_ai.admissions where owner_id=actor_id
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
  insert into course_ai.admissions(owner_id,request_key,admitted_at)
    values(actor_id,sha256(uuid_send(p_request)),admitted);
  insert into course_ai.runs(owner_id,request_id,fingerprint,source_id,hits,outcome,events,admitted_at)
    values(actor_id,p_request,key_hash,p_source,hits,outcome,transitions,admitted) returning id into run_id;
  return course_ai.snapshot(run_id);
end $$;
