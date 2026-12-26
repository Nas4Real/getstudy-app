-- Stage 3 (Slice 3A.1 — C12, H09, H23 / Fault #10):
-- Round-robin per-batch telemetry pruning with persisted starting-table cursor,
-- closed 7-table CASE dispatch (zero dynamic SQL), per-table non-blocking overlap guard,
-- and heartbeat retention index. Legacy public.prune_expired_telemetry remains untouched.

create table if not exists document_internal.prune_cursor (
  id smallint primary key check (id = 1),
  next_table_index smallint not null default 0 check (next_table_index between 0 and 6),
  updated_at timestamptz not null default clock_timestamp()
);

alter table document_internal.prune_cursor enable row level security;
alter table document_internal.prune_cursor force row level security;
revoke all on table document_internal.prune_cursor
  from public, anon, authenticated, service_role;

insert into document_internal.prune_cursor (id, next_table_index)
values (1, 0)
on conflict (id) do nothing;

-- Production Rollout Note (H24): For populated tables, pre-create with CONCURRENTLY
-- and run scripts/verify-online-indexes.mjs before applying this migration.
create index if not exists worker_heartbeats_last_heartbeat_idx
  on document_internal.worker_heartbeats (last_heartbeat_at);

create or replace function security_internal.get_prune_telemetry_cursor()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_idx smallint;
begin
  select next_table_index into v_idx
    from document_internal.prune_cursor
   where id = 1;
  return coalesce(v_idx, 0)::integer;
end $$;

revoke all on function security_internal.get_prune_telemetry_cursor()
  from public, anon, authenticated, service_role;
grant execute on function security_internal.get_prune_telemetry_cursor()
  to service_role;

create or replace function security_internal.advance_prune_telemetry_cursor(
  p_next_index integer
) returns integer
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_next smallint;
begin
  if p_next_index is null or p_next_index not between 0 and 6 then
    raise exception using errcode = '22023', message = 'Invalid prune cursor index';
  end if;
  v_next := p_next_index::smallint;
  insert into document_internal.prune_cursor (id, next_table_index, updated_at)
  values (1, v_next, clock_timestamp())
  on conflict (id) do update
    set next_table_index = excluded.next_table_index,
        updated_at = excluded.updated_at;
  return v_next::integer;
end $$;

revoke all on function security_internal.advance_prune_telemetry_cursor(integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.advance_prune_telemetry_cursor(integer)
  to service_role;

create or replace function security_internal.prune_expired_telemetry_step(
  p_table text,
  p_batch_size integer default 5000
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '8000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_limit integer := greatest(100, least(coalesce(p_batch_size, 5000), 5000));
  v_ordinal integer;
  v_rows integer := 0;
begin
  v_ordinal := case p_table
    when 'session_metadata' then 0
    when 'run_stage_metrics' then 1
    when 'safety_events' then 2
    when 'worker_heartbeats' then 3
    when 'index_job_metrics' then 4
    when 'staged_pdf_batches' then 5
    when 'ai_action_proposals' then 6
    else null
  end;

  if v_ordinal is null then
    raise exception using errcode = '22023', message = 'Invalid telemetry pruning target';
  end if;

  -- Non-blocking per-table overlap guard distinguishes busy vs empty cleanly (H23).
  if not pg_try_advisory_xact_lock(7151301, v_ordinal) then
    return jsonb_build_object(
      'table', p_table,
      'deleted', 0,
      'hasMore', false,
      'skipped', 'busy'
    );
  end if;

  case p_table
    when 'session_metadata' then
      with doomed as (
        select ctid from security_internal.session_metadata
         where last_seen_at < now() - interval '30 days'
         limit v_limit
      )
      delete from security_internal.session_metadata t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'run_stage_metrics' then
      with doomed as (
        select ctid from course_ai.run_stage_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.run_stage_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'safety_events' then
      with doomed as (
        select ctid from course_ai.safety_events
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.safety_events t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'worker_heartbeats' then
      with doomed as (
        select ctid from document_internal.worker_heartbeats
         where last_heartbeat_at < now() - interval '7 days'
         limit v_limit
      )
      delete from document_internal.worker_heartbeats t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'index_job_metrics' then
      with doomed as (
        select ctid from document_internal.index_job_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from document_internal.index_job_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'staged_pdf_batches' then
      with doomed as (
        select ctid from document_internal.staged_pdf_batches
         where created_at < now() - interval '24 hours'
         limit v_limit
      )
      delete from document_internal.staged_pdf_batches t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'ai_action_proposals' then
      with batch as (
        select id from public.ai_action_proposals
         where status = 'pending' and expires_at < now()
         order by expires_at
         limit v_limit
         for update skip locked
      )
      update public.ai_action_proposals p
         set status = 'expired'
        from batch b
       where p.id = b.id
         and p.status = 'pending';
      get diagnostics v_rows = row_count;
  end case;

  return jsonb_build_object(
    'table', p_table,
    'deleted', v_rows,
    'hasMore', (v_rows >= v_limit),
    'skipped', null
  );
end $$;

revoke all on function security_internal.prune_expired_telemetry_step(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.prune_expired_telemetry_step(text, integer)
  to service_role;

create or replace function public.get_prune_telemetry_cursor()
returns integer
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
  select security_internal.get_prune_telemetry_cursor();
$$;

revoke all on function public.get_prune_telemetry_cursor()
  from public, anon, authenticated, service_role;
grant execute on function public.get_prune_telemetry_cursor()
  to service_role;

create or replace function public.advance_prune_telemetry_cursor(
  p_next_index integer
) returns integer
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
  select security_internal.advance_prune_telemetry_cursor(p_next_index);
$$;

revoke all on function public.advance_prune_telemetry_cursor(integer)
  from public, anon, authenticated, service_role;
grant execute on function public.advance_prune_telemetry_cursor(integer)
  to service_role;

create or replace function public.prune_expired_telemetry_step(
  p_table text,
  p_batch_size integer default 5000
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '8000ms'
set lock_timeout = '2000ms'
as $$
  select security_internal.prune_expired_telemetry_step(p_table, p_batch_size);
$$;

revoke all on function public.prune_expired_telemetry_step(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.prune_expired_telemetry_step(text, integer)
  to service_role;
