-- Phase L3 Slice 6: AI Studio operational governance RPCs for endpoint approvals,
-- monthly UTC budget policies, and uncertain-attempt ledger reconciliation.
-- Default posture remains unchanged: 0 approved endpoints, $0 budget, external_inference_disabled=true.

-- Register or update an endpoint approval record (owner-only ai.endpoint.approve).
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
  -- Fail closed to null for non-admins before validating parameters (ADM-01).
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.endpoint.approve');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or length(v_provider) not between 1 and 128 or v_provider <> p_provider or v_provider ~ '[[:cntrl:]]'
     or length(v_model) not between 1 and 160 or v_model <> p_model_revision or v_model ~ '[[:cntrl:]]'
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
     or length(v_reason) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Forbid free-tier, auto-router, and dynamic routing/egress OpenRouter slugs at DB layer.
  if v_model ~* '^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)' then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
  end if;

  if p_approval_status = 'approved' then
    if not course_ai.step_up_verified(p_step_up_confirmed) then
      return jsonb_build_object('error', 'step_up_required');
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

  -- Lock canonical endpoint key to serialize concurrent approval edits.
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

-- Fast endpoint status transition (revoke/quarantine via ai.emergency.disable; re-approve via ai.endpoint.approve + aal2).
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
  -- Early RBAC check before parameter validation so lower-privilege admins get forbidden consistently (F-06).
  if course_ai.admin_actor_role('ai.emergency.disable') is null
     and course_ai.admin_actor_role('ai.endpoint.approve') is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_approval_status is null or p_approval_status not in ('approved', 'revoked', 'quarantined')
     or length(v_reason) not between 1 and 500 then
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
    if v_ep.model_revision ~* '^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)' then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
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

  return jsonb_build_object(
    'endpointId', v_id,
    'previousStatus', v_ep.approval_status,
    'approvalStatus', p_approval_status
  );
end $$;
revoke all on function course_ai.admin_set_endpoint_status(text, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_endpoint_status(text, text, boolean, text) to authenticated;

-- Configure monthly UTC budget policy (ai.budget.manage; >0 cap requires aal2 step-up, $0 freeze allowed immediately).
create or replace function course_ai.admin_set_budget_policy(
  p_period_key text,
  p_global_cap_micro_usd bigint,
  p_student_pool_micro_usd bigint,
  p_shared_pool_micro_usd bigint,
  p_default_account_cap_micro_usd bigint,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_prev course_ai.budget_policies;
  v_has_prev boolean := false;
  v_policy_id uuid;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.budget.manage');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_global_cap_micro_usd is null or p_global_cap_micro_usd < 0
     or p_student_pool_micro_usd is null or p_student_pool_micro_usd < 0
     or p_shared_pool_micro_usd is null or p_shared_pool_micro_usd < 0
     or p_default_account_cap_micro_usd is null or p_default_account_cap_micro_usd < 0
     or length(v_reason) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if (p_student_pool_micro_usd::numeric + p_shared_pool_micro_usd::numeric) > p_global_cap_micro_usd::numeric
     or p_default_account_cap_micro_usd > p_student_pool_micro_usd then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('budget_pool_bounds_invalid'));
  end if;

  if p_global_cap_micro_usd > 0 and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  -- Canonical ledger lock order before mutating active budget policy for period.
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));

  -- Preserve server-provisioned runtime_environment and all 9 rate-limit caps across updates (F-01).
  select * into v_prev
    from course_ai.budget_policies
   where period_key = p_period_key and active
   for update;
  v_has_prev := found;

  if v_has_prev then
    update course_ai.budget_policies
       set active = false
     where policy_id = v_prev.policy_id;
  end if;

  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, active, approved_by, approved_at,
    runtime_environment,
    account_rpm, account_tpm, account_concurrency,
    provider_rpm, provider_tpm, provider_concurrency,
    global_rpm, global_tpm, global_concurrency
  ) values (
    p_period_key, p_global_cap_micro_usd, p_student_pool_micro_usd, p_shared_pool_micro_usd,
    p_default_account_cap_micro_usd, true, v_uid::text, statement_timestamp(),
    case when v_has_prev then v_prev.runtime_environment else null end,
    case when v_has_prev then v_prev.account_rpm else 0 end,
    case when v_has_prev then v_prev.account_tpm else 0 end,
    case when v_has_prev then v_prev.account_concurrency else 0 end,
    case when v_has_prev then v_prev.provider_rpm else 0 end,
    case when v_has_prev then v_prev.provider_tpm else 0 end,
    case when v_has_prev then v_prev.provider_concurrency else 0 end,
    case when v_has_prev then v_prev.global_rpm else 0 end,
    case when v_has_prev then v_prev.global_tpm else 0 end,
    case when v_has_prev then v_prev.global_concurrency else 0 end
  ) returning policy_id into v_policy_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'budget.policy.set', 'budget_policy', p_period_key, null, v_reason,
    jsonb_build_object(
      'policyId', v_policy_id,
      'globalCapMicroUsd', p_global_cap_micro_usd,
      'studentPoolMicroUsd', p_student_pool_micro_usd,
      'sharedPoolMicroUsd', p_shared_pool_micro_usd,
      'defaultAccountCapMicroUsd', p_default_account_cap_micro_usd
    )
  );

  return jsonb_build_object(
    'policyId', v_policy_id,
    'periodKey', p_period_key,
    'globalCapMicroUsd', p_global_cap_micro_usd,
    'studentPoolMicroUsd', p_student_pool_micro_usd,
    'sharedPoolMicroUsd', p_shared_pool_micro_usd,
    'defaultAccountCapMicroUsd', p_default_account_cap_micro_usd,
    'active', true
  );
end $$;
revoke all on function course_ai.admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) to authenticated;

-- List uncertain_quarantined ledger attempts for operator reconciliation (ai.reconcile; zero student PII).
create or replace function course_ai.admin_list_uncertain_attempts(
  p_limit integer default 50
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_attempts jsonb;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.reconcile');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select coalesce(jsonb_agg(item order by created_at asc), '[]'::jsonb) into v_attempts
    from (
      select created_at, jsonb_build_object(
        'attemptId', attempt_id,
        'endpointId', endpoint_id,
        'capability', capability,
        'periodKey', period_key,
        'estInputTokens', est_input_tokens,
        'estOutputTokens', est_output_tokens,
        'reservedMicroUsd', reserved_micro_usd,
        'httpStatus', http_status,
        'createdAt', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) as item
      from course_ai.ledger_attempts
      where dispatch_state = 'uncertain_quarantined'
      order by created_at asc
      limit p_limit
    ) sub;

  return jsonb_build_object(
    'actorRole', v_actor->>'role',
    'attempts', v_attempts
  );
end $$;
revoke all on function course_ai.admin_list_uncertain_attempts(integer) from public, anon, service_role;
grant execute on function course_ai.admin_list_uncertain_attempts(integer) to authenticated;

-- Reconcile an uncertain_quarantined attempt with a verified receipt (ai.reconcile + aal2 step-up).
create or replace function course_ai.admin_reconcile_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_final_state text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_res jsonb;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.reconcile');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_attempt_id is null or length(v_reason) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  v_res := course_ai.reconcile_uncertain_attempt(
    p_attempt_id,
    p_receipt_id,
    p_final_state,
    p_input_tokens,
    p_output_tokens,
    v_uid::text
  );

  if not (v_res ? 'error') and not coalesce((v_res->>'idempotent')::boolean, false) then
    perform course_ai.append_admin_audit(
      v_uid, v_role, 'ledger.attempt.reconcile', 'ledger_attempt', p_attempt_id::text, null, v_reason,
      jsonb_build_object(
        'finalState', p_final_state,
        'receiptId', btrim(p_receipt_id),
        'settledMicroUsd', v_res->'settledMicroUsd',
        'overReserveMicroUsd', v_res->'overReserveMicroUsd'
      )
    );
  end if;

  return v_res;
end $$;
revoke all on function course_ai.admin_reconcile_attempt(uuid, text, text, integer, integer, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_reconcile_attempt(uuid, text, text, integer, integer, boolean, text) to authenticated;

-- Extend course_ai.admin_overview so /admin/ai receives real student/shared/default-account pool caps (F-02).
create or replace function course_ai.admin_overview(p_environment text default 'local') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_period text := to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM');
  v_active jsonb;
  v_controls jsonb;
  v_endpoints jsonb;
  v_budget jsonb;
  v_audit jsonb;
begin
  if v_actor is null then
    return null;
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production') then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select jsonb_build_object(
    'environment', a.environment,
    'generation', a.generation,
    'activeRevisionId', a.active_revision_id,
    'versionNumber', r.version_number,
    'status', coalesce(r.status, 'not_configured'),
    'configSha256', r.config_sha256,
    'updatedAt', a.updated_at
  ) into v_active
    from course_ai.active_configs a
    left join course_ai.config_revisions r on r.revision_id = a.active_revision_id
   where a.environment = p_environment;

  select coalesce(jsonb_agg(jsonb_build_object(
    'controlKey', control_key,
    'disabled', disabled,
    'reason', reason,
    'updatedAt', updated_at
  ) order by control_key), '[]'::jsonb) into v_controls
    from course_ai.emergency_controls;

  select coalesce(jsonb_agg(jsonb_build_object(
    'endpointId', endpoint_id,
    'provider', provider,
    'modelRevision', model_revision,
    'modality', modality,
    'capabilityClass', capability_class,
    'region', region,
    'retentionPolicy', retention_policy,
    'approvalStatus', case
      when approval_status = 'approved' and expires_at <= statement_timestamp() then 'approval_expired'
      else approval_status
    end,
    'inputNanoUsdPerToken', input_nano_usd_per_token,
    'outputNanoUsdPerToken', output_nano_usd_per_token,
    'expiresAt', expires_at
  ) order by endpoint_id), '[]'::jsonb) into v_endpoints
    from course_ai.endpoint_approvals;

  select jsonb_build_object(
    'periodKeyUtc', v_period,
    'policyConfigured', exists(select 1 from course_ai.budget_policies where period_key = v_period and active),
    'globalCapMicroUsd', coalesce((select global_cap_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'studentPoolMicroUsd', coalesce((select student_pool_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'sharedPoolMicroUsd', coalesce((select shared_pool_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'defaultAccountCapMicroUsd', coalesce((select default_account_cap_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'settledMicroUsd', coalesce((select sum(settled_micro_usd) from course_ai.ledger_attempts where period_key = v_period and dispatch_state = 'settled'), 0),
    'reservedMicroUsd', coalesce((select sum(reserved_micro_usd) from course_ai.ledger_attempts where dispatch_state in ('reserved', 'sending')), 0),
    'uncertainMicroUsd', coalesce((select sum(reserved_micro_usd) from course_ai.ledger_attempts where dispatch_state = 'uncertain_quarantined'), 0),
    'totalExposureMicroUsd', course_ai.current_exposure_micro_usd(v_period, null, null)
  ) into v_budget;

  select coalesce(jsonb_agg(ev order by created_at desc), '[]'::jsonb) into v_audit
    from (
      select created_at, jsonb_build_object(
        'eventId', event_id,
        'actorRole', actor_role,
        'action', action,
        'targetType', target_type,
        'targetId', target_id,
        'environment', environment,
        'reason', reason,
        'createdAt', created_at
      ) as ev
      from course_ai.admin_audit_events
      order by created_at desc
      limit 20
    ) sub;

  return jsonb_build_object(
    'actorRole', v_actor->>'role',
    'fetchedAtUtc', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'activeConfig', v_active,
    'emergencyControls', v_controls,
    'endpoints', v_endpoints,
    'budget', v_budget,
    'recentAudit', v_audit
  );
end $$;

-- Thin SECURITY INVOKER public PostgREST wrappers (authenticated JWT only).
create or replace function public.course_ai_admin_upsert_endpoint(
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
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_upsert_endpoint(
    p_endpoint_id, p_provider, p_model_revision, p_modality, p_capability_class,
    p_region, p_retention_policy, p_private_data_approved,
    p_input_nano_usd_per_token, p_output_nano_usd_per_token,
    p_max_rpm, p_max_tpm, p_max_concurrency,
    p_approval_status, p_expires_at, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) to authenticated;

create or replace function public.course_ai_admin_set_endpoint_status(
  p_endpoint_id text,
  p_approval_status text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_set_endpoint_status(p_endpoint_id, p_approval_status, p_step_up_confirmed, p_reason)
$$;
revoke all on function public.course_ai_admin_set_endpoint_status(text, text, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_endpoint_status(text, text, boolean, text) to authenticated;

create or replace function public.course_ai_admin_set_budget_policy(
  p_period_key text,
  p_global_cap_micro_usd bigint,
  p_student_pool_micro_usd bigint,
  p_shared_pool_micro_usd bigint,
  p_default_account_cap_micro_usd bigint,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_set_budget_policy(
    p_period_key, p_global_cap_micro_usd, p_student_pool_micro_usd,
    p_shared_pool_micro_usd, p_default_account_cap_micro_usd,
    p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) to authenticated;

create or replace function public.course_ai_admin_list_uncertain_attempts(
  p_limit integer default 50
) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_list_uncertain_attempts(p_limit)
$$;
revoke all on function public.course_ai_admin_list_uncertain_attempts(integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_list_uncertain_attempts(integer) to authenticated;

create or replace function public.course_ai_admin_reconcile_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_final_state text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_reconcile_attempt(
    p_attempt_id, p_receipt_id, p_final_state, p_input_tokens, p_output_tokens, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_reconcile_attempt(uuid, text, text, integer, integer, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_reconcile_attempt(uuid, text, text, integer, integer, boolean, text) to authenticated;
