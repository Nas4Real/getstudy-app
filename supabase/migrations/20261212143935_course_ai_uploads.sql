-- Explicit local pilot intents. A staged file is never the object searched
-- by the assistant. Ordinary workspace uploads retain their existing path.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('course-ai-staging','course-ai-staging',false,2909,array['application/pdf']);

create table course_ai.uploads (
  document_id uuid primary key,
  owner_id uuid not null,
  session_id uuid not null,
  request_id uuid not null,
  path text generated always as (owner_id::text||'/'||document_id::text) stored unique,
  mode text not null check(mode in ('temporary','saved')),
  state text not null default 'staging' check(state in ('staging','queued','ready','rejected','cleaning')),
  expires_at timestamptz not null default (clock_timestamp()+interval '10 minutes'),
  stage_id uuid,
  stage_version text,
  token uuid,
  lease_until timestamptz,
  unique(owner_id,request_id),
  foreign key(owner_id,document_id) references public.documents(owner_id,id) on delete cascade
);
alter table course_ai.uploads enable row level security;
revoke all on course_ai.uploads from public,anon,authenticated,service_role;
create index course_ai_upload_queue on course_ai.uploads(expires_at) where state<>'ready' or mode='temporary';

create function course_ai.intent_live(u course_ai.uploads) returns boolean
language sql stable set search_path = '' as $$
  select u.expires_at>clock_timestamp() and course_ai.is_fixture(u.owner_id) and exists(
    select from auth.sessions s where s.user_id=u.owner_id and s.id=u.session_id
      and (s.not_after is null or s.not_after>clock_timestamp())
  )
$$;

-- A temporary source is bound to its original session. Saved sources are
-- ordinary library documents only AFTER the verified publication commits.
create function course_ai.evidence_allowed(doc uuid,sid uuid) returns boolean
language sql stable set search_path = '' as $$
  select not exists(select from course_ai.uploads u where u.document_id=doc
    and (u.state<>'ready' or (u.mode='temporary' and
      (u.session_id is distinct from sid or not course_ai.intent_live(u)))))
$$;

create function course_ai.workspace_visible(object_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists(select from course_ai.uploads u where u.path=object_path
    and (u.mode='temporary' or u.state<>'ready'))
$$;

create function course_ai.can_stage(object_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select from course_ai.uploads u where u.path=object_path and u.owner_id=course_ai.actor()
    and u.state='staging' and u.session_id=(auth.jwt()->>'session_id')::uuid and course_ai.intent_live(u))
$$;

-- Students have only INSERT in staging. No reading, listing, changing or
-- removing staged bytes. Only a service worker may create the final object.
create policy pilot_stage_insert on storage.objects for insert to authenticated
  with check(bucket_id='course-ai-staging' and course_ai.can_stage(name));
create policy pilot_private_files on storage.objects as restrictive for select to authenticated
  using(bucket_id<>'study-documents' or course_ai.workspace_visible(name));
create policy pilot_private_removal on storage.objects as restrictive for delete to authenticated
  using(bucket_id<>'study-documents' or course_ai.workspace_visible(name));
create policy pilot_document_visibility on public.documents as restrictive for select to authenticated
  using(course_ai.workspace_visible(storage_path));
create policy pilot_document_removal on public.documents as restrictive for delete to authenticated
  using(course_ai.workspace_visible(storage_path));

create function course_ai.upload(p_id uuid,p_action text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := course_ai.actor();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  intent course_ai.uploads;
  doc uuid;
  staged record;
begin
  if actor is null then return null; end if;
  if p_id is null or p_action is null or p_action not in ('temporary','saved','finalize') then
    return '{"error":"invalid_request"}';
  end if;
  if p_action='finalize' then
    select * into intent from course_ai.uploads where owner_id=actor and document_id=p_id for update;
    if not found then return null; end if;
  else
    perform pg_advisory_xact_lock(hashtextextended(actor::text,719));
    select * into intent from course_ai.uploads where owner_id=actor and request_id=p_id;
    if found then
      if intent.mode<>p_action then return '{"error":"conflict"}'; end if;
    else
      if (select count(*) from course_ai.uploads where owner_id=actor
            and (state<>'ready' or mode='temporary'))>=10 then return '{"error":"capacity"}'; end if;
      insert into public.documents(owner_id,title,file_name,category)
      values(actor,'Exercices de sciences','sciences.pdf','course_notes') returning id into doc;
      insert into course_ai.uploads(document_id,owner_id,session_id,request_id,mode)
        values(doc,actor,sid,p_id,p_action) returning * into intent;
    end if;
  end if;
  if intent.state='cleaning' or intent.session_id<>sid or
    (not (intent.state='ready' and intent.mode='saved') and not course_ai.intent_live(intent)) then return null; end if;
  if p_action='finalize' and intent.state='staging' then
    select o.id,o.version into staged from storage.objects o
      where o.bucket_id='course-ai-staging' and o.name=intent.path and o.version is not null
        and o.metadata->>'mimetype'='application/pdf' and o.metadata->>'size'='2909';
    if not found then return '{"error":"conflict"}'; end if;
    update course_ai.uploads set stage_id=staged.id,stage_version=staged.version,state='queued'
      where document_id=p_id returning * into intent;
  end if;
  return jsonb_build_object('documentId',intent.document_id,'mode',intent.mode,'state',intent.state,
    'expiresAt',case when intent.mode='saved' and intent.state='ready' then null else intent.expires_at end);
end $$;

create function public.course_ai_upload(p_id uuid,p_action text) returns jsonb
language sql security invoker set search_path = '' as $$
  select course_ai.upload(p_id,p_action)
$$;

-- A worker takes a bounded copy lease. A crash after creating the final
-- object is recoverable by verifying the existing bytes, never overwriting.
create function course_ai.upload_task(p_document uuid,p_cleanup boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
  stage_only boolean;
begin
  if p_cleanup is null then return null; end if;
  select * into intent from course_ai.uploads u
    where (p_document is null or u.document_id=p_document)
      and (u.lease_until is null or u.lease_until<=clock_timestamp())
      and case when p_cleanup then
        (u.state in ('rejected','cleaning') or
         ((u.mode='temporary' or u.state<>'ready') and not course_ai.intent_live(u)) or
         (u.state='ready' and u.stage_id is not null))
      else u.state='queued' and course_ai.intent_live(u) and exists(
        select from storage.objects o where o.bucket_id='course-ai-staging' and o.name=u.path
          and o.id=u.stage_id and o.version=u.stage_version)
      end
    order by u.expires_at limit 1 for update skip locked;
  if not found then return null; end if;
  stage_only := p_cleanup and intent.state='ready'
    and (intent.mode='saved' or course_ai.intent_live(intent));
  update course_ai.uploads set token=gen_random_uuid(),lease_until=clock_timestamp()+interval '180 seconds',
    state=case when p_cleanup and not stage_only then 'cleaning' else state end
    where document_id=intent.document_id returning * into intent;
  return jsonb_build_object('documentId',intent.document_id,'owner',intent.owner_id,'token',intent.token,
    'stageOnly',stage_only);
end $$;

create function course_ai.upload_result(p_document uuid,p_token uuid,p_result text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
begin
  select * into intent from course_ai.uploads where document_id=p_document and token=p_token
    and lease_until>clock_timestamp() for update;
  if not found then return false; end if;
  if p_result='rejected' and intent.state='queued' then
    update course_ai.uploads set state='rejected',token=null,lease_until=null where document_id=p_document;
    return true;
  end if;
  if p_result='removed' and intent.state in ('cleaning','ready') and not exists(
    select from storage.objects o where o.bucket_id='course-ai-staging' and o.name=intent.path
  ) then
    if intent.state='cleaning' then
      if exists(select from storage.objects o where o.bucket_id='study-documents' and o.name=intent.path)
        then return false; end if;
      delete from public.documents where owner_id=intent.owner_id and id=intent.document_id;
    else
      update course_ai.uploads set stage_id=null,stage_version=null,token=null,lease_until=null
        where document_id=p_document;
    end if;
    return true;
  end if;
  return false;
end $$;

create function public.course_ai_upload_task(p_document uuid,p_cleanup boolean) returns jsonb
language sql security invoker set search_path = '' as $$
  select course_ai.upload_task(p_document,p_cleanup)
$$;
create function public.course_ai_upload_result(p_document uuid,p_token uuid,p_result text) returns boolean
language sql security invoker set search_path = '' as $$
  select course_ai.upload_result(p_document,p_token,p_result)
$$;

-- Storage writes are performed exclusively through its API. Prevent late
-- uploads racing cleanup, and disallow changing a sealed generation in place.
create function course_ai.guard_object() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
begin
  if tg_op='UPDATE' then
    if (old.id,old.version,old.name,old.bucket_id) is not distinct from
       (new.id,new.version,new.name,new.bucket_id) then return new; end if;
    if old.bucket_id='course-ai-staging' or (old.bucket_id='study-documents' and
       exists(select from course_ai.uploads where path=old.name)) then
      raise exception using errcode='23514',message='Immutable pilot object';
    end if;
  end if;
  if new.bucket_id not in ('course-ai-staging','study-documents') then return new; end if;
  select * into intent from course_ai.uploads where path=new.name for share;
  if not found and new.bucket_id='study-documents' then return new; end if;
  if not found or not course_ai.intent_live(intent) or
    (new.bucket_id='course-ai-staging' and intent.state<>'staging') or
    (new.bucket_id='study-documents' and (intent.state<>'queued' or intent.lease_until is null
      or intent.lease_until<=clock_timestamp())) then
    raise exception using errcode='23514',message='Upload unavailable';
  end if;
  return new;
end $$;
create trigger course_ai_guard_upload before insert or update of id,version,name,bucket_id
  on storage.objects for each row execute function course_ai.guard_object();

-- The existing publisher verifies the digest, parser output, current file
-- and PGMQ attempt. Make readiness part of that same transaction.
create function course_ai.seal_source() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
begin
  if tg_op='UPDATE' then raise exception using errcode='23514',message='Immutable source'; end if;
  select * into intent from course_ai.uploads where document_id=new.document_id for update;
  if not found then return new; end if;
  if intent.owner_id<>new.owner_id or intent.state<>'queued' or not course_ai.intent_live(intent)
     or intent.lease_until is null or intent.lease_until<=clock_timestamp() or not exists(
       select from storage.objects o where o.bucket_id='course-ai-staging' and o.name=intent.path
         and o.id=intent.stage_id and o.version=intent.stage_version
     ) then raise exception using errcode='23514',message='Upload unavailable'; end if;
  update course_ai.uploads set state='ready' where document_id=new.document_id;
  return new;
end $$;
create trigger course_ai_seal_source before insert or update on course_ai.sources
  for each row execute function course_ai.seal_source();

-- Export a single active synthetic document in one reauthorized response.
-- No link, cached copy, job tokens, account identifiers or private SQL records.
create function course_ai.export_document(p_document uuid,p_source uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('format','getstudy-document-v1','documentId',d.id,'sourceVersion',s.id,
    'fileName',d.file_name,'sha256',s.digest,'pdfBase64',replace(encode(s.pdf,'base64'),chr(10),''),
    'pages',(select jsonb_agg(jsonb_build_object('page',p.page,'label',p.label,'quality',p.quality,
      'text',p.body) order by p.page) from course_ai.pages p where p.source_id=s.id))
  from course_ai.sources s join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
  where s.id=p_source and d.id=p_document and s.owner_id=course_ai.actor()
    and course_ai.source(p_document)->>'sourceVersion'=s.id::text
$$;
create function public.course_ai_export(p_document uuid,p_source uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.export_document(p_document,p_source)
$$;

revoke all on function course_ai.intent_live,course_ai.evidence_allowed,course_ai.workspace_visible,
  course_ai.can_stage,course_ai.upload,public.course_ai_upload,course_ai.upload_task,course_ai.upload_result,
  public.course_ai_upload_task,public.course_ai_upload_result,course_ai.seal_source,course_ai.guard_object,
  course_ai.export_document,public.course_ai_export from public,anon,authenticated,service_role;
grant execute on function course_ai.workspace_visible,course_ai.can_stage,course_ai.upload,
  public.course_ai_upload,course_ai.export_document,public.course_ai_export to authenticated;
grant execute on function course_ai.upload_task,course_ai.upload_result,
  public.course_ai_upload_task,public.course_ai_upload_result to service_role;

-- Apply the same visibility to pre-existing definer paths and background work.
CREATE OR REPLACE FUNCTION course_ai.source(p_document uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      and course_ai.evidence_allowed(p_document,(auth.jwt()->>'session_id')::uuid)
  group by d.id,s.id
$function$;

CREATE OR REPLACE FUNCTION course_ai.file(p_document uuid, p_source uuid, p_range text, p_head boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  total integer;
  first_byte integer := 0;
  last_byte integer;
  parts text[];
  result jsonb;
begin
  select octet_length(s.pdf) into total from course_ai.sources s
    join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
    join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
      and o.id=s.object_id and o.version=s.object_version
    where s.document_id=p_document and s.id=p_source and s.owner_id=course_ai.actor()
      and course_ai.evidence_allowed(p_document,(auth.jwt()->>'session_id')::uuid);
  if not found then return null; end if;
  last_byte := total-1;
  if p_range is not null and not p_head then
    if octet_length(p_range) <= 64 then
      parts := regexp_match(p_range,'^bytes=([0-9]*)-([0-9]*)$','i');
    end if;
    if parts is null or (parts[1]='' and parts[2]='') then
      return jsonb_build_object('status',416,'size',total);
    end if;
    if parts[1]='' then
      first_byte := total-least(total,parts[2]::numeric)::int;
    else
      first_byte := least(total,parts[1]::numeric)::int;
      if parts[2]<>'' then last_byte := least(last_byte,parts[2]::numeric)::int; end if;
    end if;
    if first_byte>last_byte then return jsonb_build_object('status',416,'size',total); end if;
  end if;
  result := jsonb_build_object('status',case when p_range is null or p_head then 200 else 206 end,
                             'size',total,'first',first_byte,'last',last_byte);
  if p_head then return result; end if;
  return result || jsonb_build_object('data',(
    select encode(substring(s.pdf from first_byte+1 for last_byte-first_byte+1),'base64')
    from course_ai.sources s where s.id=p_source
  ));
end $function$;

CREATE OR REPLACE FUNCTION course_ai.control(p_document uuid, p_key text, p_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  actor uuid := course_ai.actor();
  obj uuid;
  version_id text;
  job record;
  successor bigint;
  result jsonb;
  conflict constant jsonb := '{"error":"conflict"}';
begin
  if actor is null or not course_ai.evidence_allowed(p_document,(auth.jwt()->>'session_id')::uuid) then return null; end if;
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_action is null or p_action not in ('cancel','retry') then
    return '{"error":"invalid_request"}';
  end if;

  -- Serialize duplicate clicks, then pin the current file through commit.
  perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_document::text,0));
  select o.id,o.version into obj,version_id
  from public.documents d join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
  where d.owner_id=actor and d.id=p_document and o.version is not null
    and o.metadata->>'mimetype'='application/pdf' and o.metadata->>'size'='2909'
  -- The storage path is generated from the owner and document key. Pin
  -- that key without blocking the publisher's FOR NO KEY UPDATE while it
  -- holds the queue row. Storage version changes still require exclusion.
  for key share of d for share of o;
  if not found or actor is distinct from course_ai.actor() then return null; end if;

  select c.receipt into result from course_ai.index_controls c
  where c.owner_id=actor and c.document_id=p_document and c.object_id=obj and c.object_version=version_id
    and c.job_key=p_key and c.action=p_action;
  if found then return result; end if;

  select * into job from course_ai.index_job(actor,p_document,obj,version_id);
  if not found or job.job_key is distinct from p_key
     or course_ai.source(p_document)->>'status' is distinct from 'not_indexed'
     or public.get_assistant_index_status(p_document)='ready' then return conflict; end if;

  if p_action='cancel' then
    if job.state not in ('queued','running') then return conflict; end if;
    -- Publication locks this same row. If the worker won, no cancellation
    -- receipt is issued. If we won, the worker no longer has a valid lease.
    if pgmq.archive('getstudy_pdf_index',job.job_id) is not true then return conflict; end if;
    result := jsonb_build_object('state','cancelled','key',p_key);
  else
    if job.state not in ('failed','cancelled') or (
      select count(*) from course_ai.index_controls c
      where c.owner_id=actor and c.document_id=p_document and c.object_id=obj and c.object_version=version_id
        and c.action='retry'
    )>=2 then return conflict; end if;
    select pgmq.send('getstudy_pdf_index',jsonb_build_object(
      'document_id',p_document,'storage_object_id',obj,'storage_version',version_id
    )) into successor;
    result := jsonb_build_object('state','queued','key',course_ai.job_key(p_document,obj,version_id,successor));
  end if;
  insert into course_ai.index_controls(owner_id,document_id,object_id,object_version,job_key,action,receipt)
  values(actor,p_document,obj,version_id,p_key,p_action,result);
  return result;
end $function$;

CREATE OR REPLACE FUNCTION course_ai.can_execute(job course_ai.run_jobs)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select course_ai.is_fixture(job.owner_id) and exists(
    select from auth.sessions s where s.id=job.session_id and s.user_id=job.owner_id
      and (s.not_after is null or s.not_after>clock_timestamp())
  ) and exists(
    select from course_ai.sources s
    join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
    join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
      and o.id=s.object_id and o.version=s.object_version
    where s.id=job.source_id and s.owner_id=job.owner_id
      and course_ai.evidence_allowed(s.document_id,job.session_id)
  )
$function$;

CREATE OR REPLACE FUNCTION assistant_internal.get_index_status(p_document_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce((
    select case
      when exists (
        select 1 from public.document_pdf_passages p
        where p.owner_id = d.owner_id and p.document_id = d.id and p.storage_object_id = o.id
          and p.storage_version is not distinct from o.version
      ) then 'ready'
      when exists (
        select 1 from pgmq.q_getstudy_pdf_index q
        where q.message ->> 'document_id' = d.id::text and q.message ->> 'storage_object_id' = o.id::text
          and (q.message ->> 'storage_version') is not distinct from o.version
      ) then 'indexing'
      when exists (
        select 1 from pgmq.a_getstudy_pdf_index a
        where a.message ->> 'document_id' = d.id::text and a.message ->> 'storage_object_id' = o.id::text
          and (a.message ->> 'storage_version') is not distinct from o.version
      ) then 'index_failed'
      else 'not_indexed'
    end
    from public.documents d
    join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    where d.id = p_document_id and d.owner_id = (select assistant_internal.live_actor())
      and course_ai.workspace_visible(d.storage_path)
  ), 'not_found');
$function$;

CREATE OR REPLACE FUNCTION assistant_internal.get_page_evidence(p_document_id uuid, p_page integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select page.value
  from document_internal.page_evidence e
  join public.documents d on d.id = e.document_id and d.owner_id = e.owner_id
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    and o.id = e.storage_object_id and o.version is not distinct from e.storage_version
  cross join lateral jsonb_array_elements(e.pages) page
  where e.document_id = p_document_id and e.owner_id = (select assistant_internal.live_actor())
      and course_ai.workspace_visible(d.storage_path)
    and (page.value ->> 'page')::integer = p_page;
$function$;

CREATE OR REPLACE FUNCTION assistant_internal.get_crop_source(p_document_id uuid, p_page integer, p_region integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'storage_path', d.storage_path,
    'storage_object_id', o.id,
    'storage_version', o.version,
    'source_sha256', e.source_sha256,
    'mime_type', o.metadata ->> 'mimetype',
    'bounds', case when p_region is null then jsonb_build_array(0, 0, 1, 1)
      else jsonb_build_array(region.value -> 'x0', region.value -> 'y0', region.value -> 'x1', region.value -> 'y1')
    end
  )
  from document_internal.page_evidence e
  join public.documents d on d.id = e.document_id and d.owner_id = e.owner_id
  join storage.objects o on o.bucket_id = 'study-documents' and o.name = d.storage_path
    and o.id = e.storage_object_id and o.version is not distinct from e.storage_version
  cross join lateral (
    select e.pages -> (case when p_page between 1 and 500 then p_page - 1 end) as value
  ) page
  cross join lateral (
    select (page.value -> 'regions') -> (case when p_region between 1 and 128 then p_region - 1 end) as value
  ) region
  where e.document_id = p_document_id and e.owner_id = (select assistant_internal.live_actor())
      and course_ai.workspace_visible(d.storage_path)
    and o.metadata ->> 'mimetype' in ('application/pdf', 'image/png', 'image/jpeg')
    and page.value is not null and (p_region is null or region.value is not null);
$function$;
