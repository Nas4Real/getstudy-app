-- Keep the legacy invoker searches and private evidence readers behind the
-- same primary session check. An unexpired access token alone is insufficient.
create function assistant_internal.live_actor() returns uuid
language sql stable security definer set search_path = '' as $$
  select s.user_id from auth.sessions s
  join auth.users u on u.id=s.user_id
  where s.user_id=auth.uid() and s.id=(auth.jwt()->>'session_id')::uuid
    and (s.not_after is null or s.not_after > statement_timestamp())
    and u.is_anonymous is false and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= statement_timestamp())
$$;
revoke all on function assistant_internal.live_actor from public,anon,authenticated,service_role;
grant execute on function assistant_internal.live_actor to authenticated;

create policy passage_live_session on public.document_pdf_passages
  as restrictive for select to authenticated
  using (owner_id = (select assistant_internal.live_actor()));

create or replace function course_ai.actor() returns uuid
language sql stable set search_path = '' as $$
  select id from assistant_internal.live_actor() as a(id) where course_ai.is_fixture(id)
$$;

CREATE OR REPLACE FUNCTION assistant_internal.consume_query()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  account_id uuid := assistant_internal.live_actor();
  request_time timestamptz := statement_timestamp();
  request_window timestamptz := date_trunc('minute', request_time);
begin
  if account_id is null then
    raise exception using errcode = '42501', message = 'A signed-in account is required';
  end if;

  insert into assistant_internal.query_windows as quota (owner_id, window_start, used)
  values (account_id, request_window, 1)
  on conflict (owner_id) do update
  set window_start = excluded.window_start,
      used = case when quota.window_start < excluded.window_start then 1 else quota.used + 1 end
  where quota.window_start < excluded.window_start
    or (quota.window_start = excluded.window_start and quota.used < 30);

  if found then
    return 0;
  end if;
  return greatest(1, ceil(extract(epoch from (request_window + interval '1 minute' - request_time)))::integer);
end;
$function$;

CREATE OR REPLACE FUNCTION public.find_assistant_documents(p_name text, p_chapter_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(document_id uuid, title text, file_name text, in_chapter boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select d.id, d.title, d.file_name, exists (
    select 1 from public.chapter_documents cd
    where cd.owner_id = d.owner_id and cd.document_id = d.id and cd.chapter_id = p_chapter_id
  ) as in_chapter
  from public.library_documents d
  where d.owner_id = (select assistant_internal.live_actor()) and char_length(btrim(p_name)) between 1 and 255
    and (lower(normalize(btrim(d.title))) = lower(normalize(btrim(p_name)))
      or lower(normalize(btrim(d.file_name))) = lower(normalize(btrim(p_name))))
  order by in_chapter desc, d.id
  limit 6;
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
    and o.metadata ->> 'mimetype' in ('application/pdf', 'image/png', 'image/jpeg')
    and page.value is not null and (p_region is null or region.value is not null);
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
    and (page.value ->> 'page')::integer = p_page;
$function$;

-- Receipts are scoped to one immutable Storage generation. No queue ID is
-- returned to the student. Keep the same message format as the upload trigger.
create table course_ai.index_controls (
  owner_id uuid not null,
  document_id uuid not null,
  object_id uuid not null,
  object_version text not null,
  job_key text not null,
  action text not null check (action in ('cancel','retry')),
  receipt jsonb not null,
  created_at timestamptz not null default now(),
  primary key(owner_id,document_id,object_id,object_version,job_key,action),
  foreign key(owner_id,document_id) references public.documents(owner_id,id) on delete cascade
);
alter table course_ai.index_controls enable row level security;
revoke all on course_ai.index_controls from public,anon,authenticated,service_role;

create function course_ai.job_key(p_document uuid,p_object uuid,p_version text,p_job bigint)
returns text language sql immutable strict set search_path = '' as $$
  select encode(sha256(convert_to(p_document::text||':'||p_object::text||':'||p_version||':'||p_job::text,'UTF8')),'hex')
$$;

create function course_ai.index_job(p_owner uuid,p_document uuid,p_object uuid,p_version text)
returns table(job_id bigint,job_key text,state text)
language sql stable set search_path = '' as $$
  with current_job as (
    select j.*,course_ai.job_key(p_document,p_object,p_version,j.msg_id) as key
    from (
      select q.msg_id,case when q.read_ct>0 and q.vt>statement_timestamp() then 'running' else 'queued' end phase
      from pgmq.q_getstudy_pdf_index q
      where q.message->>'document_id'=p_document::text and q.message->>'storage_object_id'=p_object::text
        and q.message->>'storage_version'=p_version
      union all
      select a.msg_id,'failed' from pgmq.a_getstudy_pdf_index a
      where a.message->>'document_id'=p_document::text and a.message->>'storage_object_id'=p_object::text
        and a.message->>'storage_version'=p_version
    ) j order by j.msg_id desc limit 1
  )
  select j.msg_id,j.key,case when c.job_key is not null then 'cancelled' else j.phase end
  from current_job j left join course_ai.index_controls c on c.owner_id=p_owner and c.document_id=p_document
    and c.object_id=p_object and c.object_version=p_version and c.job_key=j.key and c.action='cancel'
$$;
revoke all on function course_ai.job_key,course_ai.index_job from public,anon,authenticated,service_role;

create function course_ai.index_status(p_document uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb := course_ai.source(p_document);
  job record;
begin
  if result->>'status' is distinct from 'not_indexed' or public.get_assistant_index_status(p_document)='ready' then
    return result;
  end if;
  select j.* into job
  from public.documents d join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
  cross join lateral course_ai.index_job(d.owner_id,d.id,o.id,o.version) j
  where d.id=p_document and d.owner_id=course_ai.actor();
  if not found then return result; end if;
  return result || jsonb_build_object(
    'status',case job.state when 'failed' then 'index_failed' when 'cancelled' then 'cancelled' else 'indexing' end,
    'indexing',jsonb_build_object('state',job.state,'key',job.job_key));
end $$;

create or replace function public.course_ai_source(p_document uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.index_status(p_document)
$$;

create or replace function course_ai.control(p_document uuid,p_key text,p_action text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := course_ai.actor();
  obj uuid;
  version_id text;
  job record;
  successor bigint;
  result jsonb;
  conflict constant jsonb := '{"error":"conflict"}';
begin
  if actor is null then return null; end if;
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
end $$;

create function public.course_ai_control(p_document uuid,p_key text,p_action text) returns jsonb
language sql security invoker set search_path = '' as $$
  select course_ai.control(p_document,p_key,p_action)
$$;
revoke all on function course_ai.index_status,course_ai.control,public.course_ai_control
  from public,anon,authenticated,service_role;
grant execute on function course_ai.index_status,course_ai.control,public.course_ai_control to authenticated;
