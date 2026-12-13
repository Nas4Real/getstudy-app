-- A same-account session may still lack access to a temporary document.
-- Resolve that authority before taking a cancellation or timeout action.
CREATE OR REPLACE FUNCTION course_ai.inspect_run(p_run uuid, p_cancel boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  actor_id uuid := course_ai.actor();
  job course_ai.run_jobs;
begin
  if actor_id is null then return null; end if;
  select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id;
  if not found then return course_ai.snapshot(p_run); end if;
  if not exists(select from course_ai.sources s where s.id=job.source_id and s.owner_id=actor_id
    and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text) then return null; end if;
  if job.state in ('queued','running') and (p_cancel or clock_timestamp()>=job.deadline) then
    select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id for update;
    if not found then return course_ai.snapshot(p_run); end if;
    if actor_id is distinct from course_ai.actor() then return null; end if;
    -- A lock wait can outlive access or the original file generation.
    if not exists(select from course_ai.sources s where s.id=job.source_id and s.owner_id=actor_id
      and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text) then return null; end if;
    perform course_ai.stop_job(job.id,case when clock_timestamp()>=job.deadline then 'timeout' else 'cancelled' end);
    select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id;
  end if;
  return jsonb_build_object('runId',job.id,'state',job.state,'outcome',job.outcome,
    'events',job.events,'citations','[]'::jsonb);
end $function$;

-- Keep saved documents out of the manual library, including its delete
-- paths, until staging removal is acknowledged. This preserves the only
-- cleanup pointer if a worker stops just after sealing the verified source.
create or replace function course_ai.workspace_visible(object_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists(select from course_ai.uploads u where u.path=object_path
    and (u.mode='temporary' or u.state<>'ready' or u.stage_id is not null))
$$;

-- The copy and PGMQ leases can expire at different times. The worker may
-- present a token but cannot read the current token from the private table.
create function course_ai.lock_upload(p_owner uuid,p_document uuid,p_token text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
begin
  select * into intent from course_ai.uploads where document_id=p_document for update;
  if not found then return p_token is null; end if;
  return coalesce(intent.owner_id=p_owner and intent.state='queued'
    and intent.token::text=p_token and intent.lease_until>clock_timestamp()
    and course_ai.intent_live(intent),false);
end $$;
revoke all on function course_ai.lock_upload from public,anon,authenticated,service_role;
grant execute on function course_ai.lock_upload to service_role;

CREATE OR REPLACE FUNCTION public.course_ai_publish(p_owner uuid, p_document uuid, p_object uuid, p_version text, p_pdf text, p_result jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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

  -- Keep the copy reservation locked until the existing publication and
  -- queue acknowledgement commit. Legacy indexing has no upload token.
  if not course_ai.lock_upload(p_owner,p_document,p_result->>'uploadToken') then return null; end if;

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
end $function$;
