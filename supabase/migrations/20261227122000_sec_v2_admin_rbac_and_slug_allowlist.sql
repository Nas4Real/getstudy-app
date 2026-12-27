-- Security Remediation v2.0 — Stage 3:
-- 1. Enforce owner-only per-account/user audit filtering inside Postgres course_ai.admin_overview (#5)
--    so direct PostgREST callers without ai.usage.account.read cannot read student/staff audit rows.
-- 2. Align SQL forbidden-model-revision allowlist in admin_upsert_endpoint and admin_set_endpoint_status
--    with TypeScript studio/router/gateway regexes (blocking :batch, :tee, and whitespace; #30).
-- 3. Reject ASCII control characters in admin audit reasons at DB layer (#31, #32).

create or replace function course_ai.admin_overview(p_environment text default 'local') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_can_read_account_audit boolean := course_ai.admin_actor_role('ai.usage.account.read') is not null;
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
      where v_can_read_account_audit
         or target_type not in ('account', 'account_quota', 'user')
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

  -- Canonical forbidden OpenRouter routing/execution modifier allowlist (#30: includes :batch, :tee, whitespace).
  if v_model ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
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
