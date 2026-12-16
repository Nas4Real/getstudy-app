-- Sprint 3 (T3.1 / F68, F69, F60): Atomic whole-workflow budget envelopes.
-- Additive private schema tables & service_role-only RPCs with strict
-- transaction-scoped advisory locks matching 20261213124443_course_ai_runtime_guards.sql
-- (Supavisor transaction-pooler safe), non-double-counted exposure accounting,
-- live emergency kill-switch & private_data_approved checks, uncertain-hold retention
-- across cancel/rollover, and actual-over-reserve halt enforcement.
-- Preserves all existing single-attempt reserve/claim/settle RPCs intact.

create table if not exists course_ai.workflow_envelopes (
  envelope_id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  run_id uuid,
  quota_group text not null check (quota_group in ('student_pool', 'shared_pool')),
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  workflow_kind text not null check (length(btrim(workflow_kind)) between 1 and 64 and workflow_kind = btrim(workflow_kind)),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key text not null check (length(btrim(idempotency_key)) between 1 and 128 and idempotency_key = btrim(idempotency_key)),
  initial_reserved_micro_usd bigint not null check (initial_reserved_micro_usd >= 0),
  unclaimed_micro_usd bigint not null check (unclaimed_micro_usd >= 0 and unclaimed_micro_usd <= initial_reserved_micro_usd),
  planned_stages_json jsonb not null check (jsonb_typeof(planned_stages_json) = 'array' and jsonb_array_length(planned_stages_json) between 1 and 16),
  envelope_state text not null default 'open' check (envelope_state in ('open', 'closed', 'halted_over_reserve')),
  over_reserve_halted boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  closed_at timestamptz,
  unique (user_id, idempotency_key),
  check (envelope_state = 'open' or unclaimed_micro_usd = 0),
  check (not over_reserve_halted or envelope_state = 'halted_over_reserve')
);
alter table course_ai.workflow_envelopes enable row level security;
revoke all on course_ai.workflow_envelopes from public, anon, authenticated, service_role;

create index if not exists course_ai_workflow_envelopes_period_user_open_idx
  on course_ai.workflow_envelopes (period_key, user_id)
  where envelope_state = 'open';
create index if not exists course_ai_workflow_envelopes_period_group_open_idx
  on course_ai.workflow_envelopes (period_key, quota_group)
  where envelope_state = 'open';

create table if not exists course_ai.workflow_envelope_leaves (
  leaf_id uuid primary key default gen_random_uuid(),
  envelope_id uuid not null references course_ai.workflow_envelopes (envelope_id) on delete restrict,
  attempt_id uuid not null unique references course_ai.ledger_attempts (attempt_id) on delete restrict,
  stage_name text not null check (length(btrim(stage_name)) between 1 and 64 and stage_name = btrim(stage_name)),
  stage_index integer not null check (stage_index >= 0),
  allocated_micro_usd bigint not null check (allocated_micro_usd >= 0),
  created_at timestamptz not null default clock_timestamp(),
  unique (envelope_id, stage_index)
);
alter table course_ai.workflow_envelope_leaves enable row level security;
revoke all on course_ai.workflow_envelope_leaves from public, anon, authenticated, service_role;

create index if not exists course_ai_workflow_envelope_leaves_env_idx
  on course_ai.workflow_envelope_leaves (envelope_id, stage_index);

-- Non-double-counted exposure invariant:
--   exposure = settled_leaves + active_leaf_holds + uncertain_leaf_holds + unclaimed_parent_holds.
create or replace function course_ai.current_exposure_micro_usd(
  p_period_key text,
  p_user_id uuid default null,
  p_quota_group text default null
) returns bigint
language sql stable security definer set search_path = '' as $$
  select (
    coalesce((
      select sum(
        case
          when dispatch_state = 'settled' then settled_micro_usd
          when dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then reserved_micro_usd
          else 0::bigint
        end
      )
      from course_ai.ledger_attempts
      where (period_key = p_period_key or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
        and (p_user_id is null or user_id = p_user_id)
        and (p_quota_group is null or quota_group = p_quota_group)
    ), 0::bigint)
    +
    coalesce((
      select sum(unclaimed_micro_usd)
      from course_ai.workflow_envelopes
      where envelope_state = 'open'
        and (p_user_id is null or user_id = p_user_id)
        and (p_quota_group is null or quota_group = p_quota_group)
    ), 0::bigint)
  )::bigint
$$;
revoke all on function course_ai.current_exposure_micro_usd(text, uuid, text) from public, anon, authenticated;
grant execute on function course_ai.current_exposure_micro_usd(text, uuid, text) to service_role;

-- Atomically reserve a complete mandatory workflow (solver + V2 critic + optional repair+recheck)
-- against live emergency kill switches, endpoint approvals, concurrency/RPM/TPM, and caps.
create or replace function course_ai.reserve_workflow_envelope(
  p_user_id uuid,
  p_run_id uuid,
  p_workflow_kind text,
  p_quota_group text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_stages jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing course_ai.workflow_envelopes;
  pol course_ai.budget_policies;
  aq course_ai.account_quotas;
  v_has_aq boolean;
  ep course_ai.endpoint_approvals;
  v_stage jsonb;
  v_stage_name text;
  v_endpoint_id text;
  v_capability text;
  v_est_in integer;
  v_est_out integer;
  v_stage_reserve bigint;
  v_total_reserve bigint := 0;
  v_planned jsonb := '[]'::jsonb;
  v_ep_id text;
  v_account_cap bigint;
  v_pool_cap bigint;
  v_account_exp bigint;
  v_pool_exp bigint;
  v_global_exp bigint;
  v_active_slots integer;
  v_recent_rpm integer;
  v_recent_tpm bigint;
  v_stage_count_for_ep integer;
  v_stage_tokens_for_ep bigint;
  v_envelope_id uuid;
  v_idx integer := 0;
begin
  if p_user_id is null
     or p_workflow_kind is null or length(btrim(p_workflow_kind)) not between 1 and 64 or p_workflow_kind <> btrim(p_workflow_kind)
     or p_quota_group is null or p_quota_group not in ('student_pool', 'shared_pool')
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_stages is null or jsonb_typeof(p_stages) <> 'array'
     or jsonb_array_length(p_stages) not between 1 and 16 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  for v_stage in select value from jsonb_array_elements(p_stages) loop
    if jsonb_typeof(v_stage) <> 'object' then
      return jsonb_build_object('error', 'invalid_request');
    end if;
    v_stage_name := v_stage->>'stageName';
    v_endpoint_id := v_stage->>'endpointId';
    v_capability := v_stage->>'capability';
    if v_stage_name is null or length(btrim(v_stage_name)) not between 1 and 64 or v_stage_name <> btrim(v_stage_name)
       or v_endpoint_id is null or length(btrim(v_endpoint_id)) not between 1 and 128 or v_endpoint_id <> btrim(v_endpoint_id)
       or v_capability is null or length(btrim(v_capability)) not between 1 and 64 or v_capability <> btrim(v_capability)
       or (v_stage->>'estInputTokens') is null or (v_stage->>'estInputTokens') !~ '^\d+$'
       or (v_stage->>'estOutputTokens') is null or (v_stage->>'estOutputTokens') !~ '^\d+$' then
      return jsonb_build_object('error', 'invalid_request');
    end if;
    begin
      v_est_in := (v_stage->>'estInputTokens')::integer;
      v_est_out := (v_stage->>'estOutputTokens')::integer;
    exception when numeric_value_out_of_range then
      return jsonb_build_object('error', 'invalid_request');
    end;
    if v_est_in < 0 or v_est_out < 0 then
      return jsonb_build_object('error', 'invalid_request');
    end if;
  end loop;

  -- Canonical lock order matching 20261213124443_course_ai_runtime_guards.sql:
  -- (7151221, 1) -> (1, period) -> (2, sorted distinct endpoint_ids) -> (3, user:period).
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  for v_ep_id in
    select distinct (elem->>'endpointId') as ep_id
      from jsonb_array_elements(p_stages) as elem
     order by ep_id asc
  loop
    perform pg_advisory_xact_lock(2, hashtext(v_ep_id));
  end loop;
  perform pg_advisory_xact_lock(3, hashtext(p_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.workflow_envelopes
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.payload_sha256 = p_payload_sha256
       and existing.period_key = p_period_key
       and existing.quota_group = p_quota_group
       and existing.workflow_kind = p_workflow_kind
       and existing.run_id is not distinct from p_run_id then
      return jsonb_build_object(
        'envelopeId', existing.envelope_id,
        'state', existing.envelope_state,
        'initialReservedMicroUsd', existing.initial_reserved_micro_usd,
        'unclaimedMicroUsd', existing.unclaimed_micro_usd,
        'plannedStages', existing.planned_stages_json,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  -- Live emergency kill-switch guard (fail closed if either global or external inference is disabled).
  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  -- Enforce current UTC billing period (parity with course_ai.admit_for_run).
  if p_period_key <> to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') then
    return jsonb_build_object('error', 'invalid_period');
  end if;

  select * into pol from course_ai.budget_policies where period_key = p_period_key and active;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;

  for v_ep_id in
    select distinct (elem->>'endpointId') as ep_id
      from jsonb_array_elements(p_stages) as elem
     order by ep_id asc
  loop
    select * into ep from course_ai.endpoint_approvals where endpoint_id = v_ep_id;
    if not found then
      return jsonb_build_object('error', 'endpoint_not_approved', 'endpointId', v_ep_id);
    end if;
    if ep.approval_status = 'quarantined' then
      return jsonb_build_object('error', 'endpoint_quarantined', 'endpointId', v_ep_id);
    end if;
    if ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection or not ep.private_data_approved then
      return jsonb_build_object('error', 'endpoint_not_approved', 'endpointId', v_ep_id);
    end if;
    if ep.expires_at <= clock_timestamp() then
      return jsonb_build_object('error', 'endpoint_expired', 'endpointId', v_ep_id);
    end if;

    select count(*)::int,
           coalesce(sum((elem->>'estInputTokens')::bigint + (elem->>'estOutputTokens')::bigint), 0::bigint)
      into v_stage_count_for_ep, v_stage_tokens_for_ep
      from jsonb_array_elements(p_stages) as elem
     where elem->>'endpointId' = v_ep_id;

    select count(*)::int into v_active_slots
      from course_ai.ledger_attempts
     where endpoint_id = v_ep_id
       and dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');
    if v_active_slots >= ep.max_concurrency then
      return jsonb_build_object('error', 'concurrency_limit_reached', 'endpointId', v_ep_id);
    end if;

    select count(*)::int,
           coalesce(sum(est_input_tokens::bigint + est_output_tokens::bigint), 0::bigint)
      into v_recent_rpm, v_recent_tpm
      from course_ai.ledger_attempts
     where endpoint_id = v_ep_id
       and created_at > clock_timestamp() - interval '60 seconds'
       and dispatch_state <> 'released';
    if v_recent_rpm + v_stage_count_for_ep > ep.max_rpm then
      return jsonb_build_object('error', 'rpm_limit_reached', 'endpointId', v_ep_id);
    end if;
    if v_recent_tpm + v_stage_tokens_for_ep > ep.max_tpm::bigint then
      return jsonb_build_object('error', 'tpm_limit_reached', 'endpointId', v_ep_id);
    end if;
  end loop;

  v_idx := 0;
  for v_stage in select value from jsonb_array_elements(p_stages) loop
    v_stage_name := v_stage->>'stageName';
    v_endpoint_id := v_stage->>'endpointId';
    v_capability := v_stage->>'capability';
    v_est_in := (v_stage->>'estInputTokens')::integer;
    v_est_out := (v_stage->>'estOutputTokens')::integer;

    select * into ep from course_ai.endpoint_approvals where endpoint_id = v_endpoint_id;
    v_stage_reserve := course_ai.compute_reserve_micro_usd(
      v_est_in, v_est_out, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
    );
    if v_stage_reserve <= 0 then
      return jsonb_build_object('error', 'invalid_reserve', 'endpointId', v_endpoint_id);
    end if;
    v_total_reserve := v_total_reserve + v_stage_reserve;
    v_planned := v_planned || jsonb_build_array(jsonb_build_object(
      'stageIndex', v_idx,
      'stageName', v_stage_name,
      'endpointId', v_endpoint_id,
      'capability', v_capability,
      'estInputTokens', v_est_in,
      'estOutputTokens', v_est_out,
      'inputNanoUsdPerToken', ep.input_nano_usd_per_token,
      'outputNanoUsdPerToken', ep.output_nano_usd_per_token,
      'reservedMicroUsd', v_stage_reserve
    ));
    v_idx := v_idx + 1;
  end loop;

  v_pool_cap := case when p_quota_group = 'student_pool' then pol.student_pool_micro_usd else pol.shared_pool_micro_usd end;

  select * into aq
    from course_ai.account_quotas
   where period_key = p_period_key and user_id = p_user_id
     for share;
  v_has_aq := found;
  if v_has_aq and aq.ai_paused then
    return jsonb_build_object('error', 'account_ai_paused');
  end if;
  if v_has_aq and (aq.expires_at is null or aq.expires_at > clock_timestamp()) then
    v_account_cap := least(aq.cap_micro_usd, v_pool_cap, pol.global_cap_micro_usd);
  else
    v_account_cap := least(pol.default_account_cap_micro_usd, v_pool_cap, pol.global_cap_micro_usd);
  end if;

  v_account_exp := course_ai.current_exposure_micro_usd(p_period_key, p_user_id, null);
  if v_account_exp + v_total_reserve > v_account_cap then
    return jsonb_build_object('error', 'account_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  v_pool_exp := course_ai.current_exposure_micro_usd(p_period_key, null, p_quota_group);
  if v_pool_exp + v_total_reserve > v_pool_cap then
    return jsonb_build_object('error', 'pool_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  v_global_exp := course_ai.current_exposure_micro_usd(p_period_key, null, null);
  if v_global_exp + v_total_reserve > pol.global_cap_micro_usd then
    return jsonb_build_object('error', 'global_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  begin
    insert into course_ai.workflow_envelopes (
      user_id, run_id, quota_group, period_key, workflow_kind,
      payload_sha256, idempotency_key,
      initial_reserved_micro_usd, unclaimed_micro_usd,
      planned_stages_json, envelope_state, over_reserve_halted
    ) values (
      p_user_id, p_run_id, p_quota_group, p_period_key, p_workflow_kind,
      p_payload_sha256, p_idempotency_key,
      v_total_reserve, v_total_reserve,
      v_planned, 'open', false
    ) returning envelope_id into v_envelope_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'idempotency_conflict');
  end;

  return jsonb_build_object(
    'envelopeId', v_envelope_id,
    'state', 'open',
    'initialReservedMicroUsd', v_total_reserve,
    'unclaimedMicroUsd', v_total_reserve,
    'plannedStages', v_planned,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function course_ai.reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) to service_role;

-- Atomically convert a portion of an open parent workflow envelope into a child ledger_attempt.
create or replace function course_ai.convert_envelope_to_leaf_attempt(
  p_envelope_id uuid,
  p_user_id uuid,
  p_stage_index integer,
  p_stage_name text,
  p_endpoint_id text,
  p_capability text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_job_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  env course_ai.workflow_envelopes;
  ep course_ai.endpoint_approvals;
  existing_attempt course_ai.ledger_attempts;
  existing_leaf course_ai.workflow_envelope_leaves;
  v_period text;
  v_owner uuid;
  v_leaf_reserve bigint;
  v_active_slots integer;
  v_recent_rpm integer;
  v_recent_tpm bigint;
  v_attempt_id uuid;
  v_leaf_id uuid;
  v_new_unclaimed bigint;
begin
  if p_envelope_id is null or p_user_id is null
     or p_stage_index is null or p_stage_index < 0
     or p_stage_name is null or length(btrim(p_stage_name)) not between 1 and 64 or p_stage_name <> btrim(p_stage_name)
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128 or p_endpoint_id <> btrim(p_endpoint_id)
     or p_capability is null or length(btrim(p_capability)) not between 1 and 64 or p_capability <> btrim(p_capability)
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, user_id into v_period, v_owner
    from course_ai.workflow_envelopes
   where envelope_id = p_envelope_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into env from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  if not found or env.user_id <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  select * into existing_attempt
    from course_ai.ledger_attempts
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    select * into existing_leaf
      from course_ai.workflow_envelope_leaves
     where attempt_id = existing_attempt.attempt_id and envelope_id = p_envelope_id;
    if found
       and existing_leaf.stage_index = p_stage_index
       and existing_leaf.stage_name = p_stage_name
       and existing_attempt.payload_sha256 = p_payload_sha256
       and existing_attempt.endpoint_id = p_endpoint_id
       and existing_attempt.capability = p_capability
       and existing_attempt.est_input_tokens = p_est_input_tokens
       and existing_attempt.est_output_tokens = p_est_output_tokens then
      return jsonb_build_object(
        'leafId', existing_leaf.leaf_id,
        'attemptId', existing_attempt.attempt_id,
        'envelopeId', env.envelope_id,
        'state', existing_attempt.dispatch_state,
        'reservedMicroUsd', existing_attempt.reserved_micro_usd,
        'remainingUnclaimedMicroUsd', env.unclaimed_micro_usd,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  if env.over_reserve_halted or env.envelope_state = 'halted_over_reserve' then
    return jsonb_build_object('error', 'envelope_halted_over_reserve');
  end if;
  if env.envelope_state <> 'open' then
    return jsonb_build_object('error', 'envelope_closed');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  if exists (
    select 1 from course_ai.account_quotas
     where period_key = env.period_key and user_id = p_user_id and ai_paused
  ) then
    return jsonb_build_object('error', 'account_ai_paused');
  end if;

  if exists (
    select 1 from course_ai.workflow_envelope_leaves
     where envelope_id = p_envelope_id and stage_index = p_stage_index
  ) then
    return jsonb_build_object('error', 'stage_already_converted');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id;
  if not found then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if ep.approval_status = 'quarantined' then
    return jsonb_build_object('error', 'endpoint_quarantined');
  end if;
  if ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection or not ep.private_data_approved then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if ep.expires_at <= clock_timestamp() then
    return jsonb_build_object('error', 'endpoint_expired');
  end if;

  v_leaf_reserve := course_ai.compute_reserve_micro_usd(
    p_est_input_tokens, p_est_output_tokens, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
  );
  if v_leaf_reserve <= 0 then
    return jsonb_build_object('error', 'invalid_reserve');
  end if;
  if v_leaf_reserve > env.unclaimed_micro_usd then
    return jsonb_build_object(
      'error', 'envelope_insufficient_unclaimed',
      'requiredMicroUsd', v_leaf_reserve,
      'unclaimedMicroUsd', env.unclaimed_micro_usd
    );
  end if;

  select count(*)::int into v_active_slots
    from course_ai.ledger_attempts
   where endpoint_id = p_endpoint_id
     and dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');
  if v_active_slots >= ep.max_concurrency then
    return jsonb_build_object('error', 'concurrency_limit_reached');
  end if;

  select count(*)::int,
         coalesce(sum(est_input_tokens::bigint + est_output_tokens::bigint), 0::bigint)
    into v_recent_rpm, v_recent_tpm
    from course_ai.ledger_attempts
   where endpoint_id = p_endpoint_id
     and created_at > clock_timestamp() - interval '60 seconds'
     and dispatch_state <> 'released';
  if v_recent_rpm >= ep.max_rpm then
    return jsonb_build_object('error', 'rpm_limit_reached');
  end if;
  if v_recent_tpm + p_est_input_tokens::bigint + p_est_output_tokens::bigint > ep.max_tpm::bigint then
    return jsonb_build_object('error', 'tpm_limit_reached');
  end if;

  v_new_unclaimed := env.unclaimed_micro_usd - v_leaf_reserve;
  update course_ai.workflow_envelopes
     set unclaimed_micro_usd = v_new_unclaimed,
         updated_at = clock_timestamp()
   where envelope_id = p_envelope_id;

  insert into course_ai.ledger_attempts (
    user_id, run_id, job_id, endpoint_id, capability, quota_group, period_key,
    payload_sha256, idempotency_key,
    est_input_tokens, est_output_tokens,
    input_nano_usd_per_token, output_nano_usd_per_token,
    reserved_micro_usd, dispatch_state, remote_occupied, provider_at_reserve
  ) values (
    p_user_id, env.run_id, p_job_id, p_endpoint_id, p_capability, env.quota_group, env.period_key,
    p_payload_sha256, p_idempotency_key,
    p_est_input_tokens, p_est_output_tokens,
    ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
    v_leaf_reserve, 'reserved', false, ep.provider
  ) returning attempt_id into v_attempt_id;

  insert into course_ai.workflow_envelope_leaves (
    envelope_id, attempt_id, stage_name, stage_index, allocated_micro_usd
  ) values (
    p_envelope_id, v_attempt_id, p_stage_name, p_stage_index, v_leaf_reserve
  ) returning leaf_id into v_leaf_id;

  return jsonb_build_object(
    'leafId', v_leaf_id,
    'attemptId', v_attempt_id,
    'envelopeId', p_envelope_id,
    'state', 'reserved',
    'reservedMicroUsd', v_leaf_reserve,
    'remainingUnclaimedMicroUsd', v_new_unclaimed,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) from public, anon, authenticated;
grant execute on function course_ai.convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) to service_role;

-- Claim remote send for a multi-stage workflow leaf attempt (re-verifies live endpoint approval,
-- ZDR/private_data_approved, emergency kill switches, and parent envelope halt state).
create or replace function course_ai.claim_envelope_leaf_dispatch(
  p_envelope_id uuid,
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  env course_ai.workflow_envelopes;
  att course_ai.ledger_attempts;
  ep course_ai.endpoint_approvals;
begin
  if p_envelope_id is null or p_attempt_id is null or p_user_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select a.period_key, a.endpoint_id, a.user_id into v_period, v_endpoint, v_owner
    from course_ai.workflow_envelope_leaves l
    join course_ai.ledger_attempts a on a.attempt_id = l.attempt_id
   where l.envelope_id = p_envelope_id and l.attempt_id = p_attempt_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into env from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found or att.user_id <> p_user_id then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;
  if att.dispatch_state <> 'reserved' then
    return jsonb_build_object('error', 'already_dispatched', 'state', att.dispatch_state);
  end if;

  if env.over_reserve_halted or env.envelope_state = 'halted_over_reserve' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'envelope_halted_over_reserve');
  end if;

  if env.envelope_state <> 'open' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'envelope_closed');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  if exists (
    select 1 from course_ai.account_quotas
     where period_key = env.period_key and user_id = p_user_id and ai_paused
  ) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'account_ai_paused');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = att.endpoint_id;
  if not found or ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection
     or not ep.private_data_approved or ep.expires_at <= clock_timestamp() then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;

  update course_ai.ledger_attempts
     set dispatch_state = 'sending',
         remote_occupied = true,
         dispatched_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where attempt_id = att.attempt_id;

  return jsonb_build_object(
    'envelopeId', p_envelope_id,
    'attemptId', att.attempt_id,
    'state', 'sending',
    'remoteOccupied', true
  );
end $$;
revoke all on function course_ai.claim_envelope_leaf_dispatch(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function course_ai.claim_envelope_leaf_dispatch(uuid, uuid, uuid) to service_role;

-- Settle a child leaf attempt belonging to a workflow envelope (preserving full telemetry).
-- If actual cost exceeds the leaf reserve, records REAL actual charge (never clamps!)
-- and halts the parent envelope so no subsequent stages dispatch on this workflow.
create or replace function course_ai.settle_envelope_leaf(
  p_envelope_id uuid,
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer default null,
  p_retry_after_sec integer default null,
  p_reported_micro_usd bigint default null,
  p_served_model_revision text default null,
  p_cached_input_tokens integer default null,
  p_reasoning_output_tokens integer default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_leaf course_ai.workflow_envelope_leaves;
  v_res jsonb;
  v_over bigint := 0;
  v_halted boolean := false;
begin
  if p_envelope_id is null or p_attempt_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_leaf
    from course_ai.workflow_envelope_leaves
   where envelope_id = p_envelope_id and attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;

  v_res := course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens
  );
  if v_res ? 'error' then
    return v_res;
  end if;

  v_over := coalesce((v_res->>'overReserveMicroUsd')::bigint, 0::bigint);
  if v_over > 0 then
    update course_ai.workflow_envelopes
       set over_reserve_halted = true,
           envelope_state = 'halted_over_reserve',
           unclaimed_micro_usd = 0,
           closed_at = coalesce(closed_at, clock_timestamp()),
           updated_at = clock_timestamp()
     where envelope_id = p_envelope_id;
    v_halted := true;
  end if;

  return v_res || jsonb_build_object(
    'envelopeId', p_envelope_id,
    'stageName', v_leaf.stage_name,
    'stageIndex', v_leaf.stage_index,
    'envelopeHaltedOverReserve', v_halted
  );
end $$;
revoke all on function course_ai.settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) from public, anon, authenticated;
grant execute on function course_ai.settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) to service_role;

-- Release ONLY the unclaimed parent hold of a workflow envelope.
-- NEVER releases active, sending, uncertain_quarantined, or settled child leaf holds!
create or replace function course_ai.release_unused_envelope(
  p_envelope_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  env course_ai.workflow_envelopes;
  v_period text;
  v_owner uuid;
  v_released bigint;
  v_retained_leaf_hold bigint;
begin
  if p_envelope_id is null or p_user_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, user_id into v_period, v_owner
    from course_ai.workflow_envelopes
   where envelope_id = p_envelope_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into env from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  if not found or env.user_id <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  v_released := env.unclaimed_micro_usd;
  if env.envelope_state = 'open' then
    update course_ai.workflow_envelopes
       set unclaimed_micro_usd = 0,
           envelope_state = 'closed',
           closed_at = clock_timestamp(),
           updated_at = clock_timestamp()
     where envelope_id = p_envelope_id;
  end if;

  select coalesce(sum(
    case
      when a.dispatch_state = 'settled' then a.settled_micro_usd
      when a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then a.reserved_micro_usd
      else 0::bigint
    end
  ), 0::bigint)::bigint
    into v_retained_leaf_hold
    from course_ai.workflow_envelope_leaves l
    join course_ai.ledger_attempts a on a.attempt_id = l.attempt_id
   where l.envelope_id = p_envelope_id;

  return jsonb_build_object(
    'envelopeId', p_envelope_id,
    'state', case when env.envelope_state = 'open' then 'closed' else env.envelope_state end,
    'releasedUnclaimedMicroUsd', v_released,
    'retainedLeafExposureMicroUsd', v_retained_leaf_hold,
    'idempotent', (env.envelope_state <> 'open')
  );
end $$;
revoke all on function course_ai.release_unused_envelope(uuid, uuid) from public, anon, authenticated;
grant execute on function course_ai.release_unused_envelope(uuid, uuid) to service_role;

-- PostgREST-exposed service_role-only wrappers in public schema.
create or replace function public.course_ai_reserve_workflow_envelope(
  p_user_id uuid,
  p_run_id uuid,
  p_workflow_kind text,
  p_quota_group text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_stages jsonb
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.reserve_workflow_envelope(
    p_user_id, p_run_id, p_workflow_kind, p_quota_group,
    p_period_key, p_payload_sha256, p_idempotency_key, p_stages
  );
$$;
revoke all on function public.course_ai_reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.course_ai_reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) to service_role;

create or replace function public.course_ai_convert_envelope_to_leaf_attempt(
  p_envelope_id uuid,
  p_user_id uuid,
  p_stage_index integer,
  p_stage_name text,
  p_endpoint_id text,
  p_capability text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_job_id uuid default null
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.convert_envelope_to_leaf_attempt(
    p_envelope_id, p_user_id, p_stage_index, p_stage_name,
    p_endpoint_id, p_capability, p_payload_sha256, p_idempotency_key,
    p_est_input_tokens, p_est_output_tokens, p_job_id
  );
$$;
revoke all on function public.course_ai_convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) from public, anon, authenticated;
grant execute on function public.course_ai_convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) to service_role;

create or replace function public.course_ai_claim_envelope_leaf_dispatch(
  p_envelope_id uuid,
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.claim_envelope_leaf_dispatch(p_envelope_id, p_attempt_id, p_user_id);
$$;
revoke all on function public.course_ai_claim_envelope_leaf_dispatch(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.course_ai_claim_envelope_leaf_dispatch(uuid, uuid, uuid) to service_role;

create or replace function public.course_ai_settle_envelope_leaf(
  p_envelope_id uuid,
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer default null,
  p_retry_after_sec integer default null,
  p_reported_micro_usd bigint default null,
  p_served_model_revision text default null,
  p_cached_input_tokens integer default null,
  p_reasoning_output_tokens integer default null
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.settle_envelope_leaf(
    p_envelope_id, p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec, p_reported_micro_usd,
    p_served_model_revision, p_cached_input_tokens, p_reasoning_output_tokens
  );
$$;
revoke all on function public.course_ai_settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) from public, anon, authenticated;
grant execute on function public.course_ai_settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) to service_role;

create or replace function public.course_ai_release_unused_envelope(
  p_envelope_id uuid,
  p_user_id uuid
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.release_unused_envelope(p_envelope_id, p_user_id);
$$;
revoke all on function public.course_ai_release_unused_envelope(uuid, uuid) from public, anon, authenticated;
grant execute on function public.course_ai_release_unused_envelope(uuid, uuid) to service_role;
