-- PR 4: Server-Side 7-Check GO Readiness Gate (F07), Continuous Post-GO Drift
-- Enforcement (F14 / A03), and Enriched Admin Overview Posture Diagnostics.
--
-- Additive, zero-downtime migration:
--   1. Extends course_ai.release_posture with contract-binding & drift-status columns.
--   2. Allows actor_role = 'system' in course_ai.admin_audit_events for automated drift reverts.
--   3. Adds course_ai.admin_set_release_posture_v2 (+ public SECURITY INVOKER wrapper) enforcing
--      all 7 server-side GO conditions under serialized FOR SHARE/FOR UPDATE locks.
--   4. Hardens legacy 4-arg admin_set_release_posture so production GO cannot bypass v2 gate
--      and demotions clear stale GO attestation/drift metadata.
--   5. Adds service_role-only course_ai.service_check_continuous_go_drift (+ public wrapper)
--      piggybacked inside existing reconcile-ai-ledger (*/15, 0 extra Vercel schedules).
--   6. Upgrades course_ai.admin_overview to expose drift diagnostics and GO attestation status.

-- 1. Extend course_ai.release_posture with contract binding and drift diagnostics.
alter table course_ai.release_posture
  add column if not exists runtime_contract_sha256 text
    check (runtime_contract_sha256 is null or runtime_contract_sha256 ~ '^[0-9a-f]{64}$'),
  add column if not exists go_config_revision_id uuid,
  add column if not exists go_evaluation_run_id uuid,
  add column if not exists go_commercial_hosting_attested boolean not null default false,
  add column if not exists go_kill_switch_drill_attested boolean not null default false,
  add column if not exists go_promoted_at timestamptz,
  add column if not exists last_drift_check_at timestamptz,
  add column if not exists last_drift_status text not null default 'unchecked'
    check (last_drift_status in ('unchecked', 'healthy', 'drifted_reverted', 'drifted_blocked')),
  add column if not exists last_drift_reasons jsonb not null default '[]'::jsonb
    check (jsonb_typeof(last_drift_reasons) = 'array');

-- 2. Permit automated system drift alerts in admin_audit_events.
alter table course_ai.admin_audit_events
  drop constraint if exists admin_audit_events_actor_role_check;
alter table course_ai.admin_audit_events
  add constraint admin_audit_events_actor_role_check
  check (actor_role in ('owner', 'config_editor', 'evaluator', 'observer', 'system'));

-- 3. Shared internal helper evaluating continuous GO eligibility & drift reasons.
create or replace function course_ai.evaluate_go_readiness_reasons(
  p_environment text,
  p_runtime_contract_sha256 text,
  p_require_production_receipts boolean default true,
  p_expected_config_revision_id uuid default null,
  p_expected_contract_sha256 text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_period text := to_char(v_now at time zone 'UTC', 'YYYY-MM');
  v_reasons text[] := array[]::text[];
  v_active course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_pol course_ai.budget_policies;
  v_live_val jsonb;
  v_active_profile text;
  v_ep_ids text[] := array[]::text[];
  v_ep_id text;
  v_ep course_ai.endpoint_approvals;
  v_qr_expires timestamptz;
  v_disabled_controls integer := 0;
  v_uncertain_count integer := 0;
  v_over_reserve_count integer := 0;
  v_review_ok boolean := false;
begin
  -- Check emergency controls
  select count(*)::integer into v_disabled_controls
    from course_ai.emergency_controls
   where control_key in ('global_ai_disabled', 'external_inference_disabled')
     and disabled = true;
  if v_disabled_controls > 0 then
    v_reasons := array_append(v_reasons, 'emergency_controls_disabled');
  end if;

  -- Check active published config, live validation, & review_current
  select * into v_active
    from course_ai.active_configs
   where environment = p_environment;

  if not found or v_active.active_revision_id is null then
    v_reasons := array_append(v_reasons, 'no_active_config_revision');
  else
    select * into v_rev
      from course_ai.config_revisions
     where revision_id = v_active.active_revision_id;
    if not found then
      v_reasons := array_append(v_reasons, 'active_config_revision_missing');
    else
      if v_rev.status <> 'published' or not v_rev.validation_passed then
        v_reasons := array_append(v_reasons, 'active_config_not_published_or_invalid');
      end if;
      v_live_val := course_ai.validate_studio_config_json(v_rev.config_json, true);
      if not coalesce((v_live_val->>'valid')::boolean, false) then
        v_reasons := array_append(v_reasons, 'active_config_live_validation_failed');
      end if;
      v_review_ok := course_ai.review_current(v_rev);
      if not v_review_ok then
        v_reasons := array_append(v_reasons, 'active_config_review_not_current');
      end if;
      if p_expected_config_revision_id is not null
         and v_rev.revision_id <> p_expected_config_revision_id then
        v_reasons := array_append(v_reasons, 'active_config_revision_drifted');
      end if;

      v_active_profile := coalesce(v_rev.config_json->'v83Policy'->>'activeProfile', 'affordable');
      -- Collect all non-null routing endpoints
      foreach v_ep_id in array array[
        nullif(btrim(coalesce(v_rev.config_json->'routing'->>'routineTutorEndpointId', '')), ''),
        nullif(btrim(coalesce(v_rev.config_json->'routing'->>'routineTutorBackupEndpointId', '')), ''),
        nullif(btrim(coalesce(v_rev.config_json->'routing'->>'escalationTutorEndpointId', '')), ''),
        nullif(btrim(coalesce(v_rev.config_json->'routing'->>'escalationTutorBackupEndpointId', '')), '')
      ] loop
        if v_ep_id is not null and not (v_ep_id = any(v_ep_ids)) then
          v_ep_ids := array_append(v_ep_ids, v_ep_id);
        end if;
      end loop;

      if v_active_profile <> 'lean' and coalesce(array_length(v_ep_ids, 1), 0) = 0 then
        v_reasons := array_append(v_reasons, 'no_routing_endpoint_configured');
      end if;

      foreach v_ep_id in array v_ep_ids loop
        select * into v_ep
          from course_ai.endpoint_approvals
         where endpoint_id = v_ep_id;
        if not found then
          v_reasons := array_append(v_reasons, 'endpoint_missing:' || v_ep_id);
        else
          if v_ep.approval_status <> 'approved' or v_ep.expires_at <= v_now then
            v_reasons := array_append(v_reasons, 'endpoint_unapproved_or_expired:' || v_ep_id);
          end if;
          if not v_ep.private_data_approved then
            v_reasons := array_append(v_reasons, 'endpoint_private_data_not_approved:' || v_ep_id);
          end if;
          if not v_ep.zdr_enforced
             or v_ep.allow_data_collection
             or not course_ai.is_strict_zdr_retention_policy(v_ep.retention_policy) then
            v_reasons := array_append(v_reasons, 'endpoint_zdr_invalid:' || v_ep_id);
          end if;
          if v_ep.qualification_receipt_id is not null then
            select qr.expires_at into v_qr_expires
              from course_ai.endpoint_qualification_receipts qr
             where qr.receipt_id = v_ep.qualification_receipt_id;
            if not found or v_qr_expires <= v_now then
              v_reasons := array_append(v_reasons, 'qualification_receipt_expired:' || v_ep_id);
            end if;
          elsif p_require_production_receipts and p_environment = 'production' then
            v_reasons := array_append(v_reasons, 'qualification_receipt_missing:' || v_ep_id);
          end if;
        end if;
      end loop;
    end if;
  end if;

  -- Check active budget policy caps scoped to p_environment
  select * into v_pol
    from course_ai.budget_policies
   where period_key = v_period
     and active = true
     and runtime_environment = p_environment
   limit 1;
  if not found
     or v_pol.global_cap_micro_usd <= 0
     or v_pol.student_pool_micro_usd <= 0
     or v_pol.shared_pool_micro_usd <= 0
     or v_pol.default_account_cap_micro_usd <= 0
     or v_pol.daily_probe_cap_micro_usd <= 0 then
    v_reasons := array_append(v_reasons, 'budget_policy_caps_missing_or_zero');
  end if;

  -- Check ledger health (uncertain holds and over-reserve incidents)
  select count(*)::integer into v_uncertain_count
    from course_ai.ledger_attempts
   where dispatch_state = 'uncertain_quarantined';
  if v_uncertain_count > 0 then
    v_reasons := array_append(v_reasons, 'unresolved_uncertain_attempts');
  end if;

  select count(*)::integer into v_over_reserve_count
    from course_ai.ledger_attempts
   where period_key = v_period
     and dispatch_state = 'settled'
     and (settled_micro_usd > reserved_micro_usd or actual_over_reserve_micro_usd > 0);
  if v_over_reserve_count > 0 then
    v_reasons := array_append(v_reasons, 'over_reserve_incident_detected');
  end if;

  -- Check contract hash drift if expected hash was bound at GO promotion
  if p_expected_contract_sha256 is not null then
    if p_runtime_contract_sha256 is null
       or p_runtime_contract_sha256 !~ '^[0-9a-f]{64}$'
       or p_runtime_contract_sha256 <> p_expected_contract_sha256 then
      v_reasons := array_append(v_reasons, 'runtime_contract_sha256_drifted');
    end if;
  end if;

  return jsonb_build_object(
    'reasons', to_jsonb(v_reasons),
    'activeRevisionId', v_active.active_revision_id,
    'reviewBinding', case
      when v_rev.revision_id is not null and v_rev.evaluated_generation is not null
        then course_ai.review_binding(v_rev, v_rev.evaluated_generation)
      else null
    end
  );
end $$;

revoke all on function course_ai.evaluate_go_readiness_reasons(text, text, boolean, uuid, text)
  from public, anon, authenticated, service_role;

-- 4. Harden legacy 4-arg admin_set_release_posture: preserve NO_GO / CANARY / local GO,
--    require admin_set_release_posture_v2 for production GO promotion, and clear stale GO
--    attestation/drift columns on demotion.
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

  if p_posture = 'GO' and p_environment = 'production' then
    return jsonb_build_object('error', 'go_gate_v2_required');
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
    updated_at = excluded.updated_at,
    runtime_contract_sha256 = case when excluded.posture <> 'GO' then null else course_ai.release_posture.runtime_contract_sha256 end,
    go_config_revision_id = case when excluded.posture <> 'GO' then null else course_ai.release_posture.go_config_revision_id end,
    go_evaluation_run_id = case when excluded.posture <> 'GO' then null else course_ai.release_posture.go_evaluation_run_id end,
    go_commercial_hosting_attested = case when excluded.posture <> 'GO' then false else course_ai.release_posture.go_commercial_hosting_attested end,
    go_kill_switch_drill_attested = case when excluded.posture <> 'GO' then false else course_ai.release_posture.go_kill_switch_drill_attested end,
    go_promoted_at = case when excluded.posture <> 'GO' then null else course_ai.release_posture.go_promoted_at end,
    last_drift_check_at = case when excluded.posture <> 'GO' then null else course_ai.release_posture.last_drift_check_at end,
    last_drift_status = case when excluded.posture <> 'GO' then 'unchecked' else course_ai.release_posture.last_drift_status end,
    last_drift_reasons = case when excluded.posture <> 'GO' then '[]'::jsonb else course_ai.release_posture.last_drift_reasons end;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'release_posture.update', 'release_posture', p_environment,
    p_environment, v_reason,
    jsonb_build_object('previousPosture', coalesce(v_prev, 'NO_GO'), 'posture', p_posture)
  );

  return jsonb_build_object('environment', p_environment, 'posture', p_posture);
end $$;

revoke all on function course_ai.admin_set_release_posture(text, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_release_posture(text, text, boolean, text) to authenticated;

-- 5. Additive F07 / F14 7-check GO gate RPC: course_ai.admin_set_release_posture_v2.
create or replace function course_ai.admin_set_release_posture_v2(
  p_environment text,
  p_posture text,
  p_step_up_confirmed boolean,
  p_reason text,
  p_runtime_contract_sha256 text default null,
  p_evaluation_run_id uuid default null,
  p_commercial_hosting_attested boolean default false,
  p_kill_switch_drill_attested boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2000ms'
as $$
declare
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_prev text;
  v_now timestamptz := clock_timestamp();
  v_period text := to_char(v_now at time zone 'UTC', 'YYYY-MM');
  v_reason text := btrim(coalesce(p_reason, ''));
  v_owner_still_active boolean := false;
  v_locked_active_rev_id uuid;
  v_locked_cfg jsonb;
  v_eval jsonb;
  v_failures text[] := array[]::text[];
  v_active_rev_id uuid;
  v_review_binding text;
  v_eval_exists boolean := false;
begin
  if course_ai.admin_actor_role('ai.config.read') is null then
    return null;
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_posture is null or p_posture not in ('NO_GO', 'CANARY', 'GO')
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]'
     or (p_runtime_contract_sha256 is not null and p_runtime_contract_sha256 !~ '^[0-9a-f]{64}$') then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Permission & MFA gate
  if p_posture = 'NO_GO' then
    v_actor := course_ai.admin_actor_role('ai.emergency.disable');
    if v_actor is null then
      return jsonb_build_object('error', 'forbidden');
    end if;
  elsif p_posture = 'CANARY' then
    v_actor := course_ai.admin_actor_role('ai.config.publish');
    if v_actor is null then
      return jsonb_build_object('error', 'forbidden');
    end if;
    if not course_ai.step_up_verified(p_step_up_confirmed) then
      return jsonb_build_object('error', 'step_up_required');
    end if;
  else
    -- GO requires owner + live MFA (Check 1 of 7)
    v_actor := course_ai.admin_actor_role('ai.config.publish');
    if v_actor is null or (v_actor->>'role') <> 'owner' then
      return jsonb_build_object('error', 'forbidden');
    end if;
    if not course_ai.step_up_verified(p_step_up_confirmed) then
      return jsonb_build_object('error', 'step_up_required');
    end if;
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  -- Lock posture row first, then acquire deterministic FOR SHARE locks on all GO-gate
  -- dependencies (admin_roles, active_configs, config_revisions, emergency_controls,
  -- budget_policies, endpoint_approvals) so no concurrent mutation can slip past READ COMMITTED.
  select rp.posture into v_prev
    from course_ai.release_posture rp
   where rp.environment = p_environment
     for update;

  if p_posture = 'GO' then
    select exists (
      select 1
        from course_ai.admin_roles ar
       where ar.user_id = v_uid
         and ar.role = 'owner'
         and ar.active = true
         and ar.revoked_at is null
         for share
    ) into v_owner_still_active;
    if not v_owner_still_active then
      return jsonb_build_object('error', 'forbidden');
    end if;

    select ac.active_revision_id into v_locked_active_rev_id
      from course_ai.active_configs ac
     where ac.environment = p_environment
       for share;

    if v_locked_active_rev_id is not null then
      select cr.config_json into v_locked_cfg
        from course_ai.config_revisions cr
       where cr.revision_id = v_locked_active_rev_id
         for share;
    end if;

    perform 1
      from course_ai.emergency_controls ec
     where ec.control_key in ('global_ai_disabled', 'external_inference_disabled')
     order by ec.control_key
       for share;

    perform 1
      from course_ai.budget_policies bp
     where bp.period_key = v_period
       and bp.active = true
       and bp.runtime_environment = p_environment
       for share;

    if v_locked_cfg is not null then
      perform 1
        from course_ai.endpoint_approvals ep
       where ep.endpoint_id in (
         nullif(btrim(coalesce(v_locked_cfg->'routing'->>'routineTutorEndpointId', '')), ''),
         nullif(btrim(coalesce(v_locked_cfg->'routing'->>'routineTutorBackupEndpointId', '')), ''),
         nullif(btrim(coalesce(v_locked_cfg->'routing'->>'escalationTutorEndpointId', '')), ''),
         nullif(btrim(coalesce(v_locked_cfg->'routing'->>'escalationTutorBackupEndpointId', '')), '')
       )
       order by ep.endpoint_id
         for share;
    end if;

    v_eval := course_ai.evaluate_go_readiness_reasons(
      p_environment,
      p_runtime_contract_sha256,
      true,
      null,
      null
    );
    select coalesce(array_agg(x), array[]::text[]) into v_failures
      from jsonb_array_elements_text(v_eval->'reasons') as x;

    v_active_rev_id := nullif(v_eval->>'activeRevisionId', '')::uuid;
    v_review_binding := v_eval->>'reviewBinding';

    -- Check 6: runtime contract hash + kill-switch drill + passing bound evaluation run
    if p_runtime_contract_sha256 is null then
      v_failures := array_append(v_failures, 'runtime_contract_sha256_required');
    end if;
    if not coalesce(p_kill_switch_drill_attested, false) then
      v_failures := array_append(v_failures, 'kill_switch_drill_not_attested');
    end if;
    if p_evaluation_run_id is null or v_active_rev_id is null or v_review_binding is null then
      v_failures := array_append(v_failures, 'passing_evaluation_run_required');
    else
      select exists (
        select 1
          from course_ai.evaluation_runs er
         where er.evaluation_run_id = p_evaluation_run_id
           and er.revision_id = v_active_rev_id
           and er.environment = p_environment
           and er.review_binding = v_review_binding
           and er.passed = true
      ) into v_eval_exists;
      if not v_eval_exists then
        v_failures := array_append(v_failures, 'evaluation_run_not_passing_or_unbound');
      end if;
    end if;

    -- Check 7: commercial hosting attestation (mandatory in production)
    if p_environment = 'production' and not coalesce(p_commercial_hosting_attested, false) then
      v_failures := array_append(v_failures, 'commercial_hosting_attestation_required');
    end if;

    if coalesce(array_length(v_failures, 1), 0) > 0 then
      return jsonb_build_object(
        'error', 'go_gate_failed',
        'failures', to_jsonb(v_failures)
      );
    end if;
  end if;

  insert into course_ai.release_posture (
    environment, posture, reason, updated_by, updated_at,
    runtime_contract_sha256, go_config_revision_id, go_evaluation_run_id,
    go_commercial_hosting_attested, go_kill_switch_drill_attested,
    go_promoted_at, last_drift_check_at, last_drift_status, last_drift_reasons
  ) values (
    p_environment,
    p_posture,
    v_reason,
    v_uid::text,
    v_now,
    case when p_posture = 'GO' then p_runtime_contract_sha256 else null end,
    case when p_posture = 'GO' then v_active_rev_id else null end,
    case when p_posture = 'GO' then p_evaluation_run_id else null end,
    case when p_posture = 'GO' then coalesce(p_commercial_hosting_attested, false) else false end,
    case when p_posture = 'GO' then coalesce(p_kill_switch_drill_attested, false) else false end,
    case when p_posture = 'GO' then v_now else null end,
    case when p_posture = 'GO' then v_now else null end,
    case when p_posture = 'GO' then 'healthy' else 'unchecked' end,
    '[]'::jsonb
  )
  on conflict (environment) do update set
    posture = excluded.posture,
    reason = excluded.reason,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at,
    runtime_contract_sha256 = excluded.runtime_contract_sha256,
    go_config_revision_id = excluded.go_config_revision_id,
    go_evaluation_run_id = excluded.go_evaluation_run_id,
    go_commercial_hosting_attested = excluded.go_commercial_hosting_attested,
    go_kill_switch_drill_attested = excluded.go_kill_switch_drill_attested,
    go_promoted_at = excluded.go_promoted_at,
    last_drift_check_at = excluded.last_drift_check_at,
    last_drift_status = excluded.last_drift_status,
    last_drift_reasons = excluded.last_drift_reasons;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'release_posture.update', 'release_posture', p_environment,
    p_environment, v_reason,
    jsonb_build_object(
      'previousPosture', coalesce(v_prev, 'NO_GO'),
      'posture', p_posture,
      'runtimeContractSha256', case when p_posture = 'GO' then p_runtime_contract_sha256 else null end,
      'evaluationRunId', case when p_posture = 'GO' then p_evaluation_run_id else null end,
      'commercialHostingAttested', case when p_posture = 'GO' then coalesce(p_commercial_hosting_attested, false) else false end,
      'killSwitchDrillAttested', case when p_posture = 'GO' then coalesce(p_kill_switch_drill_attested, false) else false end
    )
  );

  return jsonb_build_object(
    'environment', p_environment,
    'posture', p_posture,
    'runtimeContractSha256', case when p_posture = 'GO' then p_runtime_contract_sha256 else null end,
    'goPromotedAt', case when p_posture = 'GO' then to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') else null end
  );
end $$;

revoke all on function course_ai.admin_set_release_posture_v2(text, text, boolean, text, text, uuid, boolean, boolean)
  from public, anon, service_role;
grant execute on function course_ai.admin_set_release_posture_v2(text, text, boolean, text, text, uuid, boolean, boolean)
  to authenticated;

create or replace function public.course_ai_admin_set_release_posture_v2(
  p_environment text,
  p_posture text,
  p_step_up_confirmed boolean,
  p_reason text,
  p_runtime_contract_sha256 text default null,
  p_evaluation_run_id uuid default null,
  p_commercial_hosting_attested boolean default false,
  p_kill_switch_drill_attested boolean default false
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_set_release_posture_v2(
    p_environment, p_posture, p_step_up_confirmed, p_reason,
    p_runtime_contract_sha256, p_evaluation_run_id,
    p_commercial_hosting_attested, p_kill_switch_drill_attested
  );
$$;

revoke all on function public.course_ai_admin_set_release_posture_v2(text, text, boolean, text, text, uuid, boolean, boolean)
  from public, anon, service_role;
grant execute on function public.course_ai_admin_set_release_posture_v2(text, text, boolean, text, text, uuid, boolean, boolean)
  to authenticated;

-- 6. SERVICE_ROLE ONLY: Continuous post-GO drift check (F14 / A03) piggybacked inside reconcile-ai-ledger (*/15).
create or replace function course_ai.service_check_continuous_go_drift(
  p_environment text,
  p_runtime_contract_sha256 text
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2000ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_rp course_ai.release_posture;
  v_eval jsonb;
  v_reasons text[] := array[]::text[];
  v_has_drift boolean := false;
  v_reverted boolean := false;
  v_status text := 'healthy';
begin
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_runtime_contract_sha256 is null or p_runtime_contract_sha256 !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_rp
    from course_ai.release_posture
   where environment = p_environment
     for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;

  v_eval := course_ai.evaluate_go_readiness_reasons(
    p_environment,
    p_runtime_contract_sha256,
    p_environment = 'production',
    case when v_rp.posture = 'GO' then v_rp.go_config_revision_id else null end,
    case when v_rp.posture = 'GO' then v_rp.runtime_contract_sha256 else null end
  );
  select coalesce(array_agg(x), array[]::text[]) into v_reasons
    from jsonb_array_elements_text(v_eval->'reasons') as x;

  v_has_drift := coalesce(array_length(v_reasons, 1), 0) > 0;

  if v_has_drift and v_rp.posture = 'GO' then
    v_reverted := true;
    v_status := 'drifted_reverted';

    update course_ai.release_posture
       set posture = 'CANARY',
           reason = 'Automatic F14 drift revert: ' || left(array_to_string(v_reasons, ', '), 440),
           updated_by = 'system-drift-guard',
           updated_at = v_now,
           last_drift_check_at = v_now,
           last_drift_status = v_status,
           last_drift_reasons = to_jsonb(v_reasons)
     where environment = p_environment;

    perform course_ai.append_admin_audit(
      '00000000-0000-0000-0000-000000000000'::uuid,
      'system',
      'release_posture.drift_revert',
      'release_posture',
      p_environment,
      p_environment,
      'Automatic continuous GO drift revert: ' || left(array_to_string(v_reasons, ', '), 420),
      jsonb_build_object(
        'previousPosture', 'GO',
        'posture', 'CANARY',
        'driftReasons', to_jsonb(v_reasons),
        'observedContractSha256', p_runtime_contract_sha256
      )
    );
  else
    v_status := case when v_has_drift then 'drifted_blocked' else 'healthy' end;

    update course_ai.release_posture
       set last_drift_check_at = v_now,
           last_drift_status = v_status,
           last_drift_reasons = to_jsonb(v_reasons)
     where environment = p_environment;
  end if;

  return jsonb_build_object(
    'environment', p_environment,
    'posture', case when v_reverted then 'CANARY' else v_rp.posture end,
    'reverted', v_reverted,
    'driftStatus', v_status,
    'driftReasons', to_jsonb(v_reasons),
    'checkedAtUtc', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end $$;

revoke all on function course_ai.service_check_continuous_go_drift(text, text)
  from public, anon, authenticated;
grant execute on function course_ai.service_check_continuous_go_drift(text, text)
  to service_role;

create or replace function public.course_ai_service_check_continuous_go_drift(
  p_environment text,
  p_runtime_contract_sha256 text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.service_check_continuous_go_drift(p_environment, p_runtime_contract_sha256);
$$;

revoke all on function public.course_ai_service_check_continuous_go_drift(text, text)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_check_continuous_go_drift(text, text)
  to service_role;

-- 7. Upgrade course_ai.admin_overview to surface F07/F14 posture attestation & drift status.
create or replace function course_ai.admin_overview(p_environment text default 'local') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_can_read_account_audit boolean := course_ai.admin_actor_role('ai.usage.account.read') is not null;
  v_now timestamptz := statement_timestamp();
  v_day_start timestamptz := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  v_period text := to_char(v_now at time zone 'UTC', 'YYYY-MM');
  v_active jsonb;
  v_controls jsonb;
  v_endpoints jsonb;
  v_budget jsonb;
  v_audit jsonb;
  v_posture jsonb;
  v_canaries jsonb := null;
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
    'reviewCurrent', case when r.revision_id is not null then course_ai.review_current(r) else false end,
    'updatedAt', a.updated_at
  ) into v_active
    from course_ai.active_configs a
    left join course_ai.config_revisions r on r.revision_id = a.active_revision_id
   where a.environment = p_environment;

  select jsonb_build_object(
    'environment', rp.environment,
    'posture', rp.posture,
    'reason', rp.reason,
    'updatedAt', rp.updated_at,
    'runtimeContractSha256', rp.runtime_contract_sha256,
    'goConfigRevisionId', rp.go_config_revision_id,
    'goEvaluationRunId', rp.go_evaluation_run_id,
    'goCommercialHostingAttested', rp.go_commercial_hosting_attested,
    'goKillSwitchDrillAttested', rp.go_kill_switch_drill_attested,
    'goPromotedAt', rp.go_promoted_at,
    'lastDriftCheckAt', rp.last_drift_check_at,
    'lastDriftStatus', rp.last_drift_status,
    'lastDriftReasons', rp.last_drift_reasons
  ) into v_posture
    from course_ai.release_posture rp
   where rp.environment = p_environment;

  if v_can_read_account_audit then
    select coalesce(jsonb_agg(jsonb_build_object(
      'userId', ca.user_id,
      'reason', ca.reason,
      'grantedAt', ca.granted_at,
      'expiresAt', ca.expires_at
    ) order by ca.granted_at desc), '[]'::jsonb) into v_canaries
      from course_ai.canary_allowlist ca
     where ca.environment = p_environment;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'controlKey', control_key,
    'disabled', disabled,
    'reason', reason,
    'updatedAt', updated_at
  ) order by control_key), '[]'::jsonb) into v_controls
    from course_ai.emergency_controls;

  select coalesce(jsonb_agg(jsonb_build_object(
    'endpointId', e.endpoint_id,
    'provider', e.provider,
    'exactEndpointSlug', e.exact_endpoint_slug,
    'safetyRetention', e.safety_retention,
    'modelRevision', e.model_revision,
    'modality', e.modality,
    'capabilityClass', e.capability_class,
    'region', e.region,
    'retentionPolicy', e.retention_policy,
    'privateDataApproved', e.private_data_approved,
    'maxRpm', e.max_rpm,
    'maxTpm', e.max_tpm,
    'maxConcurrency', e.max_concurrency,
    'capabilityProfile', e.capability_profile,
    'qualificationReceiptId', e.qualification_receipt_id,
    'qualificationExpiresAt', qr.expires_at,
    'approvalStatus', case
      when e.approval_status = 'approved' and e.expires_at <= v_now then 'approval_expired'
      else e.approval_status
    end,
    'inputNanoUsdPerToken', e.input_nano_usd_per_token,
    'outputNanoUsdPerToken', e.output_nano_usd_per_token,
    'expiresAt', e.expires_at
  ) order by e.endpoint_id), '[]'::jsonb) into v_endpoints
    from course_ai.endpoint_approvals e
    left join course_ai.endpoint_qualification_receipts qr on qr.receipt_id = e.qualification_receipt_id;

  select jsonb_build_object(
    'periodKeyUtc', v_period,
    'policyConfigured', exists(select 1 from course_ai.budget_policies where period_key = v_period and active),
    'globalCapMicroUsd', coalesce((select global_cap_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'studentPoolMicroUsd', coalesce((select student_pool_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'sharedPoolMicroUsd', coalesce((select shared_pool_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'defaultAccountCapMicroUsd', coalesce((select default_account_cap_micro_usd from course_ai.budget_policies where period_key = v_period and active), 0),
    'dailyProbeCapMicroUsd', coalesce((select daily_probe_cap_micro_usd from course_ai.budget_policies where period_key = v_period and active), 250000),
    'probeSpentTodayMicroUsd', coalesce((
      select sum(
        case
          when dispatch_state = 'settled' then settled_micro_usd
          when dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then reserved_micro_usd
          else 0::bigint
        end
      )::bigint
      from course_ai.ledger_attempts
      where accounting_scope = 'admin_probe'
        and (created_at >= v_day_start or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
    ), 0),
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
    'fetchedAtUtc', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'activeConfig', v_active,
    'releasePosture', v_posture,
    'canaryAllowlist', v_canaries,
    'emergencyControls', v_controls,
    'endpoints', v_endpoints,
    'budget', v_budget,
    'recentAudit', v_audit
  );
end $$;

revoke all on function course_ai.admin_overview(text) from public, anon, service_role;
grant execute on function course_ai.admin_overview(text) to authenticated;
