-- PR A3: DB-Enforced 3-State Release Posture (NO_GO | CANARY | GO),
-- Strict ZDR Retention Policy Enforcement, and OpenRouter Served-Provider Receipt Verification.
--
-- Effective Production Inference Gate (Hard Invariant):
--   deployment posture (CANARY|GO) ∩ live DB release_posture ∩ live DB emergency_controls
--   ∩ account eligibility (canary_allowlist + account_quotas)
--   ∩ live privacy authorization (Fence 1 & 2) ∩ live financial authorization.
--
-- Default production posture remains strictly NO_GO.

-- 1. Authoritative 3-state release posture table (per environment).
create table if not exists course_ai.release_posture (
  environment text primary key check (environment in ('local', 'staging', 'production')),
  posture text not null check (posture in ('NO_GO', 'CANARY', 'GO')),
  reason text not null check (length(btrim(reason)) between 1 and 500),
  updated_by text not null default 'system-bootstrap',
  updated_at timestamptz not null default clock_timestamp()
);

alter table course_ai.release_posture enable row level security;
alter table course_ai.release_posture force row level security;
revoke all on table course_ai.release_posture from public, anon, authenticated, service_role;

insert into course_ai.release_posture (environment, posture, reason, updated_by) values
  ('local', 'GO', 'Local development and automated CI test environment', 'system-bootstrap'),
  ('staging', 'CANARY', 'Staging restricted to explicitly enrolled canary accounts', 'system-bootstrap'),
  ('production', 'NO_GO', 'Production AI remains NO_GO until explicit owner CANARY -> GO qualification', 'system-bootstrap')
on conflict (environment) do nothing;

-- 2. Time-bounded owner/canary account enrollment table for CANARY posture.
create table if not exists course_ai.canary_allowlist (
  environment text not null check (environment in ('local', 'staging', 'production')),
  user_id uuid not null,
  reason text not null check (length(btrim(reason)) between 1 and 500),
  granted_by text not null default 'system-bootstrap',
  granted_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz,
  primary key (environment, user_id)
);

alter table course_ai.canary_allowlist enable row level security;
alter table course_ai.canary_allowlist force row level security;
revoke all on table course_ai.canary_allowlist from public, anon, authenticated, service_role;

-- 3. Additive served-provider & ZDR provider-drift receipt columns on course_ai.ledger_attempts.
alter table course_ai.ledger_attempts
  add column if not exists served_provider text
    check (served_provider is null or (length(btrim(served_provider)) between 1 and 120)),
  add column if not exists provider_drift boolean not null default false;

-- 4. Strict ZDR helper + update course_ai.admit_for_run to enforce:
--    (a) Strict ZDR retention policy allowlist (blocks 'safety_retention', 'standard', '30d', etc.).
--    (b) Live DB release_posture (NO_GO | CANARY | GO) & canary_allowlist (evaluated after budget caps so
--        $0 caps still report account_budget_exhausted while all funded attempts fail closed on posture).
--    (c) Binding SHA-256 includes posture + canary eligibility so a posture rollback between reserve and claim cancels dispatch.
create or replace function course_ai.is_strict_zdr_retention_policy(p_policy text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select lower(btrim(coalesce(p_policy, ''))) in (
    'zero_retention', 'zero_data_retention', 'zdr', 'zdr_0d', 'zdr_strict'
  );
$$;

revoke all on function course_ai.is_strict_zdr_retention_policy(text)
  from public, anon, authenticated, service_role;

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
  v_posture text := 'NO_GO';
  v_canary_ok boolean := false;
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
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    return jsonb_build_object('error','zdr_retention_policy_invalid');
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

  -- Enforce DB release posture (NO_GO | CANARY | GO) under share lock before route admission.
  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error','release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = who
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error','canary_account_not_eligible');
    end if;
  else
    v_canary_ok := true;
  end if;

  select * into cfg from course_ai.active_configs where environment=pol.runtime_environment for share;
  select * into rev from course_ai.config_revisions
    where revision_id=cfg.active_revision_id and environment=cfg.environment for share;

  v_primary_id := rev.config_json #>> '{routing,routineTutorEndpointId}';
  v_backup_id := rev.config_json #>> '{routing,routineTutorBackupEndpointId}';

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
    null;
  elsif v_backup_id is not null and v_backup_id = endpoint and v_backup_id is distinct from v_primary_id then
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
    (has_aq and aq.ai_paused), endpoint, v_posture, v_canary_ok
  )::text,'UTF8')),'hex');
  return jsonb_build_object('binding',binding,'reservedMicroUsd',amount);
end $$;

revoke all on function course_ai.admit_for_run(uuid, text, text, text, text, integer, integer, uuid, uuid)
  from public, anon, authenticated, service_role;

-- 5. Update course_ai.get_active_routing_state with additive releasePosture & canaryEligible fields,
--    preserving hoisted lock_timeout = '1500ms'.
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
set lock_timeout = '1500ms'
as $$
declare
  v_env text := coalesce(nullif(btrim(p_environment), ''), 'local');
  v_period text := coalesce(nullif(btrim(p_period_key), ''), to_char(clock_timestamp(), 'YYYY-MM'));
  v_cfg course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_has_rev boolean := false;
  v_posture text := 'NO_GO';
  v_canary_ok boolean := false;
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

  select coalesce(rp.posture, 'NO_GO') into v_posture
    from course_ai.release_posture rp
   where rp.environment = v_env;
  if not found or v_posture is null then
    v_posture := 'NO_GO';
  end if;

  if v_posture = 'GO' then
    v_canary_ok := true;
  elsif v_posture = 'CANARY' and p_user_id is not null then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = v_env
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
  else
    v_canary_ok := false;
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
    'releasePosture', v_posture,
    'canaryEligible', v_canary_ok,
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

-- 6. Explicitly versioned settle_attempt_v2 recording served_provider + provider_drift
--    (never creating ambiguous overloads of settle_attempt).
create or replace function course_ai.settle_attempt_v2(
  p_attempt_id uuid,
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
  p_served_provider text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2500ms'
as $$
declare
  v_res jsonb;
  v_clean_provider text := nullif(btrim(coalesce(p_served_provider, '')), '');
  v_requested_provider text;
  v_provider_drift boolean := false;
begin
  if v_clean_provider is not null and length(v_clean_provider) > 120 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_res := course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens
  );

  if v_res ? 'error' or coalesce((v_res->>'idempotent')::boolean, false) then
    return v_res;
  end if;

  if p_outcome = 'settled' then
    select coalesce(a.provider_at_reserve, ep.provider) into v_requested_provider
      from course_ai.ledger_attempts a
      left join course_ai.endpoint_approvals ep on ep.endpoint_id = a.endpoint_id
     where a.attempt_id = p_attempt_id;

    v_provider_drift :=
      v_clean_provider is not null
      and v_requested_provider is not null
      and lower(v_clean_provider) <> lower(v_requested_provider);

    update course_ai.ledger_attempts
       set served_provider = v_clean_provider,
           provider_drift = v_provider_drift
     where attempt_id = p_attempt_id;

    return v_res || jsonb_build_object(
      'servedProvider', v_clean_provider,
      'providerDrift', v_provider_drift
    );
  end if;

  return v_res;
end $$;

revoke all on function course_ai.settle_attempt_v2(
  uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text
) from public, anon, authenticated;
grant execute on function course_ai.settle_attempt_v2(
  uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text
) to service_role;

create or replace function public.course_ai_settle_attempt_v2(
  p_attempt_id uuid,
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
  p_served_provider text default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2500ms'
as $$
  select course_ai.settle_attempt_v2(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens,
    p_served_provider
  );
$$;

revoke all on function public.course_ai_settle_attempt_v2(
  uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text
) from public, anon, authenticated;
grant execute on function public.course_ai_settle_attempt_v2(
  uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text
) to service_role;

-- 7. MFA (aal2) gated admin RPCs + PostgREST public wrappers for 3-state release posture & canary allowlist management.
--    Uses target_type = 'account' for canary allowlist audits so non-owner roles without ai.usage.account.read
--    never see per-user canary UUIDs in course_ai.admin_overview().
create or replace function course_ai.admin_set_release_posture(
  p_environment text,
  p_posture text,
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
  v_prev text;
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
     or p_posture is null or p_posture not in ('NO_GO', 'CANARY', 'GO')
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_perm := case when p_posture = 'NO_GO' then 'ai.emergency.disable' else 'ai.config.publish' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_posture <> 'NO_GO' and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  select rp.posture into v_prev from course_ai.release_posture rp where rp.environment = p_environment for update;

  insert into course_ai.release_posture (environment, posture, reason, updated_by, updated_at)
  values (p_environment, p_posture, v_reason, v_uid::text, clock_timestamp())
  on conflict (environment) do update set
    posture = excluded.posture,
    reason = excluded.reason,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'release_posture.update', 'release_posture', p_environment,
    p_environment, v_reason,
    jsonb_build_object('previousPosture', coalesce(v_prev, 'NO_GO'), 'posture', p_posture)
  );

  return jsonb_build_object('environment', p_environment, 'posture', p_posture);
end $$;

revoke all on function course_ai.admin_set_release_posture(text, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_release_posture(text, text, boolean, text) to authenticated;

create or replace function public.course_ai_admin_set_release_posture(
  p_environment text,
  p_posture text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_set_release_posture(
    p_environment, p_posture, p_step_up_confirmed, p_reason
  );
$$;

revoke all on function public.course_ai_admin_set_release_posture(text, text, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_release_posture(text, text, boolean, text) to authenticated;

create or replace function course_ai.admin_set_canary_account(
  p_environment text,
  p_user_id uuid,
  p_enabled boolean,
  p_step_up_confirmed boolean,
  p_reason text,
  p_expires_at timestamptz default null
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
     or p_user_id is null or p_enabled is null
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]'
     or (p_expires_at is not null and p_expires_at <= clock_timestamp()) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_perm := case when p_enabled then 'ai.config.publish' else 'ai.emergency.disable' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_enabled and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  if p_enabled then
    insert into course_ai.canary_allowlist (environment, user_id, reason, granted_by, granted_at, expires_at)
    values (p_environment, p_user_id, v_reason, v_uid::text, clock_timestamp(), p_expires_at)
    on conflict (environment, user_id) do update set
      reason = excluded.reason,
      granted_by = excluded.granted_by,
      granted_at = excluded.granted_at,
      expires_at = excluded.expires_at;
  else
    delete from course_ai.canary_allowlist
     where environment = p_environment and user_id = p_user_id;
  end if;

  perform course_ai.append_admin_audit(
    v_uid, v_role,
    case when p_enabled then 'canary.enroll' else 'canary.revoke' end,
    'account', p_user_id::text, p_environment, v_reason,
    jsonb_build_object('enabled', p_enabled, 'expiresAt', p_expires_at, 'scope', 'canary_allowlist')
  );

  return jsonb_build_object('environment', p_environment, 'userId', p_user_id, 'enabled', p_enabled);
end $$;

revoke all on function course_ai.admin_set_canary_account(text, uuid, boolean, boolean, text, timestamptz) from public, anon, service_role;
grant execute on function course_ai.admin_set_canary_account(text, uuid, boolean, boolean, text, timestamptz) to authenticated;

create or replace function public.course_ai_admin_set_canary_account(
  p_environment text,
  p_user_id uuid,
  p_enabled boolean,
  p_step_up_confirmed boolean,
  p_reason text,
  p_expires_at timestamptz default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_set_canary_account(
    p_environment, p_user_id, p_enabled, p_step_up_confirmed, p_reason, p_expires_at
  );
$$;

revoke all on function public.course_ai_admin_set_canary_account(text, uuid, boolean, boolean, text, timestamptz) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_canary_account(text, uuid, boolean, boolean, text, timestamptz) to authenticated;

-- 8. Enforce strict ZDR retention_policy in Studio config validation and admin endpoint approval RPCs.
create or replace function course_ai.validate_studio_config_json(p_config jsonb, p_check_live_endpoints boolean default false) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_errors jsonb := '[]'::jsonb;
  v_primary text;
  v_backup text;
  ep_primary course_ai.endpoint_approvals;
  ep_backup course_ai.endpoint_approvals;
  v_flag text;
begin
  if p_config is null or jsonb_typeof(p_config) <> 'object' then
    return jsonb_build_object('valid', false, 'errors', jsonb_build_array('config must be a JSON object'));
  end if;

  if coalesce(p_config->>'schemaVersion', '') <> 'ai-studio-config-v1' then
    v_errors := v_errors || to_jsonb('schemaVersion must be ai-studio-config-v1'::text);
  end if;

  if (p_config->'cachePolicy'->'privateResponseCacheEnabled') is distinct from 'false'::jsonb then
    v_errors := v_errors || to_jsonb('cachePolicy.privateResponseCacheEnabled must remain boolean false'::text);
  end if;

  if coalesce(p_config->'retrieval'->>'embeddingSpaceId', '') <> 'e5-small-v1' then
    v_errors := v_errors || to_jsonb('retrieval.embeddingSpaceId must be e5-small-v1'::text);
  end if;

  if length(p_config::text) > 16384 then
    v_errors := v_errors || to_jsonb('config exceeds 16384 serialized characters'::text);
  end if;
  if coalesce(jsonb_typeof(p_config->'retrieval'->'denseFallbackEnabled'), 'missing') <> 'boolean' then
    v_errors := v_errors || to_jsonb('retrieval.denseFallbackEnabled must be boolean'::text);
  end if;
  if not (case
      when jsonb_typeof(p_config->'retrieval'->'rrfK') = 'number' and (p_config->'retrieval'->>'rrfK') ~ '^[0-9]{1,3}$'
        then (p_config->'retrieval'->>'rrfK')::integer between 1 and 200
      else false end) then
    v_errors := v_errors || to_jsonb('retrieval.rrfK must be an integer between 1 and 200'::text);
  end if;
  if not (case
      when jsonb_typeof(p_config->'retrieval'->'maxEvidenceSpans') = 'number' and (p_config->'retrieval'->>'maxEvidenceSpans') ~ '^[0-9]{1,2}$'
        then (p_config->'retrieval'->>'maxEvidenceSpans')::integer between 1 and 12
      else false end) then
    v_errors := v_errors || to_jsonb('retrieval.maxEvidenceSpans must be an integer between 1 and 12'::text);
  end if;
  if coalesce(jsonb_typeof(p_config->'prompts'->'courseExplainerVersion'), 'missing') <> 'string'
     or length(p_config->'prompts'->>'courseExplainerVersion') not between 1 and 32
     or (p_config->'prompts'->>'courseExplainerVersion') <> btrim(p_config->'prompts'->>'courseExplainerVersion') then
    v_errors := v_errors || to_jsonb('prompts.courseExplainerVersion must be a trimmed 1-32 character string'::text);
  end if;
  if coalesce(jsonb_typeof(p_config->'cachePolicy'->'retrievalEpochCacheEnabled'), 'missing') <> 'boolean' then
    v_errors := v_errors || to_jsonb('cachePolicy.retrievalEpochCacheEnabled must be boolean'::text);
  end if;
  if coalesce(jsonb_typeof(p_config->'routing'->'routineTutorEndpointId'), 'missing') not in ('null', 'string')
     or coalesce(jsonb_typeof(p_config->'routing'->'routineTutorBackupEndpointId'), 'missing') not in ('null', 'string') then
    v_errors := v_errors || to_jsonb('routing endpoint IDs must be explicitly null or strings'::text);
  else
    if jsonb_typeof(p_config->'routing'->'routineTutorEndpointId') = 'string' then
      v_primary := p_config->'routing'->>'routineTutorEndpointId';
      if length(v_primary) not between 1 and 128 or v_primary <> btrim(v_primary) then
        v_errors := v_errors || to_jsonb('routing.routineTutorEndpointId must be a trimmed 1-128 character string'::text);
        v_primary := null;
      end if;
    end if;
    if jsonb_typeof(p_config->'routing'->'routineTutorBackupEndpointId') = 'string' then
      v_backup := p_config->'routing'->>'routineTutorBackupEndpointId';
      if length(v_backup) not between 1 and 128 or v_backup <> btrim(v_backup) then
        v_errors := v_errors || to_jsonb('routing.routineTutorBackupEndpointId must be a trimmed 1-128 character string'::text);
        v_backup := null;
      end if;
    end if;
  end if;

  if (p_config->'skills'->'enabledBuiltins') is distinct from '["course_explainer_v1"]'::jsonb then
    v_errors := v_errors || to_jsonb('skills.enabledBuiltins must contain only approved MVP built-in skills'::text);
  end if;

  foreach v_flag in array array['accountWritesEnabled', 'deepRouteEnabled', 'visualRouteEnabled', 'voiceEnabled', 'memoryEnabled'] loop
    if (p_config->'deferredCapabilities'->v_flag) is distinct from 'false'::jsonb then
      v_errors := v_errors || to_jsonb(('deferred capability ' || v_flag || ' must remain boolean false in MVP')::text);
    end if;
  end loop;

  if v_backup is not null and v_primary is null then
    v_errors := v_errors || to_jsonb('backup endpoint requires a primary endpoint'::text);
  elsif v_backup is not null and v_backup = v_primary then
    v_errors := v_errors || to_jsonb('backup endpoint must differ from primary endpoint'::text);
  end if;

  if p_check_live_endpoints then
    if v_primary is not null then
      select * into ep_primary from course_ai.endpoint_approvals where endpoint_id = v_primary;
      if not found
         or not ep_primary.private_data_approved
         or (ep_primary.input_nano_usd_per_token = 0 and ep_primary.output_nano_usd_per_token = 0)
         or ep_primary.approval_status <> 'approved'
         or not ep_primary.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_primary.retention_policy)
         or ep_primary.allow_data_collection
         or ep_primary.expires_at <= clock_timestamp()
         or ep_primary.modality <> 'text'
         or ep_primary.capability_class <> 'routine_tutor' then
        v_errors := v_errors || to_jsonb('primary endpoint is not currently approved, unexpired, ZDR routine_tutor text endpoint'::text);
      end if;
    end if;
    if v_backup is not null then
      select * into ep_backup from course_ai.endpoint_approvals where endpoint_id = v_backup;
      if not found
         or not ep_backup.private_data_approved
         or (ep_backup.input_nano_usd_per_token = 0 and ep_backup.output_nano_usd_per_token = 0)
         or ep_backup.approval_status <> 'approved'
         or not ep_backup.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_backup.retention_policy)
         or ep_backup.allow_data_collection
         or ep_backup.expires_at <= clock_timestamp()
         or ep_backup.modality <> 'text'
         or ep_backup.capability_class <> 'routine_tutor' then
        v_errors := v_errors || to_jsonb('backup endpoint is not currently approved, unexpired, ZDR routine_tutor text endpoint'::text);
      elsif ep_primary.endpoint_id is not null and (
        ep_backup.region <> ep_primary.region
        or ep_backup.retention_policy <> ep_primary.retention_policy
        or ep_backup.capability_class <> ep_primary.capability_class
      ) then
        v_errors := v_errors || to_jsonb('backup endpoint downgrades region, retention, or capability class'::text);
      end if;
    end if;
  end if;

  return jsonb_build_object('valid', jsonb_array_length(v_errors) = 0, 'errors', v_errors);
end $$;
revoke all on function course_ai.validate_studio_config_json(jsonb, boolean) from public, anon, authenticated, service_role;

create or replace function course_ai.admin_upsert_endpoint(
  p_endpoint_id text,
  p_provider text,
  p_model_revision text,
  p_modality text,
  p_capability_class text,
  p_region text,
  p_retention_policy text,
  p_private_data_approved boolean,
  p_input_nano_usd_per_token bigint,
  p_output_nano_usd_per_token bigint,
  p_max_rpm integer,
  p_max_tpm integer,
  p_max_concurrency integer,
  p_approval_status text,
  p_expires_at timestamptz,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_id text := btrim(coalesce(p_endpoint_id, ''));
  v_provider text := btrim(coalesce(p_provider, ''));
  v_model text := btrim(coalesce(p_model_revision, ''));
  v_region text := btrim(coalesce(p_region, ''));
  v_retention text := btrim(coalesce(p_retention_policy, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.endpoint.approve');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or length(v_provider) not between 1 and 128 or v_provider <> p_provider or v_provider ~ '[[:cntrl:]]'
     or length(v_model) not between 1 and 160 or v_model <> p_model_revision or v_model ~ '[[:cntrl:]]' or v_model ~ '[[:space:]]'
     or p_modality is null or p_modality not in ('text', 'vision', 'embedding', 'rerank', 'stt')
     or p_capability_class is null or p_capability_class not in ('routine_tutor', 'deep_tutor', 'vision_tutor', 'embedding', 'rerank', 'decision')
     or length(v_region) not between 1 and 64 or v_region <> p_region
     or length(v_retention) not between 1 and 64 or v_retention <> p_retention_policy
     or p_private_data_approved is null
     or p_input_nano_usd_per_token is null or p_input_nano_usd_per_token < 0
     or p_output_nano_usd_per_token is null or p_output_nano_usd_per_token < 0
     or p_max_rpm is null or p_max_rpm < 1
     or p_max_tpm is null or p_max_tpm < 1
     or p_max_concurrency is null or p_max_concurrency < 1
     or p_approval_status is null or p_approval_status not in ('draft', 'approved', 'revoked', 'quarantined')
     or p_expires_at is null
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if v_model ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
  end if;

  if p_approval_status = 'approved' then
    if not course_ai.step_up_verified(p_step_up_confirmed) then
      return jsonb_build_object('error', 'step_up_required');
    end if;
    if not course_ai.is_strict_zdr_retention_policy(v_retention) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('zdr_retention_policy_invalid'));
    end if;
    if not p_private_data_approved then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('private_data_approval_required'));
    end if;
    if p_input_nano_usd_per_token = 0 and p_output_nano_usd_per_token = 0 then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('paid_pricing_required'));
    end if;
    if p_expires_at <= statement_timestamp() then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('approval_expiry_must_be_future'));
    end if;
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  perform pg_advisory_xact_lock(2, hashtext(v_id));

  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, model_revision, modality, capability_class,
    region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency,
    approval_status, approved_by, approved_at, expires_at, updated_at
  ) values (
    v_id, v_provider, v_model, p_modality, p_capability_class,
    v_region, v_retention, true, false, p_private_data_approved,
    p_input_nano_usd_per_token, p_output_nano_usd_per_token,
    p_max_rpm, p_max_tpm, p_max_concurrency,
    p_approval_status,
    case when p_approval_status = 'approved' then v_uid::text else null end,
    case when p_approval_status = 'approved' then statement_timestamp() else null end,
    p_expires_at,
    statement_timestamp()
  )
  on conflict (endpoint_id) do update
    set provider = excluded.provider,
        model_revision = excluded.model_revision,
        modality = excluded.modality,
        capability_class = excluded.capability_class,
        region = excluded.region,
        retention_policy = excluded.retention_policy,
        zdr_enforced = true,
        allow_data_collection = false,
        private_data_approved = excluded.private_data_approved,
        input_nano_usd_per_token = excluded.input_nano_usd_per_token,
        output_nano_usd_per_token = excluded.output_nano_usd_per_token,
        max_rpm = excluded.max_rpm,
        max_tpm = excluded.max_tpm,
        max_concurrency = excluded.max_concurrency,
        approval_status = excluded.approval_status,
        approved_by = case when excluded.approval_status = 'approved' then v_uid::text else course_ai.endpoint_approvals.approved_by end,
        approved_at = case when excluded.approval_status = 'approved' then statement_timestamp() else course_ai.endpoint_approvals.approved_at end,
        expires_at = excluded.expires_at,
        updated_at = statement_timestamp();

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.upsert', 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object(
      'provider', v_provider,
      'modelRevision', v_model,
      'capabilityClass', p_capability_class,
      'approvalStatus', p_approval_status,
      'privateDataApproved', p_private_data_approved
    )
  );

  return jsonb_build_object(
    'endpointId', v_id,
    'approvalStatus', p_approval_status,
    'privateDataApproved', p_private_data_approved,
    'expiresAt', p_expires_at
  );
end $$;
revoke all on function course_ai.admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) to authenticated;

create or replace function course_ai.admin_set_endpoint_status(
  p_endpoint_id text,
  p_approval_status text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_perm text;
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_id text := btrim(coalesce(p_endpoint_id, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_ep course_ai.endpoint_approvals;
begin
  if v_read_actor is null then
    return null;
  end if;
  if course_ai.admin_actor_role('ai.emergency.disable') is null
     and course_ai.admin_actor_role('ai.endpoint.approve') is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_approval_status is null or p_approval_status not in ('approved', 'revoked', 'quarantined')
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_perm := case when p_approval_status = 'approved' then 'ai.endpoint.approve' else 'ai.emergency.disable' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_approval_status = 'approved' and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  perform pg_advisory_xact_lock(2, hashtext(v_id));
  select * into v_ep from course_ai.endpoint_approvals where endpoint_id = v_id for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;

  if p_approval_status = 'approved' then
    if v_ep.model_revision ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
    end if;
    if not course_ai.is_strict_zdr_retention_policy(v_ep.retention_policy) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('zdr_retention_policy_invalid'));
    end if;
    if not v_ep.private_data_approved or not v_ep.zdr_enforced or v_ep.allow_data_collection then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('private_zdr_policy_required'));
    end if;
    if v_ep.input_nano_usd_per_token = 0 and v_ep.output_nano_usd_per_token = 0 then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('paid_pricing_required'));
    end if;
    if v_ep.expires_at <= statement_timestamp() then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('approval_expired'));
    end if;
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  update course_ai.endpoint_approvals
     set approval_status = p_approval_status,
         approved_by = case when p_approval_status = 'approved' then v_uid::text else approved_by end,
         approved_at = case when p_approval_status = 'approved' then statement_timestamp() else approved_at end,
         updated_at = statement_timestamp()
   where endpoint_id = v_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.status.' || p_approval_status, 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object('previousStatus', v_ep.approval_status, 'approvalStatus', p_approval_status)
  );

  return jsonb_build_object('endpointId', v_id, 'approvalStatus', p_approval_status);
end $$;
revoke all on function course_ai.admin_set_endpoint_status(text, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_endpoint_status(text, text, boolean, text) to authenticated;

-- 9. Enforce release_posture, canary_allowlist, and strict ZDR retention_policy on checked-workflow envelope RPCs.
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
  v_posture text;
  v_canary_ok boolean := false;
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

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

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
    if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
      return jsonb_build_object('error', 'zdr_retention_policy_invalid', 'endpointId', v_ep_id);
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

  -- Enforce 3-state DB release posture (NO_GO | CANARY | GO) & canary_allowlist.
  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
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
  pol course_ai.budget_policies;
  ep course_ai.endpoint_approvals;
  existing_attempt course_ai.ledger_attempts;
  existing_leaf course_ai.workflow_envelope_leaves;
  v_posture text;
  v_canary_ok boolean := false;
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

  select * into pol from course_ai.budget_policies where period_key = env.period_key and active for share;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;
  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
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
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    return jsonb_build_object('error', 'zdr_retention_policy_invalid');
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
  pol course_ai.budget_policies;
  att course_ai.ledger_attempts;
  ep course_ai.endpoint_approvals;
  v_posture text;
  v_canary_ok boolean := false;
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

  select * into pol from course_ai.budget_policies where period_key = env.period_key and active for share;
  if not found then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;
  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      update course_ai.ledger_attempts
         set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
       where attempt_id = att.attempt_id;
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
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
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'zdr_retention_policy_invalid');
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
