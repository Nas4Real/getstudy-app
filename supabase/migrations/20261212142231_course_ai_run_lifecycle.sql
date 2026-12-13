-- Local evidence-only execution. Pending work and completed results share a
-- run ID. Completion moves a job into the existing immutable result table in
-- one transaction. The original question and bearer token are never queued.
create table course_ai.run_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  session_id uuid not null,
  request_id uuid not null,
  fingerprint bytea not null,
  source_id uuid not null references course_ai.sources on delete cascade,
  query_label text,
  query_terms tsquery,
  admitted_at timestamptz not null,
  deadline timestamptz not null,
  state text not null default 'queued' check(state in ('queued','running','failed','cancelled')),
  attempt integer not null default 0 check(attempt between 0 and 2),
  lease_until timestamptz,
  outcome text check(outcome in ('timeout','cancelled','unavailable')),
  events jsonb not null check(jsonb_array_length(events) between 1 and 4),
  unique(owner_id,request_id),
  check((state='running')=(lease_until is not null)),
  check((state in ('cancelled','failed'))=(outcome is not null)),
  check(outcome is null or (query_label is null and query_terms is null))
);
alter table course_ai.run_jobs enable row level security;
revoke all on course_ai.run_jobs from public,anon,authenticated,service_role;
create index course_ai_job_source on course_ai.run_jobs(source_id);
create index course_ai_job_due on course_ai.run_jobs((coalesce(lease_until,admitted_at)),id)
  where state in ('queued','running');

-- Four transitions at most, including one recovery. The array length is the
-- committed sequence head. The hash covers the lifecycle record, not PDF text.
create function course_ai.append_event(history jsonb,next_state text) returns jsonb
language sql volatile set search_path = '' as $$
  with entry as (
    select jsonb_build_object('seq',jsonb_array_length(history)+1,'eventId',gen_random_uuid(),
      'state',next_state,'at',clock_timestamp()) as payload
  )
  select history || (payload || jsonb_build_object('payloadSha256',
    encode(sha256(convert_to(payload::text,'UTF8')),'hex'))) from entry
$$;

-- The originating session must still exist at claim and publication. Never
-- use the worker role to infer a student identity or return course contents.
create function course_ai.can_execute(job course_ai.run_jobs) returns boolean
language sql stable set search_path = '' as $$
  select course_ai.is_fixture(job.owner_id) and exists(
    select from auth.sessions s where s.id=job.session_id and s.user_id=job.owner_id
      and (s.not_after is null or s.not_after>clock_timestamp())
  ) and exists(
    select from course_ai.sources s
    join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
    join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
      and o.id=s.object_id and o.version=s.object_version
    where s.id=job.source_id and s.owner_id=job.owner_id
  )
$$;

-- Callers hold the job lock. A terminal transition cannot be undone.
create function course_ai.stop_job(p_run uuid,reason text) returns void
language sql set search_path = '' as $$
  update course_ai.run_jobs set outcome=reason,
    state=case when reason='cancelled' then 'cancelled' else 'failed' end,
    query_label=null,query_terms=null,lease_until=null,
    events=course_ai.append_event(events,case when reason='cancelled' then 'cancelled' else 'failed' end)
  where id=p_run and state in ('queued','running')
$$;

-- The existing snapshot function reconstructs completed quotes. Polling or
-- cancelling after the deadline durably closes work even if a worker is down.
create function course_ai.inspect_run(p_run uuid,p_cancel boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := course_ai.actor();
  job course_ai.run_jobs;
begin
  if actor_id is null then return null; end if;
  select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id;
  if not found then return course_ai.snapshot(p_run); end if;
  if job.state in ('queued','running') and (p_cancel or clock_timestamp()>=job.deadline) then
    select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id for update;
    if not found then return course_ai.snapshot(p_run); end if;
    if actor_id is distinct from course_ai.actor() then return null; end if;
    perform course_ai.stop_job(job.id,case when clock_timestamp()>=job.deadline then 'timeout' else 'cancelled' end);
    select * into job from course_ai.run_jobs where id=p_run and owner_id=actor_id;
  end if;
  if not exists(select from course_ai.sources s where s.id=job.source_id and s.owner_id=actor_id
    and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text) then return null; end if;
  return jsonb_build_object('runId',job.id,'state',job.state,'outcome',job.outcome,
    'events',job.events,'citations','[]'::jsonb);
end $$;

create function course_ai.claim_run(p_run uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  job course_ai.run_jobs;
  at_time timestamptz := clock_timestamp();
begin
  select * into job from course_ai.run_jobs
    where (p_run is null or id=p_run) and state in ('queued','running')
      and coalesce(lease_until,admitted_at)<=at_time
    order by coalesce(lease_until,admitted_at),id limit 1 for update skip locked;
  if not found then return null; end if;
  at_time := clock_timestamp();
  if at_time>=job.deadline or job.attempt>=2 or not course_ai.can_execute(job) then
    perform course_ai.stop_job(job.id,case when at_time>=job.deadline then 'timeout' else 'unavailable' end);
    return jsonb_build_object('state','failed');
  end if;
  update course_ai.run_jobs set state='running',attempt=attempt+1,
    lease_until=least(deadline,at_time+interval '5 seconds'),
    events=course_ai.append_event(events,'running')
  where id=job.id returning * into job;
  return jsonb_build_object('runId',job.id,'attempt',job.attempt,'state',job.state);
end $$;

create function course_ai.finish_run(p_run uuid,p_attempt integer) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  job course_ai.run_jobs;
  hits uuid[] := '{}';
  outcome text;
  coverage text;
begin
  -- Same lock order as retirement. Never lock a job while waiting for its
  -- Storage row. All retrieval here is local, with no external I/O.
  perform 1 from course_ai.run_jobs j
    join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
    join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
    join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
      and o.id=s.object_id and o.version=s.object_version
    where j.id=p_run and j.state='running' and j.attempt=p_attempt for share of o;
  if not found then return false; end if;
  select * into job from course_ai.run_jobs
    where id=p_run and state='running' and attempt=p_attempt for update;
  if not found then return false; end if;
  if clock_timestamp()>=job.deadline or not course_ai.can_execute(job) then
    perform course_ai.stop_job(p_run,case when clock_timestamp()>=job.deadline then 'timeout' else 'unavailable' end);
    return false;
  end if;
  if clock_timestamp()>=job.lease_until then return false; end if;
  select case when count(*) filter (where quality='native')=0 then 'unsupported'
    when bool_and(quality='native') then 'ready' else 'partial' end
    into coverage from course_ai.pages where source_id=job.source_id;
  if job.query_label='?' then
    outcome := 'clarify';
  elsif coverage='unsupported' then
    outcome := 'unsupported';
  elsif job.query_label is not null then
    hits := array(select id from course_ai.passages where source_id=job.source_id and label=job.query_label
      order by page,lo limit 2);
    if cardinality(hits)>1 then outcome := 'clarify'; hits := '{}'; end if;
  else
    if numnode(job.query_terms) between 1 and 63 then
      hits := array(select id from course_ai.passages where source_id=job.source_id and job.query_terms @@ course_ai.passages.terms
        order by ts_rank_cd(course_ai.passages.terms,job.query_terms) desc,page,lo limit 6);
    end if;
  end if;
  outcome := coalesce(outcome,case when cardinality(hits)>0 then 'excerpts'
    when coverage='partial' then 'unsupported' else 'no_evidence' end);

  if clock_timestamp()>=job.deadline or not course_ai.can_execute(job) then
    perform course_ai.stop_job(p_run,case when clock_timestamp()>=job.deadline then 'timeout' else 'unavailable' end);
    return false;
  end if;
  if clock_timestamp()>=job.lease_until then return false; end if;
  insert into course_ai.runs(id,owner_id,request_id,fingerprint,source_id,hits,outcome,events,admitted_at)
    values(job.id,job.owner_id,job.request_id,job.fingerprint,job.source_id,hits,outcome,
      course_ai.append_event(job.events,'completed'),job.admitted_at);
  delete from course_ai.run_jobs where id=job.id;
  return true;
end $$;

-- Both transport modes share authorization, quota, idempotency and retrieval.
create function course_ai.submit(p_request uuid,p_document uuid,p_source uuid,p_message text,p_deferred boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := course_ai.actor();
  source_info jsonb;
  key_hash bytea;
  prior record;
  retry integer;
  query_label text;
  query_terms tsquery;
  run_id uuid;
  ticket jsonb;
  admitted timestamptz := clock_timestamp();
begin
  if actor_id is null then return null; end if;
  if p_request is null or p_message is null or length(p_message) not between 1 and 4000
    or p_message !~ '[^[:space:]]' then return jsonb_build_object('error','invalid_request'); end if;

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
  select id,fingerprint into prior from (
    select id,fingerprint from course_ai.runs where owner_id=actor_id and request_id=p_request
    union all
    select id,fingerprint from course_ai.run_jobs where owner_id=actor_id and request_id=p_request
  ) existing;
  if found then
    if prior.fingerprint<>key_hash then return jsonb_build_object('error','conflict'); end if;
    return course_ai.inspect_run(prior.id,false);
  end if;
  if exists(select from course_ai.admissions where owner_id=actor_id
            and request_key=sha256(uuid_send(p_request))) then
    return jsonb_build_object('error','conflict');
  end if;
  select ceil(extract(epoch from min(admitted_at)+interval '1 minute'-statement_timestamp()))::int
    into retry from course_ai.admissions where owner_id=actor_id
    and admitted_at > statement_timestamp()-interval '1 minute' having count(*)>=30;
  if found then return jsonb_build_object('error','rate_limited','retryAfter',greatest(1,retry)); end if;


  query_label := course_ai.identifier(p_message);
  if query_label is null then query_terms := course_ai.french_query(p_message); end if;
  if clock_timestamp() >= admitted + interval '3 seconds' then return jsonb_build_object('error','timeout'); end if;
  insert into course_ai.admissions(owner_id,request_key,admitted_at)
    values(actor_id,sha256(uuid_send(p_request)),admitted);
  insert into course_ai.run_jobs(owner_id,session_id,request_id,fingerprint,source_id,
    query_label,query_terms,events,admitted_at,deadline)
  values(actor_id,(auth.jwt()->>'session_id')::uuid,p_request,key_hash,p_source,
    query_label,query_terms,course_ai.append_event('[]','queued'),admitted,
    admitted+case when p_deferred then interval '15 seconds' else interval '3 seconds' end)
  returning id into run_id;
  if not p_deferred then
    ticket := course_ai.claim_run(run_id);
    if ticket->>'state'='running' then perform course_ai.finish_run(run_id,(ticket->>'attempt')::integer); end if;
  end if;
  return course_ai.inspect_run(run_id,false);
end $$;

create or replace function course_ai.run(p_request uuid,p_document uuid,p_source uuid,p_message text)
returns jsonb language sql security definer set search_path = '' as $$
  select course_ai.submit(p_request,p_document,p_source,p_message,false)
$$;
create function course_ai.enqueue(p_request uuid,p_document uuid,p_source uuid,p_message text)
returns jsonb language sql security definer set search_path = '' as $$
  select course_ai.submit(p_request,p_document,p_source,p_message,true)
$$;
create function public.course_ai_enqueue(p_request uuid,p_document uuid,p_source uuid,p_message text)
returns jsonb language sql security invoker set search_path = '' as $$
  select course_ai.enqueue(p_request,p_document,p_source,p_message)
$$;
create or replace function public.course_ai_snapshot(p_run uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  select course_ai.inspect_run(p_run,false)
$$;
create function public.course_ai_cancel(p_run uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  select course_ai.inspect_run(p_run,true)
$$;
create function public.course_ai_claim_run(p_run uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select course_ai.claim_run(p_run)
$$;
create function public.course_ai_finish_run(p_run uuid,p_attempt integer)
returns boolean language sql security invoker set search_path = '' as $$
  select course_ai.finish_run(p_run,p_attempt)
$$;

revoke all on function course_ai.submit,course_ai.stop_job,course_ai.can_execute,course_ai.append_event,
  course_ai.enqueue,course_ai.inspect_run,public.course_ai_enqueue,public.course_ai_cancel,
  course_ai.claim_run,course_ai.finish_run,public.course_ai_claim_run,public.course_ai_finish_run
  from public,anon,authenticated,service_role;
grant execute on function course_ai.enqueue,course_ai.inspect_run,public.course_ai_enqueue,
  public.course_ai_cancel to authenticated;
grant execute on function course_ai.claim_run,course_ai.finish_run,public.course_ai_claim_run,
  public.course_ai_finish_run to service_role;
