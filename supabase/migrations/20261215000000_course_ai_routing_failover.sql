-- Phase 5 Slice 5: Model routing runtime snapshot & database-enforced single-backup failover.
-- Default zero-spend posture remains unchanged (external_inference_disabled=true, 0 approved endpoints, $0 cap).

-- Index for fast run-scoped failover proof under the global ledger write lock.
create index if not exists course_ai_ledger_user_run_idx
  on course_ai.ledger_attempts (user_id, run_id)
  where run_id is not null;

-- Internal admission evaluator with run-scoped single-backup authorization.
-- Keeps 8-arg course_ai.admit(...) intact for backward compatibility with existing tests/callers.
create or replace function course_ai.admit_for_run(
  who uuid,
  endpoint text,
  period text,
  pool text,
  capability_name text,
  n_in integer,
  n_out integer,
  claiming uuid default null,
  run_scope uuid default null
) returns jsonb
language plpgsql
set search_path = ''
set timezone = 'UTC'
as $$
declare
  ep course_ai.endpoint_approvals;
  pol course_ai.budget_policies;
  aq course_ai.account_quotas;
  has_aq boolean := false;
  cfg course_ai.active_configs;
  rev course_ai.config_revisions;
  v_primary_id text;
  v_backup_id text;
  v_has_eligible_primary_fail boolean;
  v_has_prior_backup boolean;
  v_has_disqualifying_attempt boolean;
  amount bigint;
  extra bigint;
  cap bigint;
  denial text;
  binding text;
begin
  if period <> to_char(clock_timestamp(),'YYYY-MM') then
    return jsonb_build_object('error','invalid_period');
  end if;
  select * into ep from course_ai.endpoint_approvals where endpoint_id=endpoint for share;
  if ep.approval_status='quarantined' then return jsonb_build_object('error','endpoint_quarantined'); end if;
  if ep.approval_status is distinct from 'approved' or not ep.private_data_approved
     or not ep.zdr_enforced or ep.allow_data_collection or ep.modality <> 'text'
     or ep.capability_class <> 'routine_tutor' or capability_name <> 'tutor' or pool <> 'student_pool' then
    return jsonb_build_object('error','endpoint_not_approved');
  end if;
  select * into pol from course_ai.budget_policies where active and period_key=period for share;
  if not found then return jsonb_build_object('error','budget_policy_missing'); end if;
  amount := course_ai.compute_reserve_micro_usd(n_in,n_out,ep.input_nano_usd_per_token,ep.output_nano_usd_per_token);
  if amount <= 0 then return jsonb_build_object('error','invalid_reserve'); end if;
  extra := case when claiming is null then amount else 0 end;

  select * into aq from course_ai.account_quotas where user_id=who and period_key=period for share;
  has_aq := found;
  if has_aq and aq.ai_paused then
    return jsonb_build_object('error','account_ai_paused');
  end if;
  if has_aq and (aq.expires_at is null or aq.expires_at > clock_timestamp()) then
    cap := least(aq.cap_micro_usd, pol.student_pool_micro_usd, pol.global_cap_micro_usd);
  else
    cap := least(pol.default_account_cap_micro_usd, pol.student_pool_micro_usd, pol.global_cap_micro_usd);
  end if;

  if course_ai.current_exposure_micro_usd(period,who) + extra > cap then
    return jsonb_build_object('error','account_budget_exhausted');
  end if;
  if course_ai.current_exposure_micro_usd(period,null,pool) + extra > pol.student_pool_micro_usd then
    return jsonb_build_object('error','pool_budget_exhausted');
  end if;
  if course_ai.current_exposure_micro_usd(period) + extra > pol.global_cap_micro_usd then
    return jsonb_build_object('error','global_budget_exhausted');
  end if;

  select * into cfg from course_ai.active_configs where environment=pol.runtime_environment for share;
  select * into rev from course_ai.config_revisions
    where revision_id=cfg.active_revision_id and environment=cfg.environment for share;

  v_primary_id := rev.config_json #>> '{routing,routineTutorEndpointId}';
  v_backup_id := rev.config_json #>> '{routing,routineTutorBackupEndpointId}';

  -- Lock active route endpoints in deterministic endpoint_id order before validating live endpoints.
  perform 1
    from course_ai.endpoint_approvals
   where endpoint_id in (v_primary_id, v_backup_id)
   order by endpoint_id
     for share;

  if rev.status is distinct from 'published' or not rev.validation_passed
     or course_ai.review_current(rev) is not true
     or (course_ai.validate_studio_config_json(rev.config_json,true)->>'valid')::boolean is not true then
    return jsonb_build_object('error','inactive_route');
  end if;

  if v_primary_id is not distinct from endpoint then
    -- Primary routine tutor route.
    null;
  elsif v_backup_id is not null and v_backup_id = endpoint and v_backup_id is distinct from v_primary_id then
    -- Designated backup route: enforce run-scoped single-backup failover proof in DB (single indexed scan).
    if run_scope is null then
      return jsonb_build_object('error','backup_not_authorized');
    end if;

    select
      coalesce(bool_or(
        a.endpoint_id = v_primary_id
        and a.dispatch_state = 'failed_unbilled'
        and a.dispatched_at is not null
        and a.http_status in (404, 502, 503)
        and a.retry_after_sec is null
      ), false),
      coalesce(bool_or(
        a.endpoint_id <> v_primary_id
        and (claiming is null or a.attempt_id <> claiming)
      ), false),
      coalesce(bool_or(
        (claiming is null or a.attempt_id <> claiming)
        and (
          a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined', 'settled')
          or a.http_status = 429
          or a.retry_after_sec is not null
        )
      ), false)
    into v_has_eligible_primary_fail, v_has_prior_backup, v_has_disqualifying_attempt
    from course_ai.ledger_attempts a
    where a.user_id = who
      and a.run_id = run_scope;

    if not v_has_eligible_primary_fail or v_has_prior_backup or v_has_disqualifying_attempt then
      return jsonb_build_object('error','backup_not_authorized');
    end if;
  else
    return jsonb_build_object('error','inactive_route');
  end if;

  perform 1 from course_ai.emergency_controls where not disabled
    and control_key in ('global_ai_disabled','external_inference_disabled') order by control_key for share;
  if (select count(*) from course_ai.emergency_controls where not disabled
      and control_key in ('global_ai_disabled','external_inference_disabled')) <> 2 then
    return jsonb_build_object('error','inference_disabled');
  end if;

  denial := course_ai.rate_denial(ep,pol,who,n_in::bigint+n_out,claiming);
  if denial is not null then return jsonb_build_object('error',denial); end if;
  if ep.expires_at <= clock_timestamp() or period <> to_char(clock_timestamp(),'YYYY-MM') then
    return jsonb_build_object('error','endpoint_expired');
  end if;

  binding := encode(sha256(convert_to(jsonb_build_array(
    cfg.generation,rev.evaluated_binding,rev.passing_report_sha256,to_jsonb(pol),cap,
    (has_aq and aq.ai_paused), endpoint
  )::text,'UTF8')),'hex');
  return jsonb_build_object('binding',binding,'reservedMicroUsd',amount);
end $$;

revoke all on function course_ai.admit_for_run(uuid, text, text, text, text, integer, integer, uuid, uuid)
  from public, anon, authenticated, service_role;

-- Keep 8-arg course_ai.admit(...) delegating to admit_for_run for backward compatibility.
create or replace function course_ai.admit(
  who uuid,
  endpoint text,
  period text,
  pool text,
  capability_name text,
  n_in integer,
  n_out integer,
  claiming uuid default null
) returns jsonb
language sql
set search_path = ''
as $$
  select course_ai.admit_for_run(who, endpoint, period, pool, capability_name, n_in, n_out, claiming, null::uuid);
$$;

revoke all on function course_ai.admit(uuid, text, text, text, text, integer, integer, uuid)
  from public, anon, authenticated, service_role;

-- Update reserve_attempt and claim_dispatch to pass run_id into admit_for_run.
create or replace function course_ai.reserve_attempt(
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
  decision jsonb;
  existing course_ai.ledger_attempts;
  v_reserve bigint;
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

  -- Canonical lock order across ALL ledger RPCs: global writer -> (1, period) -> (2, endpoint) -> (3, user:period).
  perform pg_advisory_xact_lock(7151221, 1);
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

  decision := course_ai.admit_for_run(
    p_user_id, p_endpoint_id, p_period_key, p_quota_group, p_capability,
    p_est_input_tokens, p_est_output_tokens, null::uuid, p_run_id
  );
  if decision ? 'error' then return decision; end if;
  v_reserve := (decision->>'reservedMicroUsd')::bigint;
  select * into strict ep from course_ai.endpoint_approvals where endpoint_id=p_endpoint_id;

  begin
    insert into course_ai.ledger_attempts (
      user_id, run_id, job_id, endpoint_id, capability, quota_group, period_key,
      payload_sha256, idempotency_key,
      est_input_tokens, est_output_tokens,
      input_nano_usd_per_token, output_nano_usd_per_token,
      reserved_micro_usd, dispatch_state, remote_occupied, dispatch_binding, provider_at_reserve
    ) values (
      p_user_id, p_run_id, p_job_id, p_endpoint_id, p_capability, p_quota_group, p_period_key,
      p_payload_sha256, p_idempotency_key,
      p_est_input_tokens, p_est_output_tokens,
      ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
      v_reserve, 'reserved', false, decision->>'binding', ep.provider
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

revoke all on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  to service_role;

create or replace function course_ai.claim_dispatch(
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  att course_ai.ledger_attempts;
  decision jsonb;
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

  perform pg_advisory_xact_lock(7151221, 1);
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

  decision := course_ai.admit_for_run(
    att.user_id, att.endpoint_id, att.period_key, att.quota_group, att.capability,
    att.est_input_tokens, att.est_output_tokens, att.attempt_id, att.run_id
  );
  if decision ? 'error' or att.dispatch_binding is null or decision->>'binding' is distinct from att.dispatch_binding then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', coalesce(decision->>'error','policy_changed'));
  end if;

  update course_ai.ledger_attempts
     set dispatch_state = 'sending',
         remote_occupied = true,
         dispatched_at = clock_timestamp(),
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

-- Service-role read-only snapshot of active published routing configuration, kill switches,
-- approved endpoint records, and conservative remaining micro-USD budget for runtime orchestration.
create or replace function course_ai.get_active_routing_state(
  p_environment text default 'local',
  p_user_id uuid default null,
  p_period_key text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_env text := coalesce(nullif(btrim(p_environment), ''), 'local');
  v_period text := coalesce(nullif(btrim(p_period_key), ''), to_char(clock_timestamp(), 'YYYY-MM'));
  v_cfg course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_has_rev boolean := false;
  v_primary_id text;
  v_backup_id text;
  v_primary_json jsonb := null;
  v_backup_json jsonb := null;
  v_global_disabled boolean := true;
  v_ext_disabled boolean := true;
  v_ingest_disabled boolean := true;
  v_pol course_ai.budget_policies;
  v_has_pol boolean := false;
  v_aq course_ai.account_quotas;
  v_has_aq boolean := false;
  v_account_paused boolean := false;
  v_cap bigint := 0;
  v_remaining bigint := 0;
  v_pool_rem bigint := 0;
  v_global_rem bigint := 0;
  v_acct_rem bigint := 0;
  v_review_current boolean := false;
  v_config_valid boolean := false;
begin
  if v_env not in ('local', 'staging', 'production')
     or v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select coalesce(bool_or(disabled) filter (where control_key = 'global_ai_disabled'), true),
         coalesce(bool_or(disabled) filter (where control_key = 'external_inference_disabled'), true),
         coalesce(bool_or(disabled) filter (where control_key = 'ingestion_disabled'), true)
    into v_global_disabled, v_ext_disabled, v_ingest_disabled
    from course_ai.emergency_controls;

  select * into v_cfg from course_ai.active_configs where environment = v_env;
  if found and v_cfg.active_revision_id is not null then
    select * into v_rev
      from course_ai.config_revisions
     where revision_id = v_cfg.active_revision_id
       and environment = v_cfg.environment;
    v_has_rev := found;
  end if;

  if v_has_rev then
    v_review_current := coalesce(course_ai.review_current(v_rev), false);
    v_config_valid := v_rev.status = 'published'
      and v_rev.validation_passed
      and coalesce((course_ai.validate_studio_config_json(v_rev.config_json, true)->>'valid')::boolean, false);
    v_primary_id := v_rev.config_json #>> '{routing,routineTutorEndpointId}';
    v_backup_id := v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}';

    if v_primary_id is not null then
      select jsonb_build_object(
        'endpointId', endpoint_id,
        'provider', provider,
        'modelRevision', model_revision,
        'modality', modality,
        'capabilityClass', capability_class,
        'region', region,
        'retentionPolicy', retention_policy,
        'zdrEnforced', zdr_enforced,
        'allowDataCollection', allow_data_collection,
        'privateDataApproved', private_data_approved,
        'inputNanoUsdPerToken', input_nano_usd_per_token,
        'outputNanoUsdPerToken', output_nano_usd_per_token,
        'maxRpm', max_rpm,
        'maxTpm', max_tpm,
        'maxConcurrency', max_concurrency,
        'approvalStatus', approval_status,
        'expiresAt', to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) into v_primary_json
        from course_ai.endpoint_approvals
       where endpoint_id = v_primary_id;
    end if;

    if v_backup_id is not null then
      select jsonb_build_object(
        'endpointId', endpoint_id,
        'provider', provider,
        'modelRevision', model_revision,
        'modality', modality,
        'capabilityClass', capability_class,
        'region', region,
        'retentionPolicy', retention_policy,
        'zdrEnforced', zdr_enforced,
        'allowDataCollection', allow_data_collection,
        'privateDataApproved', private_data_approved,
        'inputNanoUsdPerToken', input_nano_usd_per_token,
        'outputNanoUsdPerToken', output_nano_usd_per_token,
        'maxRpm', max_rpm,
        'maxTpm', max_tpm,
        'maxConcurrency', max_concurrency,
        'approvalStatus', approval_status,
        'expiresAt', to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) into v_backup_json
        from course_ai.endpoint_approvals
       where endpoint_id = v_backup_id;
    end if;
  end if;

  select * into v_pol
    from course_ai.budget_policies
   where active and period_key = v_period and runtime_environment = v_env;
  v_has_pol := found;

  if v_has_pol then
    v_pool_rem := greatest(0::bigint, v_pol.student_pool_micro_usd - course_ai.current_exposure_micro_usd(v_period, null, 'student_pool'));
    v_global_rem := greatest(0::bigint, v_pol.global_cap_micro_usd - course_ai.current_exposure_micro_usd(v_period));
    if p_user_id is not null then
      select * into v_aq
        from course_ai.account_quotas
       where user_id = p_user_id and period_key = v_period;
      v_has_aq := found;
      v_account_paused := v_has_aq and v_aq.ai_paused;
      if v_has_aq and (v_aq.expires_at is null or v_aq.expires_at > clock_timestamp()) then
        v_cap := least(v_aq.cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
      else
        v_cap := least(v_pol.default_account_cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
      end if;
      v_acct_rem := greatest(0::bigint, v_cap - course_ai.current_exposure_micro_usd(v_period, p_user_id));
      v_remaining := case when v_account_paused then 0::bigint else least(v_acct_rem, v_pool_rem, v_global_rem) end;
    else
      v_remaining := least(v_pool_rem, v_global_rem);
    end if;
  end if;

  return jsonb_build_object(
    'environment', v_env,
    'generation', coalesce(v_cfg.generation, 0),
    'activeRevisionId', case when v_has_rev then v_rev.revision_id else null end,
    'configSha256', case when v_has_rev then v_rev.config_sha256 else null end,
    'configJson', case when v_has_rev then v_rev.config_json else null end,
    'reviewCurrent', v_review_current,
    'configValid', v_config_valid,
    'emergencyControls', jsonb_build_object(
      'globalAiDisabled', v_global_disabled,
      'externalInferenceDisabled', v_ext_disabled,
      'ingestionDisabled', v_ingest_disabled
    ),
    'primaryEndpoint', v_primary_json,
    'backupEndpoint', v_backup_json,
    'budget', jsonb_build_object(
      'periodKey', v_period,
      'policyConfigured', v_has_pol,
      'accountPaused', v_account_paused,
      'remainingBudgetMicroUsd', v_remaining
    )
  );
end $$;

revoke all on function course_ai.get_active_routing_state(text, uuid, text) from public, anon, authenticated;
grant execute on function course_ai.get_active_routing_state(text, uuid, text) to service_role;
