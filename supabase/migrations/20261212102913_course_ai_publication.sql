-- One queue, one attempt fence, one transaction for both search surfaces.
-- Only the isolated local evaluation can opt in. No change to normal uploads.
create function course_ai.is_fixture(p_owner uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from auth.users u
    where u.id=p_owner and u.is_anonymous is false and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= statement_timestamp())
      and u.raw_app_meta_data @> '{"getstudy_ai_fixture":true}'::jsonb
      and u.created_at > statement_timestamp()-interval '30 minutes'
  )
$$;
revoke all on function course_ai.is_fixture from public,anon,authenticated;
grant execute on function course_ai.is_fixture to service_role;

create or replace function course_ai.actor() returns uuid
language sql stable set search_path = '' as $$
  select s.user_id from auth.sessions s
  where s.id=(auth.jwt()->>'session_id')::uuid and s.user_id=auth.uid()
    and (s.not_after is null or s.not_after > statement_timestamp())
    and course_ai.is_fixture(s.user_id)
$$;

-- A scoped read cannot steal a real student's message from the head of the queue.
-- PGMQ's conditional read atomically advances read_ct and the visibility deadline.
create function public.course_ai_claim(p_owner uuid,p_document uuid) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  ticket jsonb;
  job pgmq.message_record;
begin
  if not course_ai.is_fixture(p_owner) then return null; end if;
  ticket := public.course_ai_ticket(p_owner,p_document);
  if ticket is null or (ticket->>'size')::integer is distinct from 2909 then return null; end if;
  select * into job from pgmq.read('getstudy_pdf_index',180,1,jsonb_build_object(
    'document_id',p_document, 'storage_object_id',ticket->>'objectId','storage_version',ticket->>'version'
  ));
  if not found then return null; end if;
  if job.read_ct>3 then
    perform public.finish_pdf_index_job(job.msg_id,job.read_ct,'failed');
    return null;
  end if;
  return ticket || jsonb_build_object('jobId',job.msg_id::text,'attempt',job.read_ct,'leaseUntil',job.vt);
end $$;
revoke all on function public.course_ai_claim from public,anon,authenticated;
grant execute on function public.course_ai_claim to service_role;

-- Keep the previous materializer outside PostgREST. Only the new publication
-- RPC can use it from the worker API. A later exception rolls back every write.
alter function public.course_ai_publish(uuid,uuid,uuid,text,text,jsonb) set schema course_ai;

create function public.course_ai_publish(p_owner uuid,p_document uuid,p_object uuid,p_version text,
  p_pdf text,p_result jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  job_id bigint := (p_result->>'jobId')::bigint;
  attempt integer := (p_result->>'attempt')::integer;
  ticket jsonb;
  sid uuid;
  passages jsonb;
  published integer;
begin
  ticket := public.course_ai_ticket(p_owner,p_document);
  if not course_ai.is_fixture(p_owner) or ticket is null or ticket->>'objectId' is distinct from p_object::text
     or ticket->>'version' is distinct from p_version then
    raise exception using errcode='22023',message='source changed';
  end if;
  perform 1 from pgmq.q_getstudy_pdf_index q
  where q.msg_id=job_id and q.read_ct=attempt and attempt between 1 and 3
    and q.vt>clock_timestamp() and q.message->>'document_id'=p_document::text
    and q.message->>'storage_object_id'=p_object::text and q.message->>'storage_version'=p_version
  for update;
  if not found then return null; end if;

  if p_result->>'sha256' is distinct from 'f6a532ac164de42ae1252ae353db4544d929a51c90846801d2773380830646b4'
     or length(p_pdf) is distinct from 3880
     or jsonb_array_length(p_result->'pages') is distinct from 4
     or jsonb_array_length(p_result->'geometry') is distinct from 4
     or exists (select from jsonb_array_elements(p_result->'pages') e
                where e->>'quality' is distinct from 'native' or length(e->>'text') > 1000)
  then raise exception using errcode='22023',message='invalid pilot extraction'; end if;

  -- Derive legacy passages from the stored canonical pages, never a second
  -- client payload. The existing publisher validates geometry and rechecks
  -- the lease before writing the legacy index and acknowledging the job.
  sid := course_ai.course_ai_publish(p_owner,p_document,p_object,p_version,p_pdf,p_result);
  select jsonb_agg(jsonb_build_object('page_number',p.page,'passage_number',1,'passage',p.body) order by p.page)
    into passages from course_ai.pages p where p.source_id=sid;
  published := public.publish_pdf_evidence_job(job_id,attempt,passages,null,p_result->>'sha256',p_result->'geometry');
  if published is distinct from 4 then
    raise exception using errcode='40001',message='publication lost its lease';
  end if;
  return sid;
end $$;
revoke all on function public.course_ai_publish from public,anon,authenticated;
grant execute on function public.course_ai_publish to service_role;

-- Only project pending or failed for an authorized current file which has
-- no canonical source. A legacy-only index does not establish pilot readiness.
create or replace function public.course_ai_source(p_document uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb := course_ai.source(p_document);
  state text;
begin
  if result->>'status'='not_indexed' then
    state := public.get_assistant_index_status(p_document);
    if state in ('indexing','index_failed') then
      return result || jsonb_build_object('status',state);
    end if;
  end if;
  return result;
end $$;

-- Recheck the live session and exact storage generation even on a suffix,
-- HEAD or unsatisfiable range. No signed URLs and no bytes from stale sources.
create function course_ai.file(p_document uuid,p_source uuid,p_range text,p_head boolean)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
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
    where s.document_id=p_document and s.id=p_source and s.owner_id=course_ai.actor();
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
end $$;

create function public.course_ai_file(p_document uuid,p_source uuid,p_range text default null,p_head boolean default false)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select course_ai.file(p_document,p_source,p_range,coalesce(p_head,false))
$$;
revoke all on function course_ai.file,public.course_ai_file from public,anon,authenticated,service_role;
grant execute on function course_ai.file,public.course_ai_file to authenticated;
