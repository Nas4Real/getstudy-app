-- Additive, disabled by default. There is no provider transport in this migration.
-- Grant no client a path to mint evaluation evidence or select the runtime environment.
alter table course_ai.config_revisions
  add column evaluated_binding text check (evaluated_binding ~ '^[a-f0-9]{64}$'),
  add column passing_report_sha256 text check (passing_report_sha256 ~ '^[a-f0-9]{64}$'),
  add column evaluated_generation bigint check (evaluated_generation >= 0);

alter table course_ai.endpoint_approvals add column private_data_approved boolean not null default false;
alter table course_ai.budget_policies
  add column runtime_environment text references course_ai.active_configs(environment),
  add column account_rpm integer not null default 0 check (account_rpm >= 0),
  add column account_tpm integer not null default 0 check (account_tpm >= 0),
  add column account_concurrency integer not null default 0 check (account_concurrency >= 0),
  add column provider_rpm integer not null default 0 check (provider_rpm >= 0),
  add column provider_tpm integer not null default 0 check (provider_tpm >= 0),
  add column provider_concurrency integer not null default 0 check (provider_concurrency >= 0),
  add column global_rpm integer not null default 0 check (global_rpm >= 0),
  add column global_tpm integer not null default 0 check (global_tpm >= 0),
  add column global_concurrency integer not null default 0 check (global_concurrency >= 0);
alter table course_ai.ledger_attempts
  add column dispatch_binding text,
  add column provider_at_reserve text,
  add column dispatched_at timestamptz;
create index course_ai_recent_sends on course_ai.ledger_attempts ((greatest(created_at, dispatched_at)));
create index course_ai_pending_costs on course_ai.ledger_attempts (period_key, user_id)
  where dispatch_state in ('reserved','sending','uncertain_quarantined');

-- Only a trusted offline evaluator can attach a passing report to the private revision row.
-- Recompute from live policy on validate, publish, rollback and dispatch. No secrets in this digest.
create function course_ai.review_binding(r course_ai.config_revisions, base_generation bigint)
returns text language sql stable strict set search_path = '' set timezone = 'UTC' as $$
  select encode(sha256(convert_to(jsonb_build_array(
    'studio-review-v1', r.environment, r.revision_id, r.draft_revision, r.config_json, base_generation,
    (select jsonb_agg(to_jsonb(e) order by e.endpoint_id) from course_ai.endpoint_approvals e
      where e.endpoint_id in (r.config_json #>> '{routing,routineTutorEndpointId}',
                              r.config_json #>> '{routing,routineTutorBackupEndpointId}'))
  )::text, 'UTF8')), 'hex')
$$;
revoke all on function course_ai.review_binding(course_ai.config_revisions,bigint) from public,anon,authenticated,service_role;

create function course_ai.review_current(r course_ai.config_revisions)
returns boolean language sql stable set search_path = '' as $$
  select r.passing_report_sha256 is not null and r.evaluated_binding is not null
     and r.config_sha256 = encode(sha256(convert_to(r.config_json::text,'UTF8')), 'hex')
     and r.evaluated_binding = course_ai.review_binding(r,r.evaluated_generation)
$$;
revoke all on function course_ai.review_current(course_ai.config_revisions) from public,anon,authenticated,service_role;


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

create or replace function course_ai.admin_validate_draft(p_revision_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.edit');
  v_uid uuid;
  v_role text;
  v_rev course_ai.config_revisions;
  v_check jsonb;
  v_ok boolean;
begin
  if v_actor is null then
    return null;
  end if;
  if p_revision_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_rev.status not in ('draft', 'validated') then
    return jsonb_build_object('error', 'immutable_revision');
  end if;

  v_check := course_ai.validate_studio_config_json(v_rev.config_json, true);
  v_ok := (v_check->>'valid')::boolean;
  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  update course_ai.config_revisions
     set status = case when v_ok then 'validated' else 'draft' end,
         validation_passed = v_ok,
         validation_errors = v_check->'errors',
         updated_by = v_uid,
         updated_at = statement_timestamp()
   where revision_id = v_rev.revision_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'config.draft.validate', 'config_revision', v_rev.revision_id::text,
    v_rev.environment, case when v_ok then 'Validation passed' else 'Validation failed' end,
    jsonb_build_object('valid', v_ok, 'errorCount', jsonb_array_length(v_check->'errors'))
  );

  return jsonb_build_object(
    'revisionId', v_rev.revision_id,
    'draftRevision', v_rev.draft_revision,
    'configSha256', v_rev.config_sha256,
    'reviewBinding', course_ai.review_binding(v_rev, (select generation from course_ai.active_configs where environment = v_rev.environment)),
    'valid', v_ok,
    'status', case when v_ok then 'validated' else 'draft' end,
    'errors', v_check->'errors'
  );
end $$;

create or replace function course_ai.admin_publish_revision(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_step_up_confirmed boolean,
  p_reason text,
  p_expected_binding text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.publish');
  v_uid uuid;
  v_role text;
  v_rev course_ai.config_revisions;
  v_active course_ai.active_configs;
  v_check jsonb;
  v_env text;
begin
  if v_actor is null then
    return null;
  end if;
  if p_revision_id is null or p_expected_generation is null or p_expected_generation < 0
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  -- Canonical lock order shared with rollback/create: active_configs (environment) -> config_revisions.
  select environment into v_env from course_ai.config_revisions where revision_id = p_revision_id;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  select * into v_active from course_ai.active_configs where environment = v_env for update;

  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id for update;
  if not found or v_rev.environment <> v_env then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_rev.status <> 'validated' or not v_rev.validation_passed then
    return jsonb_build_object('error', 'validation_required');
  end if;
  if v_active.generation is distinct from p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  -- Re-verify live endpoint approvals right at publish time (ADM-03).
  perform 1 from course_ai.admin_roles
    where user_id = (v_actor->>'userId')::uuid and active and revoked_at is null and role='owner' for share;
  if not found or course_ai.admin_actor_role('ai.config.publish') is null then return null; end if;
  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_rev.config_json #>> '{routing,routineTutorEndpointId}',
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}') order by endpoint_id for share;
  v_check := course_ai.validate_studio_config_json(v_rev.config_json, true);
  if not (v_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_check->'errors');
  end if;

  if course_ai.review_current(v_rev) is not true
     or v_rev.evaluated_generation is distinct from v_active.generation
     or p_expected_binding is distinct from v_rev.evaluated_binding then
    return jsonb_build_object('error', 'review_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  if v_active.active_revision_id is not null then
    update course_ai.config_revisions
       set status = 'superseded', updated_at = statement_timestamp()
     where revision_id = v_active.active_revision_id;
  end if;

  update course_ai.config_revisions
     set status = 'published',
         published_by = v_uid,
         published_at = statement_timestamp(),
         updated_by = v_uid,
         updated_at = statement_timestamp()
   where revision_id = v_rev.revision_id;

  update course_ai.active_configs
     set generation = v_active.generation + 1,
         active_revision_id = v_rev.revision_id,
         updated_by = v_uid,
         updated_at = statement_timestamp()
   where environment = v_rev.environment;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'config.release.publish', 'active_config', v_rev.environment,
    v_rev.environment, btrim(p_reason),
    jsonb_build_object(
      'revisionId', v_rev.revision_id,
      'versionNumber', v_rev.version_number,
      'reviewBinding', v_rev.evaluated_binding,
      'passingReportSha256', v_rev.passing_report_sha256,
      'previousRevisionId', v_active.active_revision_id,
      'generation', v_active.generation + 1
    )
  );

  return jsonb_build_object(
    'environment', v_rev.environment,
    'activeRevisionId', v_rev.revision_id,
    'versionNumber', v_rev.version_number,
    'generation', v_active.generation + 1
  );
end $$;

revoke all on function course_ai.admin_publish_revision(uuid,bigint,boolean,text,text) from public,anon,service_role;
grant execute on function course_ai.admin_publish_revision(uuid,bigint,boolean,text,text) to authenticated;

-- Legacy calls cannot approve an unpinned revision.
create or replace function course_ai.admin_publish_revision(
  p_revision_id uuid, p_expected_generation bigint, p_step_up_confirmed boolean, p_reason text
) returns jsonb language sql security invoker set search_path = '' as $$
  select course_ai.admin_publish_revision($1,$2,$3,$4,null)
$$;

create or replace function course_ai.admin_rollback_config(
  p_environment text,
  p_target_revision_id uuid,
  p_expected_generation bigint,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.publish');
  v_uid uuid;
  v_role text;
  v_target course_ai.config_revisions;
  v_active course_ai.active_configs;
  v_check jsonb;
begin
  if v_actor is null then
    return null;
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_target_revision_id is null or p_expected_generation is null or p_expected_generation < 0
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  select * into v_active from course_ai.active_configs where environment = p_environment for update;
  if v_active.generation is distinct from p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  select * into v_target from course_ai.config_revisions where revision_id = p_target_revision_id for update;
  if not found or v_target.environment <> p_environment then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_target.status <> 'superseded' or v_target.published_at is null then
    return jsonb_build_object('error', 'invalid_rollback_target');
  end if;

  -- Rollback MUST still satisfy CURRENT endpoint approvals and policy (never restores revoked endpoints or resets budgets).
  perform 1 from course_ai.admin_roles
    where user_id = (v_actor->>'userId')::uuid and active and revoked_at is null and role='owner' for share;
  if not found or course_ai.admin_actor_role('ai.config.publish') is null then return null; end if;
  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_target.config_json #>> '{routing,routineTutorEndpointId}',
    v_target.config_json #>> '{routing,routineTutorBackupEndpointId}') order by endpoint_id for share;
  v_check := course_ai.validate_studio_config_json(v_target.config_json, true);
  if course_ai.review_current(v_target) is not true or (v_check->>'valid')::boolean is not true then
    return jsonb_build_object('error', 'rollback_ineligible_under_current_policy', 'errors', v_check->'errors');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  if v_active.active_revision_id is not null then
    update course_ai.config_revisions
       set status = 'superseded', updated_at = statement_timestamp()
     where revision_id = v_active.active_revision_id;
  end if;

  update course_ai.config_revisions
     set status = 'published', updated_by = v_uid, updated_at = statement_timestamp()
   where revision_id = v_target.revision_id;

  update course_ai.active_configs
     set generation = v_active.generation + 1,
         active_revision_id = v_target.revision_id,
         updated_by = v_uid,
         updated_at = statement_timestamp()
   where environment = p_environment;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'config.release.rollback', 'active_config', p_environment,
    p_environment, btrim(p_reason),
    jsonb_build_object(
      'targetRevisionId', v_target.revision_id,
      'previousRevisionId', v_active.active_revision_id,
      'generation', v_active.generation + 1
    )
  );

  return jsonb_build_object(
    'environment', p_environment,
    'activeRevisionId', v_target.revision_id,
    'versionNumber', v_target.version_number,
    'generation', v_active.generation + 1
  );
end $$;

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

create or replace function course_ai.current_exposure_micro_usd(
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
  where (period_key = p_period_key or dispatch_state in ('reserved','sending','uncertain_quarantined'))
    and (p_user_id is null or user_id = p_user_id)
    and (p_quota_group is null or quota_group = p_quota_group)
$$;

-- One scan over recent attempts plus outstanding work. The current claim replaces
-- its own reservation, never adding a second request. Include late dispatches.
create function course_ai.rate_denial(
  ep course_ai.endpoint_approvals, pol course_ai.budget_policies,
  who uuid, tokens bigint, claiming uuid
) returns text language sql stable set search_path = '' as $$
  with usage as (
    select dimension, count(*) filter(where occupied) slots,
           count(*) filter(where recent) rpm, coalesce(sum(cost) filter(where recent),0) tpm
    from (
      select a.*, a.dispatch_state in ('reserved','sending','uncertain_quarantined') occupied,
        greatest(a.created_at,a.dispatched_at) > statement_timestamp() - interval '60 seconds' recent,
        greatest(a.est_input_tokens::bigint + a.est_output_tokens,a.input_tokens::bigint + a.output_tokens) cost
      from course_ai.ledger_attempts a
      where a.attempt_id is distinct from claiming and a.dispatch_state <> 'released'
        and (greatest(a.created_at,a.dispatched_at) > statement_timestamp() - interval '60 seconds'
             or a.dispatch_state in ('reserved','sending','uncertain_quarantined'))
    ) pending
    cross join lateral (values
      (1,endpoint_id=ep.endpoint_id),(2,user_id=who),
      (3,provider_at_reserve is null or provider_at_reserve=ep.provider),(4,true)
    ) scope(dimension,applies)
    where applies group by dimension
  )
  select case when coalesce(slots,0) >= concurrency_cap then 'concurrency_limit_reached'
              when coalesce(rpm,0) >= rpm_cap then 'rpm_limit_reached'
              else 'tpm_limit_reached' end
    from (values
      (1,ep.max_concurrency,ep.max_rpm,ep.max_tpm),
      (2,pol.account_concurrency,pol.account_rpm,pol.account_tpm),
      (3,pol.provider_concurrency,pol.provider_rpm,pol.provider_tpm),
      (4,pol.global_concurrency,pol.global_rpm,pol.global_tpm)
    ) caps(dimension,concurrency_cap,rpm_cap,tpm_cap) left join usage using(dimension)
    where coalesce(slots,0) >= concurrency_cap or coalesce(rpm,0) >= rpm_cap or coalesce(tpm,0)+tokens > tpm_cap
    order by dimension limit 1
$$;
revoke all on function course_ai.rate_denial(course_ai.endpoint_approvals,course_ai.budget_policies,uuid,bigint,uuid)
  from public,anon,authenticated,service_role;

-- Same checks for admission and final claim. Short transaction only, never hold across network I/O.
create function course_ai.admit(
  who uuid, endpoint text, period text, pool text, capability_name text,
  n_in integer, n_out integer, claiming uuid default null
) returns jsonb language plpgsql set search_path = '' set timezone = 'UTC' as $$
declare
  ep course_ai.endpoint_approvals;
  pol course_ai.budget_policies;
  cfg course_ai.active_configs;
  rev course_ai.config_revisions;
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
  select cap_micro_usd into cap from course_ai.account_quotas where user_id=who and period_key=period for share;
  cap := coalesce(cap,pol.default_account_cap_micro_usd);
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
  if rev.status is distinct from 'published' or not rev.validation_passed
     or rev.config_json #>> '{routing,routineTutorEndpointId}' is distinct from endpoint
     or course_ai.review_current(rev) is not true
     or (course_ai.validate_studio_config_json(rev.config_json,true)->>'valid')::boolean is not true then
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
    cfg.generation,rev.evaluated_binding,rev.passing_report_sha256,to_jsonb(pol),cap
  )::text,'UTF8')),'hex');
  return jsonb_build_object('binding',binding,'reservedMicroUsd',amount);
end $$;
revoke all on function course_ai.admit(uuid,text,text,text,text,integer,integer,uuid)
  from public,anon,authenticated,service_role;

-- Hold a single ledger writer lock across period boundaries. Budget and
-- endpoint locks alone cannot serialize an earlier month's reconciliation.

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

  -- Canonical lock order across ALL ledger RPCs: (1, period) -> (2, endpoint) -> (3, user:period).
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

  decision := course_ai.admit(p_user_id,p_endpoint_id,p_period_key,p_quota_group,p_capability,
                             p_est_input_tokens,p_est_output_tokens);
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

  -- Canonical lock order before FOR UPDATE to serialize with quarantine and admission.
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

  decision := course_ai.admit(att.user_id,att.endpoint_id,att.period_key,att.quota_group,att.capability,
                             att.est_input_tokens,att.est_output_tokens,att.attempt_id);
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

create or replace function course_ai.settle_attempt(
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
  perform pg_advisory_xact_lock(7151221, 1);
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
         and att.http_status is not distinct from p_http_status
         and att.retry_after_sec is not distinct from p_retry_after_sec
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
      and p_retry_after_sec is null;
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

create or replace function course_ai.reconcile_uncertain_attempt(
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
  perform pg_advisory_xact_lock(7151221, 1);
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

-- Record the full liability, including an overrun, before freezing further sends.
-- Manual re-enable remains subject to the owner MFA and audit path.
create function course_ai.freeze_on_overrun() returns trigger
language plpgsql set search_path = '' as $$
begin
  update course_ai.emergency_controls
     set disabled=true, reason='Over-reserve settlement ' || new.attempt_id::text,
         updated_by='ledger', updated_at=clock_timestamp()
   where control_key='external_inference_disabled';
  return new;
end $$;
revoke all on function course_ai.freeze_on_overrun() from public,anon,authenticated,service_role;
create trigger course_ai_charge_overrun after update of actual_over_reserve_micro_usd on course_ai.ledger_attempts
  for each row when (new.actual_over_reserve_micro_usd > old.actual_over_reserve_micro_usd)
  execute function course_ai.freeze_on_overrun();

-- Enforce stops at the primary. Never obstruct cancellation, expiry, export or cleanup.
create function course_ai.work_enabled(ingesting boolean) returns boolean
language sql stable security definer set search_path = '' as $$
  select count(*) = case when ingesting then 2 else 1 end
  from course_ai.emergency_controls where disabled=false and
    (control_key='global_ai_disabled' or (ingesting and control_key='ingestion_disabled'))
$$;
revoke all on function course_ai.work_enabled(boolean) from public,anon,authenticated;
grant execute on function course_ai.work_enabled(boolean) to service_role;

create or replace function course_ai.can_execute(job course_ai.run_jobs)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select course_ai.work_enabled(false) and course_ai.is_fixture(job.owner_id) and exists(
    select from auth.sessions s where s.id=job.session_id and s.user_id=job.owner_id
      and (s.not_after is null or s.not_after>clock_timestamp())
  ) and exists(
    select from course_ai.sources s
    join public.documents d on d.id=s.document_id and d.owner_id=s.owner_id
    join storage.objects o on o.bucket_id='study-documents' and o.name=d.storage_path
      and o.id=s.object_id and o.version=s.object_version
    where s.id=job.source_id and s.owner_id=job.owner_id
      and course_ai.evidence_allowed(s.document_id,job.session_id)
  )
$function$;
create or replace function public.course_ai_ticket(p_owner uuid, p_document uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('objectId',o.id,'version',o.version,'path',d.storage_path,
    'size',(o.metadata->>'size')::bigint)
  from public.documents d join storage.objects o on o.name=d.storage_path
  where course_ai.work_enabled(true) and d.owner_id=p_owner and d.id=p_document and o.bucket_id='study-documents'
    and o.version is not null and o.metadata->>'mimetype'='application/pdf'
    and (o.metadata->>'size')::bigint between 1 and 5242880
$$;

create function course_ai.check_publication() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not course_ai.work_enabled(true) then raise exception 'ingestion paused'; end if;
  return new;
end $$;
revoke all on function course_ai.check_publication() from public,anon,authenticated,service_role;
create trigger course_ai_check_publication before insert on course_ai.sources
  for each row execute function course_ai.check_publication();

create or replace function course_ai.submit(p_request uuid,p_document uuid,p_source uuid,p_message text,p_deferred boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := course_ai.actor();
  source_info jsonb;
  key_hash bytea;
  prior record;
  retry integer;
  query_label text;
  query_terms tsquery;
  run_id uuid;
  ticket jsonb;
  admitted timestamptz := clock_timestamp();
begin
  if actor_id is null or not course_ai.work_enabled(false) then return null; end if;
  if p_request is null or p_message is null or length(p_message) not between 1 and 4000
    or p_message !~ '[^[:space:]]' then return jsonb_build_object('error','invalid_request'); end if;

  -- Serialize only short local reads for one account. Never wait here on an external worker.
  perform pg_advisory_xact_lock(hashtextextended(actor_id::text,143));
  -- A concurrent Storage change must either retire this completed run or
  -- win first. Pin only this actor's file during the short local transaction.
  perform 1 from public.documents d join storage.objects o
    on o.bucket_id='study-documents' and o.name=d.storage_path
    where d.id=p_document and d.owner_id=actor_id for share of o;
  if not found then return null; end if;
  source_info := course_ai.source(p_document);
  if p_source is null or source_info->>'sourceVersion' is distinct from p_source::text then return null; end if;
  key_hash := sha256(convert_to(jsonb_build_array(p_document,p_source,p_message)::text,'UTF8'));
  select id,fingerprint into prior from (
    select id,fingerprint from course_ai.runs where owner_id=actor_id and request_id=p_request
    union all
    select id,fingerprint from course_ai.run_jobs where owner_id=actor_id and request_id=p_request
  ) existing;
  if found then
    if prior.fingerprint<>key_hash then return jsonb_build_object('error','conflict'); end if;
    return course_ai.inspect_run(prior.id,false);
  end if;
  if exists(select from course_ai.admissions where owner_id=actor_id
            and request_key=sha256(uuid_send(p_request))) then
    return jsonb_build_object('error','conflict');
  end if;
  select ceil(extract(epoch from min(admitted_at)+interval '1 minute'-statement_timestamp()))::int
    into retry from course_ai.admissions where owner_id=actor_id
    and admitted_at > statement_timestamp()-interval '1 minute' having count(*)>=30;
  if found then return jsonb_build_object('error','rate_limited','retryAfter',greatest(1,retry)); end if;


  query_label := course_ai.identifier(p_message);
  if query_label is null then query_terms := course_ai.french_query(p_message); end if;
  if clock_timestamp() >= admitted + interval '3 seconds' then return jsonb_build_object('error','timeout'); end if;
  insert into course_ai.admissions(owner_id,request_key,admitted_at)
    values(actor_id,sha256(uuid_send(p_request)),admitted);
  insert into course_ai.run_jobs(owner_id,session_id,request_id,fingerprint,source_id,
    query_label,query_terms,events,admitted_at,deadline)
  values(actor_id,(auth.jwt()->>'session_id')::uuid,p_request,key_hash,p_source,
    query_label,query_terms,course_ai.append_event('[]','queued'),admitted,
    admitted+case when p_deferred then interval '15 seconds' else interval '3 seconds' end)
  returning id into run_id;
  if not p_deferred then
    ticket := course_ai.claim_run(run_id);
    if ticket->>'state'='running' then perform course_ai.finish_run(run_id,(ticket->>'attempt')::integer); end if;
  end if;
  return course_ai.inspect_run(run_id,false);
end $$;

create or replace function course_ai.can_stage(object_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select course_ai.work_enabled(true) and exists(select from course_ai.uploads u where u.path=object_path and u.owner_id=course_ai.actor()
    and u.state='staging' and u.session_id=(auth.jwt()->>'session_id')::uuid and course_ai.intent_live(u))
$$;

create or replace function course_ai.upload(p_id uuid,p_action text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := course_ai.actor();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  intent course_ai.uploads;
  doc uuid;
  staged record;
begin
  if actor is null or not course_ai.work_enabled(true) then return null; end if;
  if p_id is null or p_action is null or p_action not in ('temporary','saved','finalize') then
    return '{"error":"invalid_request"}';
  end if;
  if p_action='finalize' then
    select * into intent from course_ai.uploads where owner_id=actor and document_id=p_id for update;
    if not found then return null; end if;
  else
    perform pg_advisory_xact_lock(hashtextextended(actor::text,719));
    select * into intent from course_ai.uploads where owner_id=actor and request_id=p_id;
    if found then
      if intent.mode<>p_action then return '{"error":"conflict"}'; end if;
    else
      if (select count(*) from course_ai.uploads where owner_id=actor
            and (state<>'ready' or mode='temporary'))>=10 then return '{"error":"capacity"}'; end if;
      insert into public.documents(owner_id,title,file_name,category)
      values(actor,'Exercices de sciences','sciences.pdf','course_notes') returning id into doc;
      insert into course_ai.uploads(document_id,owner_id,session_id,request_id,mode)
        values(doc,actor,sid,p_id,p_action) returning * into intent;
    end if;
  end if;
  if intent.state='cleaning' or intent.session_id<>sid or
    (not (intent.state='ready' and intent.mode='saved') and not course_ai.intent_live(intent)) then return null; end if;
  if p_action='finalize' and intent.state='staging' then
    select o.id,o.version into staged from storage.objects o
      where o.bucket_id='course-ai-staging' and o.name=intent.path and o.version is not null
        and o.metadata->>'mimetype'='application/pdf' and o.metadata->>'size'='2909';
    if not found then return '{"error":"conflict"}'; end if;
    update course_ai.uploads set stage_id=staged.id,stage_version=staged.version,state='queued'
      where document_id=p_id returning * into intent;
  end if;
  return jsonb_build_object('documentId',intent.document_id,'mode',intent.mode,'state',intent.state,
    'expiresAt',case when intent.mode='saved' and intent.state='ready' then null else intent.expires_at end);
end $$;

create or replace function course_ai.upload_task(p_document uuid,p_cleanup boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  intent course_ai.uploads;
  stage_only boolean;
begin
  if p_cleanup is null or (not p_cleanup and not course_ai.work_enabled(true)) then return null; end if;
  select * into intent from course_ai.uploads u
    where (p_document is null or u.document_id=p_document)
      and (u.lease_until is null or u.lease_until<=clock_timestamp())
      and case when p_cleanup then
        (u.state in ('rejected','cleaning') or
         ((u.mode='temporary' or u.state<>'ready') and not course_ai.intent_live(u)) or
         (u.state='ready' and u.stage_id is not null))
      else u.state='queued' and course_ai.intent_live(u) and exists(
        select from storage.objects o where o.bucket_id='course-ai-staging' and o.name=u.path
          and o.id=u.stage_id and o.version=u.stage_version)
      end
    order by u.expires_at limit 1 for update skip locked;
  if not found then return null; end if;
  stage_only := p_cleanup and intent.state='ready'
    and (intent.mode='saved' or course_ai.intent_live(intent));
  update course_ai.uploads set token=gen_random_uuid(),lease_until=clock_timestamp()+interval '180 seconds',
    state=case when p_cleanup and not stage_only then 'cleaning' else state end
    where document_id=intent.document_id returning * into intent;
  return jsonb_build_object('documentId',intent.document_id,'owner',intent.owner_id,'token',intent.token,
    'stageOnly',stage_only);
end $$;

-- A boolean gate only. Account rows are always read with the caller's RLS.
create function course_ai.fixture_read_allowed() returns boolean
language sql stable security definer set search_path = '' as $$
  select course_ai.actor() is not null and course_ai.work_enabled(false)
$$;
revoke all on function course_ai.fixture_read_allowed() from public,anon,service_role;
grant execute on function course_ai.fixture_read_allowed() to authenticated;

create function public.course_ai_fixture_read(p_kind text, p_from timestamptz default null, p_to timestamptz default null)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if course_ai.fixture_read_allowed() is not true then return null; end if;
  if p_kind='tasks' and p_from is null and p_to is null then
    return course_ai.read_my_tasks(false,25);
  elsif p_kind='schedule' then
    return course_ai.read_my_schedule(p_from,p_to,25);
  end if;
  return jsonb_build_object('error','invalid_request');
end $$;
revoke all on function public.course_ai_fixture_read(text,timestamptz,timestamptz) from public,anon,service_role;
grant execute on function public.course_ai_fixture_read(text,timestamptz,timestamptz) to authenticated;
