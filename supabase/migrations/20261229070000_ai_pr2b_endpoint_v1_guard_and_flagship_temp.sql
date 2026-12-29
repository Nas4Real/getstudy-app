-- PR 2B Security Hardening Patch:
-- 1. Close 2-step draft->approved unverified exact_endpoint_slug/safety_retention promotion gap
--    in `course_ai.admin_upsert_endpoint` (v1), matching `admin_upsert_endpoint_v2` and
--    `admin_set_endpoint_status`.
-- 2. Correct baseline `temperatureSupported` seed on unqualified flagship endpoints
--    (`openrouter-claude-sonnet-5-6-google` and `openrouter-gpt-5-4-openai`) to `false`,
--    preserving exact OpenRouter strict-ZDR parity (they omit `temperature`).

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
  v_existing course_ai.endpoint_approvals;
  v_has_existing boolean := false;
  v_security_changed boolean := false;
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

  select * into v_existing from course_ai.endpoint_approvals where endpoint_id = v_id for update;
  v_has_existing := found;

  if v_has_existing then
    v_security_changed :=
      v_existing.provider is distinct from v_provider
      or v_existing.model_revision is distinct from v_model
      or v_existing.modality is distinct from p_modality
      or v_existing.capability_class is distinct from p_capability_class
      or v_existing.region is distinct from v_region
      or v_existing.retention_policy is distinct from v_retention
      or v_existing.private_data_approved is distinct from p_private_data_approved
      or v_existing.input_nano_usd_per_token is distinct from p_input_nano_usd_per_token
      or v_existing.output_nano_usd_per_token is distinct from p_output_nano_usd_per_token;

    -- Close 2-step draft->approved bypass across v2-draft + v1-approve calls.
    if p_approval_status = 'approved'
       and not v_security_changed
       and v_existing.approval_status <> 'approved'
       and v_existing.qualification_receipt_id is null
       and v_existing.capability_profile is null
       and (v_existing.exact_endpoint_slug is not null or v_existing.safety_retention is not null) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_required_for_exact_slug'));
    end if;
  end if;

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
        exact_endpoint_slug = case when v_security_changed then null else course_ai.endpoint_approvals.exact_endpoint_slug end,
        safety_retention = case when v_security_changed then null else course_ai.endpoint_approvals.safety_retention end,
        capability_profile = case when v_security_changed then null else course_ai.endpoint_approvals.capability_profile end,
        qualification_receipt_id = case when v_security_changed then null else course_ai.endpoint_approvals.qualification_receipt_id end,
        updated_at = statement_timestamp();

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.upsert', 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object(
      'provider', v_provider,
      'modelRevision', v_model,
      'capabilityClass', p_capability_class,
      'approvalStatus', p_approval_status,
      'privateDataApproved', p_private_data_approved,
      'qualificationInvalidated', v_security_changed
    )
  );

  return jsonb_build_object(
    'endpointId', v_id,
    'approvalStatus', p_approval_status,
    'privateDataApproved', p_private_data_approved,
    'expiresAt', p_expires_at,
    'qualificationInvalidated', v_security_changed
  );
end $$;

revoke all on function course_ai.admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_upsert_endpoint(text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text) to authenticated;

-- Fix baseline flagship temperatureSupported seed (`false`, matching OpenRouter strict ZDR) without disturbing active revisions.
do $fix_temp$
declare
  v_rev_ids uuid[];
begin
  lock table course_ai.active_configs, course_ai.config_revisions, course_ai.endpoint_approvals
    in share row exclusive mode;

  select coalesce(array_agg(r.revision_id), array[]::uuid[])
    into v_rev_ids
    from course_ai.config_revisions r
    join course_ai.active_configs a on a.active_revision_id = r.revision_id
   where course_ai.review_current(r) is true;

  update course_ai.endpoint_approvals
     set capability_profile = jsonb_set(capability_profile, '{temperatureSupported}', 'false'::jsonb)
   where endpoint_id in ('openrouter-claude-sonnet-5-6-google', 'openrouter-gpt-5-4-openai')
     and qualification_receipt_id is null
     and capability_profile is not null
     and (capability_profile->>'temperatureSupported')::boolean is true;

  update course_ai.config_revisions r
     set evaluated_binding = course_ai.review_binding(r, r.evaluated_generation)
   where r.revision_id = any(v_rev_ids);
end $fix_temp$;
