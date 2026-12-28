-- PR B0: Durable Workflow Outbox, Atomic Stage Dispatch Claims, Settlement+Checkpoint Atomicity,
-- Absolute Persisted UTC Deadlines, and Deployment-Epoch Rollback Controls.
--
-- Security & Financial Invariants:
--   1. All new private tables live in `course_ai`, enable + FORCE ROW LEVEL SECURITY,
--      and revoke ALL privileges from `public, anon, authenticated, service_role`.
--   2. Student content & content-derived digests (`payload_sha256`, `checkpoint_json`) stay
--      exclusively in RLS-protected Supabase (`eu-west-3`); only randomly generated pseudonymous
--      UUIDs (`run_id`) pass through Vercel Workflow.
--   3. Every paid provider stage acquires an atomic DB dispatch claim per immutable
--      `(run_id, stage_name, repair_gen)` before egress.
--   4. Settlement (`course_ai.settle_attempt_v2`) and durable result checkpoint persistence
--      commit atomically in ONE Postgres transaction — even when `global_ai_disabled`,
--      `cancel_requested_at`, or a security rollback is active (recording exact spend while
--      setting `disclosure_allowed = false`).
--   5. Absolute UTC deadlines (`deadline_utc`) are persisted in Postgres and enforced across
--      process restarts and pinned Workflow replays.
--   6. Canonical lock ordering matches `course_ai.reserve_attempt` / `claim_dispatch` /
--      `settle_attempt` / `sweep_stale_ledger_attempts`:
--      (7151221, 1) -> (1, period) -> (2, endpoint) -> (3, user:period)
--      -> `v83_workflow_outbox FOR UPDATE` -> `v83_stage_claims FOR UPDATE`.

-- 1. Environment-scoped deployment epoch & rollback control (enforced even on old pinned deployments).
create table if not exists course_ai.v83_deployment_controls (
  environment text primary key check (environment in ('local', 'staging', 'production')),
  min_deployment_epoch integer not null default 1 check (min_deployment_epoch >= 1),
  v83_enabled boolean not null default false,
  reason text not null default 'initial' check (length(btrim(reason)) between 1 and 500),
  updated_by text not null default 'migration' check (length(btrim(updated_by)) between 1 and 128),
  updated_at timestamptz not null default clock_timestamp()
);

alter table course_ai.v83_deployment_controls enable row level security;
alter table course_ai.v83_deployment_controls force row level security;
revoke all on table course_ai.v83_deployment_controls from public, anon, authenticated, service_role;

insert into course_ai.v83_deployment_controls (environment, min_deployment_epoch, v83_enabled, reason, updated_by)
values
  ('local', 1, true, 'local development & CI qualification', 'migration'),
  ('staging', 1, false, 'fail-closed until staging V8.3 qualification', 'migration'),
  ('production', 1, false, 'fail-closed Production V8.3 NO_GO default', 'migration')
on conflict (environment) do nothing;

-- 2. Durable Workflow Outbox (binds owner+idempotency -> pseudonymous run_id, worker claim lease,
--    Workflow SDK workflow_run_id, persisted absolute UTC deadline, and cancellation state).
create table if not exists course_ai.v83_workflow_outbox (
  run_id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  environment text not null check (environment in ('local', 'staging', 'production')),
  idempotency_key text not null check (
    length(btrim(idempotency_key)) between 8 and 128
    and idempotency_key = btrim(idempotency_key)
  ),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  deployment_epoch integer not null default 1 check (deployment_epoch >= 1),
  workflow_run_id text check (
    workflow_run_id is null
    or (length(btrim(workflow_run_id)) between 1 and 160 and workflow_run_id = btrim(workflow_run_id))
  ),
  outbox_state text not null default 'pending_start' check (
    outbox_state in ('pending_start', 'started', 'completed', 'cancelled', 'failed')
  ),
  worker_claim_token uuid,
  worker_claim_expires_at timestamptz,
  deadline_utc timestamptz not null,
  cancel_requested_at timestamptz,
  cancel_reason text check (
    cancel_reason is null or length(btrim(cancel_reason)) between 1 and 200
  ),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (owner_id, idempotency_key)
);

create unique index if not exists v83_workflow_outbox_workflow_run_id_uidx
  on course_ai.v83_workflow_outbox (workflow_run_id)
  where workflow_run_id is not null;

create index if not exists v83_workflow_outbox_pending_idx
  on course_ai.v83_workflow_outbox (outbox_state, worker_claim_expires_at, deadline_utc)
  where outbox_state in ('pending_start', 'started');

alter table course_ai.v83_workflow_outbox enable row level security;
alter table course_ai.v83_workflow_outbox force row level security;
revoke all on table course_ai.v83_workflow_outbox from public, anon, authenticated, service_role;

-- 3. Atomic Per-Stage Dispatch Claims + Durable Result Checkpoints (unique per run_id, stage_name, repair_gen).
create table if not exists course_ai.v83_stage_claims (
  claim_id uuid primary key default gen_random_uuid(),
  run_id uuid not null references course_ai.v83_workflow_outbox(run_id) on delete cascade,
  owner_id uuid not null,
  stage_name text not null check (
    stage_name in ('solver', 'critic', 'repair_solver', 'repair_critic', 'qualification_probe')
  ),
  repair_gen integer not null default 0 check (repair_gen between 0 and 1),
  attempt_id uuid not null unique references course_ai.ledger_attempts(attempt_id) on delete restrict,
  endpoint_id text not null check (length(btrim(endpoint_id)) between 1 and 128),
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  claim_state text not null check (
    claim_state in ('reserved', 'claimed', 'settled_checkpointed', 'uncertain_quarantined', 'released', 'cancelled')
  ),
  receipt_id text check (receipt_id is null or length(btrim(receipt_id)) between 1 and 160),
  settled_micro_usd bigint not null default 0 check (settled_micro_usd >= 0),
  served_provider text check (served_provider is null or length(btrim(served_provider)) between 1 and 120),
  provider_drift boolean not null default false,
  checkpoint_json jsonb,
  disclosure_allowed boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  settled_at timestamptz,
  unique (run_id, stage_name, repair_gen)
);

create index if not exists v83_stage_claims_owner_run_idx
  on course_ai.v83_stage_claims (owner_id, run_id, created_at);

alter table course_ai.v83_stage_claims enable row level security;
alter table course_ai.v83_stage_claims force row level security;
revoke all on table course_ai.v83_stage_claims from public, anon, authenticated, service_role;

-- 4. Internal helper evaluating live rollback/kill/posture/deadline gates for a V8.3 run.
create or replace function course_ai.v83_check_live_run_gate(
  p_environment text,
  p_owner_id uuid,
  p_deployment_epoch integer,
  p_deadline_utc timestamptz,
  p_cancel_requested_at timestamptz
) returns text
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_dc course_ai.v83_deployment_controls;
  v_posture text;
  v_canary_ok boolean := false;
begin
  if p_cancel_requested_at is not null then
    return 'run_cancelled';
  end if;

  if p_deadline_utc is null or p_deadline_utc <= clock_timestamp() then
    return 'deadline_exceeded';
  end if;

  select * into v_dc
    from course_ai.v83_deployment_controls
   where environment = p_environment;
  if not found or not v_dc.v83_enabled then
    return 'v83_disabled';
  end if;
  if p_deployment_epoch is null or p_deployment_epoch < v_dc.min_deployment_epoch then
    return 'deployment_rolled_back';
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return 'inference_disabled';
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = p_environment;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return 'release_posture_no_go';
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = p_environment
         and ca.user_id = p_owner_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return 'canary_account_not_eligible';
    end if;
  end if;

  return null;
end $$;

revoke all on function course_ai.v83_check_live_run_gate(text, uuid, integer, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;

-- 5. Enqueue a durable V8.3 workflow outbox record idempotently with absolute persisted UTC deadline.
create or replace function course_ai.v83_enqueue_workflow_outbox(
  p_owner_id uuid,
  p_environment text,
  p_idempotency_key text,
  p_payload_sha256 text,
  p_deployment_epoch integer default 1,
  p_deadline_seconds integer default 180
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_clean_key text := btrim(coalesce(p_idempotency_key, ''));
  v_existing course_ai.v83_workflow_outbox;
  v_active_env text;
  v_gate_err text;
  v_deadline timestamptz;
  v_run_id uuid;
begin
  if p_owner_id is null
     or p_environment is null or p_environment not in ('local', 'staging', 'production')
     or length(v_clean_key) not between 8 and 128 or v_clean_key <> p_idempotency_key
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_deployment_epoch is null or p_deployment_epoch < 1
     or p_deadline_seconds is null or p_deadline_seconds not between 10 and 600 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select bp.runtime_environment into v_active_env
    from course_ai.budget_policies bp
   where bp.active and bp.period_key = to_char(clock_timestamp(), 'YYYY-MM')
   limit 1;
  if found and v_active_env is distinct from p_environment then
    return jsonb_build_object('error', 'environment_mismatch');
  end if;

  perform pg_advisory_xact_lock(7151290, hashtext(p_owner_id::text || ':' || v_clean_key));

  select * into v_existing
    from course_ai.v83_workflow_outbox
   where owner_id = p_owner_id and idempotency_key = v_clean_key
     for update;
  if found then
    if v_existing.payload_sha256 <> p_payload_sha256 or v_existing.environment <> p_environment then
      return jsonb_build_object('error', 'idempotency_conflict');
    end if;
    return jsonb_build_object(
      'runId', v_existing.run_id,
      'outboxState', v_existing.outbox_state,
      'workflowRunId', v_existing.workflow_run_id,
      'deadlineUtc', v_existing.deadline_utc,
      'deploymentEpoch', v_existing.deployment_epoch,
      'idempotent', true
    );
  end if;

  v_deadline := clock_timestamp() + make_interval(secs => p_deadline_seconds);
  v_gate_err := course_ai.v83_check_live_run_gate(
    p_environment, p_owner_id, p_deployment_epoch, v_deadline, null
  );
  if v_gate_err is not null then
    return jsonb_build_object('error', v_gate_err);
  end if;

  insert into course_ai.v83_workflow_outbox (
    owner_id, environment, idempotency_key, payload_sha256,
    deployment_epoch, outbox_state, deadline_utc
  ) values (
    p_owner_id, p_environment, v_clean_key, p_payload_sha256,
    p_deployment_epoch, 'pending_start', v_deadline
  ) returning run_id into v_run_id;

  return jsonb_build_object(
    'runId', v_run_id,
    'outboxState', 'pending_start',
    'workflowRunId', null,
    'deadlineUtc', v_deadline,
    'deploymentEpoch', p_deployment_epoch,
    'idempotent', false
  );
end $$;

revoke all on function course_ai.v83_enqueue_workflow_outbox(uuid, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.v83_enqueue_workflow_outbox(uuid, text, text, text, integer, integer)
  to service_role;

-- 6. Atomic outbox worker claim (Fault #8 & #9: only ONE concurrent worker wins start/resume lease).
create or replace function course_ai.v83_claim_outbox_start(
  p_run_id uuid,
  p_worker_claim_token uuid,
  p_lease_seconds integer default 30,
  p_deployment_epoch integer default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_row course_ai.v83_workflow_outbox;
  v_now timestamptz := clock_timestamp();
  v_gate_err text;
  v_effective_epoch integer;
begin
  if p_run_id is null or p_worker_claim_token is null
     or p_lease_seconds is null or p_lease_seconds not between 5 and 120
     or (p_deployment_epoch is not null and p_deployment_epoch < 1) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_row
    from course_ai.v83_workflow_outbox
   where run_id = p_run_id
     for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  if v_row.outbox_state in ('completed', 'cancelled', 'failed') then
    return jsonb_build_object('claimed', false, 'reason', 'terminal_state', 'outboxState', v_row.outbox_state);
  end if;

  if v_row.outbox_state = 'started' and v_row.workflow_run_id is not null then
    return jsonb_build_object(
      'claimed', false,
      'reason', 'already_started',
      'workflowRunId', v_row.workflow_run_id,
      'outboxState', v_row.outbox_state
    );
  end if;

  v_effective_epoch := least(v_row.deployment_epoch, coalesce(p_deployment_epoch, v_row.deployment_epoch));
  v_gate_err := course_ai.v83_check_live_run_gate(
    v_row.environment, v_row.owner_id, v_effective_epoch, v_row.deadline_utc, v_row.cancel_requested_at
  );
  if v_gate_err is not null then
    if v_gate_err in ('deadline_exceeded', 'run_cancelled') then
      update course_ai.v83_workflow_outbox
         set outbox_state = case when v_gate_err = 'run_cancelled' then 'cancelled' else 'failed' end,
             worker_claim_token = null,
             worker_claim_expires_at = null,
             updated_at = v_now
       where run_id = p_run_id;
    end if;
    return jsonb_build_object('claimed', false, 'reason', v_gate_err);
  end if;

  if v_row.worker_claim_token is not null
     and v_row.worker_claim_token <> p_worker_claim_token
     and v_row.worker_claim_expires_at is not null
     and v_row.worker_claim_expires_at > v_now then
    return jsonb_build_object('claimed', false, 'reason', 'already_claimed');
  end if;

  update course_ai.v83_workflow_outbox
     set worker_claim_token = p_worker_claim_token,
         worker_claim_expires_at = v_now + make_interval(secs => p_lease_seconds),
         updated_at = v_now
   where run_id = p_run_id;

  return jsonb_build_object(
    'claimed', true,
    'runId', v_row.run_id,
    'deadlineUtc', v_row.deadline_utc,
    'deploymentEpoch', v_effective_epoch,
    'leaseExpiresAt', v_now + make_interval(secs => p_lease_seconds)
  );
end $$;

revoke all on function course_ai.v83_claim_outbox_start(uuid, uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.v83_claim_outbox_start(uuid, uuid, integer, integer)
  to service_role;

-- 7. Bind Vercel Workflow SDK `workflow_run_id` idempotently onto the outbox record (Fault #8).
create or replace function course_ai.v83_bind_workflow_run_id(
  p_run_id uuid,
  p_worker_claim_token uuid,
  p_workflow_run_id text
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_clean_wf text := btrim(coalesce(p_workflow_run_id, ''));
  v_row course_ai.v83_workflow_outbox;
begin
  if p_run_id is null or p_worker_claim_token is null
     or length(v_clean_wf) not between 1 and 160 or v_clean_wf <> p_workflow_run_id then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_row
    from course_ai.v83_workflow_outbox
   where run_id = p_run_id
     for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  if v_row.workflow_run_id is not null then
    if v_row.workflow_run_id = v_clean_wf then
      return jsonb_build_object('bound', true, 'idempotent', true, 'workflowRunId', v_row.workflow_run_id);
    end if;
    return jsonb_build_object('error', 'workflow_already_bound', 'workflowRunId', v_row.workflow_run_id);
  end if;

  if v_row.worker_claim_token is distinct from p_worker_claim_token then
    return jsonb_build_object('error', 'claim_token_mismatch');
  end if;

  update course_ai.v83_workflow_outbox
     set workflow_run_id = v_clean_wf,
         outbox_state = case when outbox_state = 'pending_start' then 'started' else outbox_state end,
         updated_at = clock_timestamp()
   where run_id = p_run_id;

  return jsonb_build_object('bound', true, 'idempotent', false, 'workflowRunId', v_clean_wf);
end $$;

revoke all on function course_ai.v83_bind_workflow_run_id(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function course_ai.v83_bind_workflow_run_id(uuid, uuid, text)
  to service_role;

-- 8. Phase 1 Stage Reservation (Fault #1: separates reservation from dispatch claim so crash-after-reserve
--    can either recover the exact attempt_id or cleanly release the unused financial hold).
create or replace function course_ai.v83_reserve_stage_claim(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_endpoint_id text,
  p_capability text,
  p_period_key text,
  p_payload_sha256 text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_deployment_epoch integer default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_outbox course_ai.v83_workflow_outbox;
  v_claim course_ai.v83_stage_claims;
  v_att course_ai.ledger_attempts;
  v_active_env text;
  v_effective_epoch integer;
  v_gate_err text;
  v_can_disclose boolean := false;
  v_idem text;
  v_resv jsonb;
  v_attempt_id uuid;
begin
  if p_run_id is null or p_owner_id is null
     or p_stage_name is null or p_stage_name not in ('solver', 'critic', 'repair_solver', 'repair_critic', 'qualification_probe')
     or p_repair_gen is null or p_repair_gen not between 0 and 1
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128
     or p_capability is null or length(btrim(p_capability)) not between 1 and 64
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0
     or (p_deployment_epoch is not null and p_deployment_epoch < 1) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Canonical lock order matching ledger RPCs before row locks.
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_owner_id::text || ':' || p_period_key));

  select * into v_outbox
    from course_ai.v83_workflow_outbox
   where run_id = p_run_id
     for update;
  if not found or v_outbox.owner_id <> p_owner_id then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  select bp.runtime_environment into v_active_env
    from course_ai.budget_policies bp
   where bp.active and bp.period_key = p_period_key
   limit 1;
  if not found or v_active_env is distinct from v_outbox.environment then
    return jsonb_build_object('error', 'environment_mismatch');
  end if;

  v_effective_epoch := least(v_outbox.deployment_epoch, coalesce(p_deployment_epoch, v_outbox.deployment_epoch));
  v_gate_err := course_ai.v83_check_live_run_gate(
    v_outbox.environment, v_outbox.owner_id, v_effective_epoch, v_outbox.deadline_utc, v_outbox.cancel_requested_at
  );

  select * into v_claim
    from course_ai.v83_stage_claims
   where run_id = p_run_id and stage_name = p_stage_name and repair_gen = p_repair_gen
     for update;
  if found then
    select * into v_att from course_ai.ledger_attempts where attempt_id = v_claim.attempt_id for update;
    if v_claim.claim_state = 'settled_checkpointed' or v_att.dispatch_state = 'settled' then
      v_can_disclose := (v_claim.disclosure_allowed and v_gate_err is null);
      return jsonb_build_object(
        'status', 'replay_checkpoint',
        'attemptId', v_claim.attempt_id,
        'settledMicroUsd', v_claim.settled_micro_usd,
        'disclosureAllowed', v_can_disclose,
        'gateBlockedReason', v_gate_err,
        'checkpoint', case when v_can_disclose then v_claim.checkpoint_json else null end
      );
    end if;
    if v_att.dispatch_state = 'reserved' and v_claim.claim_state = 'reserved' then
      return jsonb_build_object(
        'status', 'reserved',
        'attemptId', v_claim.attempt_id,
        'reservedMicroUsd', v_att.reserved_micro_usd,
        'idempotent', true
      );
    end if;
    return jsonb_build_object(
      'status', 'already_claimed_uncertain',
      'attemptId', v_claim.attempt_id,
      'ledgerState', v_att.dispatch_state,
      'claimState', v_claim.claim_state
    );
  end if;

  if v_gate_err is not null then
    return jsonb_build_object('error', v_gate_err);
  end if;

  v_idem := 'v83:' || p_run_id::text || ':' || p_stage_name || ':g' || p_repair_gen::text;
  v_resv := course_ai.reserve_attempt(
    p_owner_id, p_run_id, null::uuid, p_endpoint_id, p_capability, 'student_pool',
    p_period_key, p_payload_sha256, v_idem, p_est_input_tokens, p_est_output_tokens
  );
  if v_resv ? 'error' then
    return v_resv;
  end if;

  v_attempt_id := (v_resv->>'attemptId')::uuid;

  insert into course_ai.v83_stage_claims (
    run_id, owner_id, stage_name, repair_gen, attempt_id,
    endpoint_id, period_key, claim_state
  ) values (
    p_run_id, p_owner_id, p_stage_name, p_repair_gen, v_attempt_id,
    p_endpoint_id, p_period_key, 'reserved'
  );

  return jsonb_build_object(
    'status', 'reserved',
    'attemptId', v_attempt_id,
    'reservedMicroUsd', coalesce((v_resv->>'reservedMicroUsd')::bigint, 0),
    'idempotent', false
  );
end $$;

revoke all on function course_ai.v83_reserve_stage_claim(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.v83_reserve_stage_claim(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  to service_role;

-- 9. Atomic Per-Stage Dispatch Claim (Faults #1, #2, #5, #6, #8, #9, #10):
--    - Replays persisted checkpoint if already settled (zero double-charge).
--    - Never re-dispatches an unresolved `'claimed'` / `'sending'` / `'uncertain_quarantined'` claim.
--    - Releases any un-dispatched `'reserved'` hold if cancelled, expired, or rolled back.
--    - Atomically reserves (if not already reserved) and claims via `course_ai.claim_dispatch`.
create or replace function course_ai.v83_claim_stage_dispatch(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_endpoint_id text,
  p_capability text,
  p_period_key text,
  p_payload_sha256 text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_deployment_epoch integer default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_outbox course_ai.v83_workflow_outbox;
  v_claim course_ai.v83_stage_claims;
  v_att course_ai.ledger_attempts;
  v_active_env text;
  v_effective_epoch integer;
  v_gate_err text;
  v_can_disclose boolean := false;
  v_idem text;
  v_resv jsonb;
  v_claim_res jsonb;
  v_attempt_id uuid;
  v_has_claim boolean := false;
begin
  if p_run_id is null or p_owner_id is null
     or p_stage_name is null or p_stage_name not in ('solver', 'critic', 'repair_solver', 'repair_critic', 'qualification_probe')
     or p_repair_gen is null or p_repair_gen not between 0 and 1
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128
     or p_capability is null or length(btrim(p_capability)) not between 1 and 64
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0
     or (p_deployment_epoch is not null and p_deployment_epoch < 1) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Canonical lock order matching ledger RPCs before row locks.
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_owner_id::text || ':' || p_period_key));

  select * into v_outbox
    from course_ai.v83_workflow_outbox
   where run_id = p_run_id
     for update;
  if not found or v_outbox.owner_id <> p_owner_id then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  select bp.runtime_environment into v_active_env
    from course_ai.budget_policies bp
   where bp.active and bp.period_key = p_period_key
   limit 1;

  v_effective_epoch := least(v_outbox.deployment_epoch, coalesce(p_deployment_epoch, v_outbox.deployment_epoch));
  if not found or v_active_env is distinct from v_outbox.environment then
    v_gate_err := 'environment_mismatch';
  else
    v_gate_err := course_ai.v83_check_live_run_gate(
      v_outbox.environment, v_outbox.owner_id, v_effective_epoch, v_outbox.deadline_utc, v_outbox.cancel_requested_at
    );
  end if;

  select * into v_claim
    from course_ai.v83_stage_claims
   where run_id = p_run_id and stage_name = p_stage_name and repair_gen = p_repair_gen
     for update;
  v_has_claim := found;

  if v_has_claim then
    select * into v_att from course_ai.ledger_attempts where attempt_id = v_claim.attempt_id for update;

    -- Fault #5: already settled + checkpointed -> replay exact outcome with ZERO second dispatch,
    -- redacting checkpoint_json whenever any live security/rollback/cancel gate is blocked.
    if v_claim.claim_state = 'settled_checkpointed' or v_att.dispatch_state = 'settled' then
      v_can_disclose := (v_claim.disclosure_allowed and v_gate_err is null);
      return jsonb_build_object(
        'status', 'replay_checkpoint',
        'dispatchAllowed', false,
        'attemptId', v_claim.attempt_id,
        'settledMicroUsd', v_claim.settled_micro_usd,
        'disclosureAllowed', v_can_disclose,
        'gateBlockedReason', v_gate_err,
        'checkpoint', case when v_can_disclose then v_claim.checkpoint_json else null end
      );
    end if;

    -- Fault #2 & #3: already dispatched or quarantined -> NEVER blindly re-dispatch!
    if v_att.dispatch_state in ('sending', 'uncertain_quarantined')
       or v_claim.claim_state in ('claimed', 'uncertain_quarantined') then
      if v_att.dispatch_state = 'uncertain_quarantined' and v_claim.claim_state <> 'uncertain_quarantined' then
        update course_ai.v83_stage_claims
           set claim_state = 'uncertain_quarantined', updated_at = clock_timestamp()
         where claim_id = v_claim.claim_id;
      end if;
      return jsonb_build_object(
        'status', 'already_claimed_uncertain',
        'dispatchAllowed', false,
        'attemptId', v_claim.attempt_id,
        'ledgerState', v_att.dispatch_state,
        'quarantineReason', v_att.quarantine_reason
      );
    end if;

    -- Already released or failed_unbilled -> do not blindly replay under the same stage key.
    if v_att.dispatch_state in ('released', 'failed_unbilled')
       or v_claim.claim_state in ('released', 'cancelled') then
      if v_att.dispatch_state = 'released' and v_claim.claim_state <> 'released' then
        update course_ai.v83_stage_claims
           set claim_state = 'released', updated_at = clock_timestamp()
         where claim_id = v_claim.claim_id;
      end if;
      return jsonb_build_object(
        'status', 'stage_closed',
        'dispatchAllowed', false,
        'attemptId', v_claim.attempt_id,
        'ledgerState', v_att.dispatch_state
      );
    end if;

    -- Existing `'reserved'` hold (Fault #1 recovery): if live gate is now blocked, release the unused hold!
    if v_gate_err is not null then
      update course_ai.ledger_attempts
         set dispatch_state = 'released',
             remote_occupied = false,
             released_at = clock_timestamp(),
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = v_claim.attempt_id and dispatch_state = 'reserved';
      update course_ai.v83_stage_claims
         set claim_state = case when v_gate_err = 'run_cancelled' then 'cancelled' else 'released' end,
             updated_at = clock_timestamp()
       where claim_id = v_claim.claim_id;
      return jsonb_build_object(
        'status', 'blocked_released_reserve',
        'dispatchAllowed', false,
        'error', v_gate_err,
        'attemptId', v_claim.attempt_id
      );
    end if;

    v_attempt_id := v_claim.attempt_id;
  else
    -- Fresh stage: enforce live gate BEFORE creating any ledger reservation.
    if v_gate_err is not null then
      return jsonb_build_object(
        'status', 'blocked',
        'dispatchAllowed', false,
        'error', v_gate_err
      );
    end if;

    v_idem := 'v83:' || p_run_id::text || ':' || p_stage_name || ':g' || p_repair_gen::text;
    v_resv := course_ai.reserve_attempt(
      p_owner_id, p_run_id, null::uuid, p_endpoint_id, p_capability, 'student_pool',
      p_period_key, p_payload_sha256, v_idem, p_est_input_tokens, p_est_output_tokens
    );
    if v_resv ? 'error' then
      return jsonb_build_object('status', 'blocked', 'dispatchAllowed', false, 'error', v_resv->>'error');
    end if;
    v_attempt_id := (v_resv->>'attemptId')::uuid;

    insert into course_ai.v83_stage_claims (
      run_id, owner_id, stage_name, repair_gen, attempt_id,
      endpoint_id, period_key, claim_state
    ) values (
      p_run_id, p_owner_id, p_stage_name, p_repair_gen, v_attempt_id,
      p_endpoint_id, p_period_key, 'reserved'
    ) returning * into v_claim;
  end if;

  -- Promote reserved attempt -> sending atomically via course_ai.claim_dispatch.
  v_claim_res := course_ai.claim_dispatch(v_attempt_id, p_owner_id);
  if v_claim_res ? 'error' then
    update course_ai.v83_stage_claims
       set claim_state = 'released', updated_at = clock_timestamp()
     where claim_id = v_claim.claim_id;
    return jsonb_build_object(
      'status', 'blocked',
      'dispatchAllowed', false,
      'error', v_claim_res->>'error',
      'attemptId', v_attempt_id
    );
  end if;

  update course_ai.v83_stage_claims
     set claim_state = 'claimed', updated_at = clock_timestamp()
   where claim_id = v_claim.claim_id;

  return jsonb_build_object(
    'status', 'claimed',
    'dispatchAllowed', true,
    'attemptId', v_attempt_id,
    'claimId', v_claim.claim_id,
    'deadlineUtc', v_outbox.deadline_utc
  );
end $$;

revoke all on function course_ai.v83_claim_stage_dispatch(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.v83_claim_stage_dispatch(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  to service_role;

-- 10. Atomic Settlement + Durable Result Checkpoint (Faults #3, #4, #5, #6, #7, #10):
--     - ALWAYS completes financial settlement via `course_ai.settle_attempt_v2` even if the run was
--       cancelled, rolled back, or shut down mid-flight (accurate billing!).
--     - Atomically persists `checkpoint_json` and computes `disclosure_allowed` in the SAME transaction.
create or replace function course_ai.v83_settle_and_checkpoint_stage(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer,
  p_reported_micro_usd bigint,
  p_served_model_revision text,
  p_cached_input_tokens integer,
  p_reasoning_output_tokens integer,
  p_served_provider text,
  p_checkpoint_json jsonb default null,
  p_deployment_epoch integer default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2500ms'
as $$
declare
  v_lookup_period text;
  v_lookup_endpoint text;
  v_lookup_attempt uuid;
  v_outbox course_ai.v83_workflow_outbox;
  v_claim course_ai.v83_stage_claims;
  v_active_env text;
  v_settle jsonb;
  v_effective_epoch integer;
  v_gate_err text;
  v_can_disclose boolean := false;
  v_disclosure_allowed boolean := false;
  v_next_claim_state text;
  v_provider_drift boolean := false;
  v_settled_micro bigint := 0;
begin
  if p_run_id is null or p_owner_id is null
     or p_stage_name is null or p_stage_name not in ('solver', 'critic', 'repair_solver', 'repair_critic', 'qualification_probe')
     or p_repair_gen is null or p_repair_gen not between 0 and 1
     or p_outcome is null or p_outcome not in ('settled', 'failed_unbilled', 'uncertain')
     or (p_deployment_epoch is not null and p_deployment_epoch < 1) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select c.period_key, c.endpoint_id, c.attempt_id
    into v_lookup_period, v_lookup_endpoint, v_lookup_attempt
    from course_ai.v83_stage_claims c
   where c.run_id = p_run_id
     and c.owner_id = p_owner_id
     and c.stage_name = p_stage_name
     and c.repair_gen = p_repair_gen;
  if not found then
    return jsonb_build_object('error', 'stage_claim_not_found');
  end if;

  -- Canonical lock order matching ledger RPCs & sweep_stale_ledger_attempts.
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_lookup_period));
  perform pg_advisory_xact_lock(2, hashtext(v_lookup_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(p_owner_id::text || ':' || v_lookup_period));

  select * into v_outbox from course_ai.v83_workflow_outbox where run_id = p_run_id for update;
  select * into v_claim
    from course_ai.v83_stage_claims
   where run_id = p_run_id and stage_name = p_stage_name and repair_gen = p_repair_gen
     for update;
  if not found or v_claim.owner_id <> p_owner_id then
    return jsonb_build_object('error', 'stage_claim_not_found');
  end if;

  -- Settle exact billed tokens first via explicitly versioned settle_attempt_v2.
  v_settle := course_ai.settle_attempt_v2(
    v_claim.attempt_id,
    p_receipt_id,
    p_input_tokens,
    p_output_tokens,
    p_outcome,
    p_http_status,
    p_retry_after_sec,
    p_reported_micro_usd,
    p_served_model_revision,
    p_cached_input_tokens,
    p_reasoning_output_tokens,
    p_served_provider
  );
  if v_settle ? 'error' then
    return v_settle;
  end if;

  select bp.runtime_environment into v_active_env
    from course_ai.budget_policies bp
   where bp.active and bp.period_key = v_lookup_period
   limit 1;

  v_effective_epoch := least(v_outbox.deployment_epoch, coalesce(p_deployment_epoch, v_outbox.deployment_epoch));
  if not found or v_active_env is distinct from v_outbox.environment then
    v_gate_err := 'environment_mismatch';
  else
    v_gate_err := course_ai.v83_check_live_run_gate(
      v_outbox.environment, v_outbox.owner_id, v_effective_epoch, v_outbox.deadline_utc, v_outbox.cancel_requested_at
    );
  end if;

  if coalesce((v_settle->>'idempotent')::boolean, false) then
    v_can_disclose := (v_claim.disclosure_allowed and v_gate_err is null);
    return v_settle || jsonb_build_object(
      'claimState', v_claim.claim_state,
      'disclosureAllowed', v_can_disclose,
      'gateBlockedReason', v_gate_err,
      'checkpoint', case when v_can_disclose then v_claim.checkpoint_json else null end
    );
  end if;

  v_provider_drift := coalesce((v_settle->>'providerDrift')::boolean, false);
  v_settled_micro := coalesce((v_settle->>'settledMicroUsd')::bigint, 0);

  if p_outcome = 'settled' then
    v_next_claim_state := 'settled_checkpointed';
    v_disclosure_allowed := (v_gate_err is null and not v_provider_drift);
  elsif p_outcome = 'uncertain' then
    v_next_claim_state := 'uncertain_quarantined';
    v_disclosure_allowed := false;
  else
    v_next_claim_state := 'released';
    v_disclosure_allowed := false;
  end if;

  update course_ai.v83_stage_claims
     set claim_state = v_next_claim_state,
         receipt_id = nullif(btrim(coalesce(p_receipt_id, '')), ''),
         settled_micro_usd = v_settled_micro,
         served_provider = coalesce(v_settle->>'servedProvider', served_provider),
         provider_drift = v_provider_drift,
         checkpoint_json = case
           when v_disclosure_allowed then p_checkpoint_json
           else null
         end,
         disclosure_allowed = v_disclosure_allowed,
         settled_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where claim_id = v_claim.claim_id;

  return v_settle || jsonb_build_object(
    'claimState', v_next_claim_state,
    'disclosureAllowed', v_disclosure_allowed,
    'gateBlockedReason', case when v_provider_drift then 'provider_drift_blocked' else v_gate_err end,
    'checkpointPersisted', (v_disclosure_allowed and p_checkpoint_json is not null)
  );
end $$;

revoke all on function course_ai.v83_settle_and_checkpoint_stage(
  uuid, uuid, text, integer, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text, jsonb, integer
) from public, anon, authenticated;
grant execute on function course_ai.v83_settle_and_checkpoint_stage(
  uuid, uuid, text, integer, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text, jsonb, integer
) to service_role;

-- 11. Cancel a V8.3 run mid-flight (Fault #6):
--     Marks outbox cancelled, immediately releases any un-dispatched `'reserved'` stage holds,
--     and leaves any already-dispatched `'claimed'` (`sending`) attempt settleable without disclosure.
create or replace function course_ai.v83_cancel_workflow_run(
  p_run_id uuid,
  p_owner_id uuid,
  p_reason text default 'user_cancelled'
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  v_clean_reason text := left(btrim(coalesce(nullif(p_reason, ''), 'user_cancelled')), 200);
  v_outbox course_ai.v83_workflow_outbox;
  v_rec record;
  v_released_count integer := 0;
  v_in_flight_count integer := 0;
begin
  if p_run_id is null or p_owner_id is null or v_clean_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Acquire global writer lock first so releasing any reserved ledger_attempts honors canonical order.
  perform pg_advisory_xact_lock(7151221, 1);

  select * into v_outbox
    from course_ai.v83_workflow_outbox
   where run_id = p_run_id
     for update;
  if not found or v_outbox.owner_id <> p_owner_id then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  update course_ai.v83_workflow_outbox
     set cancel_requested_at = coalesce(cancel_requested_at, clock_timestamp()),
         cancel_reason = coalesce(cancel_reason, v_clean_reason),
         outbox_state = case when outbox_state in ('completed', 'failed') then outbox_state else 'cancelled' end,
         worker_claim_token = null,
         worker_claim_expires_at = null,
         updated_at = clock_timestamp()
   where run_id = p_run_id;

  for v_rec in
    select c.claim_id, c.attempt_id, c.period_key, c.endpoint_id, a.dispatch_state
      from course_ai.v83_stage_claims c
      join course_ai.ledger_attempts a on a.attempt_id = c.attempt_id
     where c.run_id = p_run_id
     order by c.period_key, c.endpoint_id, c.claim_id
  loop
    perform pg_advisory_xact_lock(1, hashtext(v_rec.period_key));
    perform pg_advisory_xact_lock(2, hashtext(v_rec.endpoint_id));
    perform pg_advisory_xact_lock(3, hashtext(p_owner_id::text || ':' || v_rec.period_key));

    if v_rec.dispatch_state = 'reserved' then
      update course_ai.ledger_attempts
         set dispatch_state = 'released',
             remote_occupied = false,
             released_at = clock_timestamp(),
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = v_rec.attempt_id and dispatch_state = 'reserved';
      update course_ai.v83_stage_claims
         set claim_state = 'cancelled',
             disclosure_allowed = false,
             checkpoint_json = null,
             updated_at = clock_timestamp()
       where claim_id = v_rec.claim_id;
      v_released_count := v_released_count + 1;
    elsif v_rec.dispatch_state = 'sending' then
      update course_ai.v83_stage_claims
         set disclosure_allowed = false,
             checkpoint_json = null,
             updated_at = clock_timestamp()
       where claim_id = v_rec.claim_id;
      v_in_flight_count := v_in_flight_count + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'runId', p_run_id,
    'cancelled', true,
    'releasedReservedStages', v_released_count,
    'inFlightAwaitingSettlement', v_in_flight_count
  );
end $$;

revoke all on function course_ai.v83_cancel_workflow_run(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function course_ai.v83_cancel_workflow_run(uuid, uuid, text)
  to service_role;

-- 12. Admin MFA-gated rollback control (increments min_deployment_epoch or disables V8.3 across all pinned runs).
create or replace function course_ai.admin_set_v83_deployment_control(
  p_environment text,
  p_v83_enabled boolean,
  p_min_deployment_epoch integer,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2000ms'
as $$
declare
  v_perm text;
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_prev course_ai.v83_deployment_controls;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if course_ai.admin_actor_role('ai.config.read') is null then
    return null;
  end if;
  if course_ai.admin_actor_role('ai.emergency.disable') is null
     and course_ai.admin_actor_role('ai.config.publish') is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_v83_enabled is null
     or p_min_deployment_epoch is null or p_min_deployment_epoch < 1
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Disabling V8.3 or bumping epoch upwards is an emergency stop; enabling requires publish + aal2 step-up.
  v_perm := case when not p_v83_enabled then 'ai.emergency.disable' else 'ai.config.publish' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_v83_enabled and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  select * into v_prev
    from course_ai.v83_deployment_controls
   where environment = p_environment
     for update;

  if found and p_min_deployment_epoch < v_prev.min_deployment_epoch then
    return jsonb_build_object('error', 'min_epoch_cannot_decrease');
  end if;

  insert into course_ai.v83_deployment_controls (
    environment, min_deployment_epoch, v83_enabled, reason, updated_by, updated_at
  ) values (
    p_environment, p_min_deployment_epoch, p_v83_enabled, v_reason, v_uid::text, clock_timestamp()
  )
  on conflict (environment) do update set
    min_deployment_epoch = excluded.min_deployment_epoch,
    v83_enabled = excluded.v83_enabled,
    reason = excluded.reason,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'v83_deployment_control.update', 'v83_deployment_control', p_environment,
    p_environment, v_reason,
    jsonb_build_object(
      'previousEnabled', coalesce(v_prev.v83_enabled, false),
      'v83Enabled', p_v83_enabled,
      'previousMinEpoch', coalesce(v_prev.min_deployment_epoch, 1),
      'minDeploymentEpoch', p_min_deployment_epoch
    )
  );

  return jsonb_build_object(
    'environment', p_environment,
    'v83Enabled', p_v83_enabled,
    'minDeploymentEpoch', p_min_deployment_epoch
  );
end $$;

revoke all on function course_ai.admin_set_v83_deployment_control(text, boolean, integer, boolean, text)
  from public, anon, service_role;
grant execute on function course_ai.admin_set_v83_deployment_control(text, boolean, integer, boolean, text)
  to authenticated;

-- 13. Public PostgREST wrappers (strictly SECURITY INVOKER + hoisted timeouts + least-privilege grants).
create or replace function public.course_ai_admin_set_v83_deployment_control(
  p_environment text,
  p_v83_enabled boolean,
  p_min_deployment_epoch integer,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_set_v83_deployment_control(
    p_environment, p_v83_enabled, p_min_deployment_epoch, p_step_up_confirmed, p_reason
  );
$$;
revoke all on function public.course_ai_admin_set_v83_deployment_control(text, boolean, integer, boolean, text)
  from public, anon, service_role;
grant execute on function public.course_ai_admin_set_v83_deployment_control(text, boolean, integer, boolean, text)
  to authenticated;

create or replace function public.course_ai_v83_enqueue_workflow_outbox(
  p_owner_id uuid,
  p_environment text,
  p_idempotency_key text,
  p_payload_sha256 text,
  p_deployment_epoch integer default 1,
  p_deadline_seconds integer default 180
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_enqueue_workflow_outbox(
    p_owner_id, p_environment, p_idempotency_key, p_payload_sha256, p_deployment_epoch, p_deadline_seconds
  );
$$;
revoke all on function public.course_ai_v83_enqueue_workflow_outbox(uuid, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_enqueue_workflow_outbox(uuid, text, text, text, integer, integer)
  to service_role;

create or replace function public.course_ai_v83_claim_outbox_start(
  p_run_id uuid,
  p_worker_claim_token uuid,
  p_lease_seconds integer default 30,
  p_deployment_epoch integer default null
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_claim_outbox_start(
    p_run_id, p_worker_claim_token, p_lease_seconds, p_deployment_epoch
  );
$$;
revoke all on function public.course_ai_v83_claim_outbox_start(uuid, uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_claim_outbox_start(uuid, uuid, integer, integer)
  to service_role;

create or replace function public.course_ai_v83_bind_workflow_run_id(
  p_run_id uuid,
  p_worker_claim_token uuid,
  p_workflow_run_id text
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_bind_workflow_run_id(
    p_run_id, p_worker_claim_token, p_workflow_run_id
  );
$$;
revoke all on function public.course_ai_v83_bind_workflow_run_id(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_bind_workflow_run_id(uuid, uuid, text)
  to service_role;

create or replace function public.course_ai_v83_reserve_stage_claim(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_endpoint_id text,
  p_capability text,
  p_period_key text,
  p_payload_sha256 text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_deployment_epoch integer default null
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3500ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_reserve_stage_claim(
    p_run_id, p_owner_id, p_stage_name, p_repair_gen, p_endpoint_id, p_capability,
    p_period_key, p_payload_sha256, p_est_input_tokens, p_est_output_tokens, p_deployment_epoch
  );
$$;
revoke all on function public.course_ai_v83_reserve_stage_claim(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_reserve_stage_claim(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  to service_role;

create or replace function public.course_ai_v83_claim_stage_dispatch(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_endpoint_id text,
  p_capability text,
  p_period_key text,
  p_payload_sha256 text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_deployment_epoch integer default null
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3500ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_claim_stage_dispatch(
    p_run_id, p_owner_id, p_stage_name, p_repair_gen, p_endpoint_id, p_capability,
    p_period_key, p_payload_sha256, p_est_input_tokens, p_est_output_tokens, p_deployment_epoch
  );
$$;
revoke all on function public.course_ai_v83_claim_stage_dispatch(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_claim_stage_dispatch(uuid, uuid, text, integer, text, text, text, text, integer, integer, integer)
  to service_role;

create or replace function public.course_ai_v83_settle_and_checkpoint_stage(
  p_run_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_repair_gen integer,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer,
  p_reported_micro_usd bigint,
  p_served_model_revision text,
  p_cached_input_tokens integer,
  p_reasoning_output_tokens integer,
  p_served_provider text,
  p_checkpoint_json jsonb default null,
  p_deployment_epoch integer default null
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2500ms'
as $$
  select course_ai.v83_settle_and_checkpoint_stage(
    p_run_id, p_owner_id, p_stage_name, p_repair_gen, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec, p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens, p_served_provider, p_checkpoint_json, p_deployment_epoch
  );
$$;
revoke all on function public.course_ai_v83_settle_and_checkpoint_stage(
  uuid, uuid, text, integer, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text, jsonb, integer
) from public, anon, authenticated;
grant execute on function public.course_ai_v83_settle_and_checkpoint_stage(
  uuid, uuid, text, integer, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text, jsonb, integer
) to service_role;

create or replace function public.course_ai_v83_cancel_workflow_run(
  p_run_id uuid,
  p_owner_id uuid,
  p_reason text default 'user_cancelled'
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.v83_cancel_workflow_run(p_run_id, p_owner_id, p_reason);
$$;
revoke all on function public.course_ai_v83_cancel_workflow_run(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.course_ai_v83_cancel_workflow_run(uuid, uuid, text)
  to service_role;
