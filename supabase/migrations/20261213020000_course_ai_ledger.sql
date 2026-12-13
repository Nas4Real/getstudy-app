-- Phase L3 Slice 1: Atomic cost & quota ledger + fail-closed endpoint approvals.
-- Deployable registry starts with zero approved endpoints and zero active spend cap ($0).
-- All tables enforce RLS and deny anon/authenticated; service_role uses atomic RPCs only.

create table course_ai.endpoint_approvals (
  endpoint_id text primary key check (length(btrim(endpoint_id)) between 1 and 128 and endpoint_id = btrim(endpoint_id)),
  provider text not null check (length(btrim(provider)) between 1 and 128 and provider = btrim(provider)),
  model_revision text not null check (length(btrim(model_revision)) between 1 and 160 and model_revision = btrim(model_revision)),
  modality text not null check (modality in ('text', 'vision', 'embedding', 'rerank', 'stt')),
  capability_class text not null check (capability_class in ('routine_tutor', 'deep_tutor', 'vision_tutor', 'embedding', 'rerank', 'decision')),
  region text not null check (length(btrim(region)) between 1 and 64 and region = btrim(region)),
  retention_policy text not null check (length(btrim(retention_policy)) between 1 and 64 and retention_policy = btrim(retention_policy)),
  zdr_enforced boolean not null default true check (zdr_enforced = true),
  allow_data_collection boolean not null default false check (allow_data_collection = false),
  input_nano_usd_per_token bigint not null check (input_nano_usd_per_token >= 0),
  output_nano_usd_per_token bigint not null check (output_nano_usd_per_token >= 0),
  max_rpm integer not null check (max_rpm >= 1),
  max_tpm integer not null check (max_tpm >= 1),
  max_concurrency integer not null check (max_concurrency >= 1),
  approval_status text not null default 'draft' check (approval_status in ('draft', 'approved', 'revoked', 'quarantined')),
  approved_by text check (approved_by is null or (length(btrim(approved_by)) between 1 and 128 and approved_by = btrim(approved_by))),
  approved_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check (approval_status <> 'approved' or (approved_by is not null and approved_at is not null))
);
alter table course_ai.endpoint_approvals enable row level security;
revoke all on course_ai.endpoint_approvals from public, anon, authenticated, service_role;

create table course_ai.budget_policies (
  policy_id uuid primary key default gen_random_uuid(),
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  global_cap_micro_usd bigint not null default 0 check (global_cap_micro_usd >= 0),
  student_pool_micro_usd bigint not null default 0 check (student_pool_micro_usd >= 0),
  shared_pool_micro_usd bigint not null default 0 check (shared_pool_micro_usd >= 0),
  default_account_cap_micro_usd bigint not null default 0 check (default_account_cap_micro_usd >= 0),
  active boolean not null default false,
  approved_by text not null check (length(btrim(approved_by)) between 1 and 128 and approved_by = btrim(approved_by)),
  approved_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  check (student_pool_micro_usd + shared_pool_micro_usd <= global_cap_micro_usd),
  check (default_account_cap_micro_usd <= student_pool_micro_usd)
);
alter table course_ai.budget_policies enable row level security;
revoke all on course_ai.budget_policies from public, anon, authenticated, service_role;
create unique index course_ai_budget_policies_active_period
  on course_ai.budget_policies (period_key)
  where active;

create table course_ai.account_quotas (
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  user_id uuid not null,
  cap_micro_usd bigint not null check (cap_micro_usd >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (period_key, user_id)
);
alter table course_ai.account_quotas enable row level security;
revoke all on course_ai.account_quotas from public, anon, authenticated, service_role;

create table course_ai.ledger_attempts (
  attempt_id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  run_id uuid,
  job_id uuid,
  endpoint_id text not null references course_ai.endpoint_approvals (endpoint_id) on delete restrict,
  capability text not null check (length(btrim(capability)) between 1 and 64 and capability = btrim(capability)),
  quota_group text not null check (quota_group in ('student_pool', 'shared_pool')),
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key text not null check (length(btrim(idempotency_key)) between 1 and 128 and idempotency_key = btrim(idempotency_key)),
  est_input_tokens integer not null check (est_input_tokens >= 0),
  est_output_tokens integer not null check (est_output_tokens >= 0),
  input_nano_usd_per_token bigint not null check (input_nano_usd_per_token >= 0),
  output_nano_usd_per_token bigint not null check (output_nano_usd_per_token >= 0),
  reserved_micro_usd bigint not null check (reserved_micro_usd >= 0),
  settled_micro_usd bigint not null default 0 check (settled_micro_usd >= 0),
  actual_over_reserve_micro_usd bigint not null default 0 check (actual_over_reserve_micro_usd >= 0),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  dispatch_state text not null default 'reserved'
    check (dispatch_state in ('reserved', 'sending', 'settled', 'failed_unbilled', 'uncertain_quarantined', 'released')),
  remote_occupied boolean not null default false,
  receipt_id text check (receipt_id is null or (length(btrim(receipt_id)) between 1 and 160 and receipt_id = btrim(receipt_id))),
  http_status integer check (http_status is null or http_status between 100 and 599),
  retry_after_sec integer check (retry_after_sec is null or retry_after_sec >= 0),
  reconciled_by text check (reconciled_by is null or (length(btrim(reconciled_by)) between 1 and 128 and reconciled_by = btrim(reconciled_by))),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  settled_at timestamptz,
  unique (user_id, idempotency_key),
  check ((dispatch_state in ('sending', 'uncertain_quarantined')) = remote_occupied),
  check (dispatch_state <> 'settled' or receipt_id is not null)
);
alter table course_ai.ledger_attempts enable row level security;
revoke all on course_ai.ledger_attempts from public, anon, authenticated, service_role;
create unique index course_ai_ledger_attempts_receipt_uidx
  on course_ai.ledger_attempts (receipt_id)
  where receipt_id is not null;
create index course_ai_ledger_period_user_idx
  on course_ai.ledger_attempts (period_key, user_id, dispatch_state);
create index course_ai_ledger_endpoint_active_idx
  on course_ai.ledger_attempts (endpoint_id)
  where dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');
create index course_ai_ledger_endpoint_created_idx
  on course_ai.ledger_attempts (endpoint_id, created_at desc);

-- Exact integer micro-USD ceiling arithmetic (rounds UP to protect budget bounds).
create function course_ai.compute_reserve_micro_usd(
  p_input_tokens integer,
  p_output_tokens integer,
  p_in_nano bigint,
  p_out_nano bigint
) returns bigint
language plpgsql immutable set search_path = '' as $$
declare
  total_nano numeric;
begin
  if p_input_tokens is null or p_output_tokens is null or p_in_nano is null or p_out_nano is null
     or p_input_tokens < 0 or p_output_tokens < 0 or p_in_nano < 0 or p_out_nano < 0 then
    raise exception 'tokens and nano-USD rates must be non-negative';
  end if;
  total_nano := (p_input_tokens::numeric * p_in_nano::numeric) + (p_output_tokens::numeric * p_out_nano::numeric);
  if total_nano = 0 then
    return 0;
  end if;
  return ceil(total_nano / 1000.0)::bigint;
end $$;
revoke all on function course_ai.compute_reserve_micro_usd(integer, integer, bigint, bigint) from public, anon, authenticated;
grant execute on function course_ai.compute_reserve_micro_usd(integer, integer, bigint, bigint) to service_role;

-- Non-overlapping exposure: settled charges + active/uncertain reservations, zero double counting.
create function course_ai.current_exposure_micro_usd(
  p_period_key text,
  p_user_id uuid default null,
  p_quota_group text default null
) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(
    case
      when dispatch_state = 'settled' then settled_micro_usd
      when dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then reserved_micro_usd
      else 0::bigint
    end
  ), 0::bigint)::bigint
  from course_ai.ledger_attempts
  where period_key = p_period_key
    and (p_user_id is null or user_id = p_user_id)
    and (p_quota_group is null or quota_group = p_quota_group)
$$;
revoke all on function course_ai.current_exposure_micro_usd(text, uuid, text) from public, anon, authenticated;
grant execute on function course_ai.current_exposure_micro_usd(text, uuid, text) to service_role;

-- Atomic multi-dimensional reservation against endpoint approval, RPM/TPM/concurrency, account, pool and global caps.
create function course_ai.reserve_attempt(
  p_user_id uuid,
  p_run_id uuid,
  p_job_id uuid,
  p_endpoint_id text,
  p_capability text,
  p_quota_group text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  ep course_ai.endpoint_approvals;
  pol course_ai.budget_policies;
  existing course_ai.ledger_attempts;
  v_reserve bigint;
  v_account_cap bigint;
  v_pool_cap bigint;
  v_account_exp bigint;
  v_pool_exp bigint;
  v_global_exp bigint;
  v_active_slots integer;
  v_recent_rpm integer;
  v_recent_tpm bigint;
  v_attempt_id uuid;
begin
  if p_user_id is null
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128 or p_endpoint_id <> btrim(p_endpoint_id)
     or p_capability is null or length(btrim(p_capability)) not between 1 and 64 or p_capability <> btrim(p_capability)
     or p_quota_group is null or p_quota_group not in ('student_pool', 'shared_pool')
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Canonical lock order across ALL ledger RPCs: (1, period) -> (2, endpoint) -> (3, user:period).
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.ledger_attempts
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.payload_sha256 = p_payload_sha256
       and existing.endpoint_id = p_endpoint_id
       and existing.period_key = p_period_key
       and existing.quota_group = p_quota_group
       and existing.capability = p_capability
       and existing.run_id is not distinct from p_run_id
       and existing.job_id is not distinct from p_job_id
       and existing.est_input_tokens = p_est_input_tokens
       and existing.est_output_tokens = p_est_output_tokens then
      return jsonb_build_object(
        'attemptId', existing.attempt_id,
        'state', existing.dispatch_state,
        'reservedMicroUsd', existing.reserved_micro_usd,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id;
  if not found then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if ep.approval_status = 'quarantined' then
    return jsonb_build_object('error', 'endpoint_quarantined');
  end if;
  if ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if ep.expires_at <= clock_timestamp() then
    return jsonb_build_object('error', 'endpoint_expired');
  end if;

  select * into pol from course_ai.budget_policies where period_key = p_period_key and active;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;

  v_reserve := course_ai.compute_reserve_micro_usd(
    p_est_input_tokens, p_est_output_tokens, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
  );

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

  select coalesce(q.cap_micro_usd, pol.default_account_cap_micro_usd) into v_account_cap
    from (select 1) as _one
    left join course_ai.account_quotas q on q.period_key = p_period_key and q.user_id = p_user_id;

  v_account_exp := course_ai.current_exposure_micro_usd(p_period_key, p_user_id, null);
  if v_account_exp + v_reserve > v_account_cap then
    return jsonb_build_object('error', 'account_budget_exhausted');
  end if;

  v_pool_cap := case when p_quota_group = 'student_pool' then pol.student_pool_micro_usd else pol.shared_pool_micro_usd end;
  v_pool_exp := course_ai.current_exposure_micro_usd(p_period_key, null, p_quota_group);
  if v_pool_exp + v_reserve > v_pool_cap then
    return jsonb_build_object('error', 'pool_budget_exhausted');
  end if;

  v_global_exp := course_ai.current_exposure_micro_usd(p_period_key, null, null);
  if v_global_exp + v_reserve > pol.global_cap_micro_usd then
    return jsonb_build_object('error', 'global_budget_exhausted');
  end if;

  begin
    insert into course_ai.ledger_attempts (
      user_id, run_id, job_id, endpoint_id, capability, quota_group, period_key,
      payload_sha256, idempotency_key,
      est_input_tokens, est_output_tokens,
      input_nano_usd_per_token, output_nano_usd_per_token,
      reserved_micro_usd, dispatch_state, remote_occupied
    ) values (
      p_user_id, p_run_id, p_job_id, p_endpoint_id, p_capability, p_quota_group, p_period_key,
      p_payload_sha256, p_idempotency_key,
      p_est_input_tokens, p_est_output_tokens,
      ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
      v_reserve, 'reserved', false
    ) returning attempt_id into v_attempt_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'idempotency_conflict');
  end;

  return jsonb_build_object(
    'attemptId', v_attempt_id,
    'state', 'reserved',
    'reservedMicroUsd', v_reserve,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer) from public, anon, authenticated;
grant execute on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer) to service_role;

-- Claim remote send once, separately from reservation, holding no lock during network I/O.
create function course_ai.claim_dispatch(
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  att course_ai.ledger_attempts;
  ep course_ai.endpoint_approvals;
begin
  if p_attempt_id is null or p_user_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, endpoint_id, user_id into v_period, v_endpoint, v_owner
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  -- Canonical lock order before FOR UPDATE to serialize with quarantine and admission.
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found or att.user_id <> p_user_id then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;
  if att.dispatch_state <> 'reserved' then
    return jsonb_build_object('error', 'already_dispatched', 'state', att.dispatch_state);
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = att.endpoint_id;
  if not found or ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection or ep.expires_at <= clock_timestamp() then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;

  update course_ai.ledger_attempts
     set dispatch_state = 'sending',
         remote_occupied = true,
         updated_at = clock_timestamp()
   where attempt_id = att.attempt_id;

  return jsonb_build_object(
    'attemptId', att.attempt_id,
    'state', 'sending',
    'remoteOccupied', true
  );
end $$;
revoke all on function course_ai.claim_dispatch(uuid, uuid) from public, anon, authenticated;
grant execute on function course_ai.claim_dispatch(uuid, uuid) to service_role;

-- Idempotent settlement preserving over-reserve charges and quarantining uncertain remote executions.
create function course_ai.settle_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  att course_ai.ledger_attempts;
  v_clean_receipt text;
  v_actual bigint;
  v_over bigint;
  v_backup boolean;
begin
  if p_attempt_id is null
     or p_outcome is null or p_outcome not in ('settled', 'failed_unbilled', 'uncertain')
     or p_input_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_output_tokens < 0
     or (p_retry_after_sec is not null and p_retry_after_sec < 0)
     or (p_http_status is not null and (p_http_status < 100 or p_http_status > 599)) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_clean_receipt := nullif(btrim(coalesce(p_receipt_id, '')), '');
  if v_clean_receipt is not null and length(v_clean_receipt) > 160 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, endpoint_id, user_id into v_period, v_endpoint, v_owner
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  -- Canonical lock order before FOR UPDATE to serialize over-reserve exposure and quarantine.
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  if att.dispatch_state in ('settled', 'failed_unbilled') then
    if v_clean_receipt is not null and att.receipt_id = v_clean_receipt then
      if att.dispatch_state = p_outcome
         and (p_outcome <> 'settled' or (att.input_tokens = p_input_tokens and att.output_tokens = p_output_tokens)) then
        return jsonb_build_object(
          'attemptId', att.attempt_id,
          'state', att.dispatch_state,
          'settledMicroUsd', att.settled_micro_usd,
          'overReserveMicroUsd', att.actual_over_reserve_micro_usd,
          'idempotent', true
        );
      end if;
      return jsonb_build_object('error', 'settlement_conflict', 'state', att.dispatch_state);
    end if;
    return jsonb_build_object('error', 'already_settled', 'state', att.dispatch_state);
  end if;

  if att.dispatch_state = 'uncertain_quarantined' then
    return jsonb_build_object('error', 'requires_reconciliation');
  end if;

  if v_clean_receipt is not null and exists (
    select 1 from course_ai.ledger_attempts where receipt_id = v_clean_receipt and attempt_id <> att.attempt_id
  ) then
    return jsonb_build_object('error', 'receipt_conflict');
  end if;

  if p_outcome = 'settled' then
    if att.dispatch_state <> 'sending' or v_clean_receipt is null then
      return jsonb_build_object('error', 'invalid_settlement_state');
    end if;
    -- Use pricing snapshotted at reservation time so in-place rate edits never reprice in-flight attempts.
    v_actual := course_ai.compute_reserve_micro_usd(
      p_input_tokens, p_output_tokens, att.input_nano_usd_per_token, att.output_nano_usd_per_token
    );
    v_over := greatest(0::bigint, v_actual - att.reserved_micro_usd);
    begin
      update course_ai.ledger_attempts
         set dispatch_state = 'settled',
             remote_occupied = false,
             receipt_id = v_clean_receipt,
             input_tokens = p_input_tokens,
             output_tokens = p_output_tokens,
             settled_micro_usd = v_actual,
             actual_over_reserve_micro_usd = v_over,
             http_status = p_http_status,
             retry_after_sec = p_retry_after_sec,
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = att.attempt_id;
    exception when unique_violation then
      return jsonb_build_object('error', 'receipt_conflict');
    end;
    return jsonb_build_object(
      'attemptId', att.attempt_id,
      'state', 'settled',
      'settledMicroUsd', v_actual,
      'overReserveMicroUsd', v_over,
      'idempotent', false
    );
  end if;

  if p_outcome = 'failed_unbilled' then
    if att.dispatch_state not in ('reserved', 'sending') then
      return jsonb_build_object('error', 'invalid_settlement_state');
    end if;
    -- Only a dispatched ('sending') attempt with a designated 404/502/503 and no Retry-After can qualify for backup.
    v_backup := (att.dispatch_state = 'sending')
      and coalesce(p_http_status in (404, 502, 503), false)
      and coalesce(p_retry_after_sec, 0) = 0;
    begin
      update course_ai.ledger_attempts
         set dispatch_state = 'failed_unbilled',
             remote_occupied = false,
             receipt_id = v_clean_receipt,
             settled_micro_usd = 0,
             actual_over_reserve_micro_usd = 0,
             http_status = p_http_status,
             retry_after_sec = p_retry_after_sec,
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = att.attempt_id;
    exception when unique_violation then
      return jsonb_build_object('error', 'receipt_conflict');
    end;
    return jsonb_build_object(
      'attemptId', att.attempt_id,
      'state', 'failed_unbilled',
      'settledMicroUsd', 0,
      'backupAuthorized', v_backup,
      'idempotent', false
    );
  end if;

  -- p_outcome = 'uncertain': keep reservation in exposure, keep slot occupied, quarantine endpoint.
  if p_outcome <> 'uncertain' then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if att.dispatch_state <> 'sending' then
    return jsonb_build_object('error', 'invalid_settlement_state');
  end if;
  update course_ai.ledger_attempts
     set dispatch_state = 'uncertain_quarantined',
         remote_occupied = true,
         http_status = p_http_status,
         retry_after_sec = p_retry_after_sec,
         updated_at = clock_timestamp()
   where attempt_id = att.attempt_id;
  update course_ai.endpoint_approvals
     set approval_status = 'quarantined',
         updated_at = clock_timestamp()
   where endpoint_id = att.endpoint_id;
  return jsonb_build_object(
    'attemptId', att.attempt_id,
    'state', 'uncertain_quarantined',
    'reservedMicroUsd', att.reserved_micro_usd,
    'remoteOccupied', true,
    'backupAuthorized', false
  );
end $$;
revoke all on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer) from public, anon, authenticated;
grant execute on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer) to service_role;

-- Explicit operator reconciliation for uncertain quarantined attempts with trusted proof.
create function course_ai.reconcile_uncertain_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_final_state text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_reconciled_by text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  att course_ai.ledger_attempts;
  v_clean_receipt text := nullif(btrim(coalesce(p_receipt_id, '')), '');
  v_clean_actor text := nullif(btrim(coalesce(p_reconciled_by, '')), '');
  v_actual bigint := 0;
  v_over bigint := 0;
begin
  if p_attempt_id is null
     or v_clean_receipt is null or length(v_clean_receipt) > 160
     or v_clean_actor is null or length(v_clean_actor) > 128
     or p_final_state is null or p_final_state not in ('settled', 'failed_unbilled')
     or p_input_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_output_tokens < 0 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, endpoint_id, user_id into v_period, v_endpoint, v_owner
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  -- Canonical lock order before FOR UPDATE.
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  if att.dispatch_state in ('settled', 'failed_unbilled') and att.receipt_id = v_clean_receipt then
    if att.dispatch_state = p_final_state
       and (p_final_state <> 'settled' or (att.input_tokens = p_input_tokens and att.output_tokens = p_output_tokens)) then
      return jsonb_build_object(
        'attemptId', att.attempt_id,
        'state', att.dispatch_state,
        'settledMicroUsd', att.settled_micro_usd,
        'overReserveMicroUsd', att.actual_over_reserve_micro_usd,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'reconciliation_conflict', 'state', att.dispatch_state);
  end if;

  if att.dispatch_state <> 'uncertain_quarantined' then
    return jsonb_build_object('error', 'attempt_not_uncertain', 'state', att.dispatch_state);
  end if;

  if exists (
    select 1 from course_ai.ledger_attempts where receipt_id = v_clean_receipt and attempt_id <> att.attempt_id
  ) then
    return jsonb_build_object('error', 'receipt_conflict');
  end if;

  if p_final_state = 'settled' then
    v_actual := course_ai.compute_reserve_micro_usd(
      p_input_tokens, p_output_tokens, att.input_nano_usd_per_token, att.output_nano_usd_per_token
    );
    v_over := greatest(0::bigint, v_actual - att.reserved_micro_usd);
  end if;

  begin
    update course_ai.ledger_attempts
       set dispatch_state = p_final_state,
           remote_occupied = false,
           receipt_id = v_clean_receipt,
           input_tokens = case when p_final_state = 'settled' then p_input_tokens else 0 end,
           output_tokens = case when p_final_state = 'settled' then p_output_tokens else 0 end,
           settled_micro_usd = v_actual,
           actual_over_reserve_micro_usd = v_over,
           reconciled_by = v_clean_actor,
           settled_at = clock_timestamp(),
           updated_at = clock_timestamp()
     where attempt_id = att.attempt_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'receipt_conflict');
  end;

  return jsonb_build_object(
    'attemptId', att.attempt_id,
    'state', p_final_state,
    'settledMicroUsd', v_actual,
    'overReserveMicroUsd', v_over,
    'remoteOccupied', false,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.reconcile_uncertain_attempt(uuid, text, text, integer, integer, text) from public, anon, authenticated;
grant execute on function course_ai.reconcile_uncertain_attempt(uuid, text, text, integer, integer, text) to service_role;
