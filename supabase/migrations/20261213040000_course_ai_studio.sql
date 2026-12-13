-- Phase L3 Slice 3: AI Studio Control Plane (admin roles, immutable config revisions,
-- optimistic CAS publish/rollback, emergency kill-switches, and append-only audit log).
-- Starts with ZERO admin roles, ZERO endpoint approvals, $0 budget cap, and external_inference_disabled = true.

create table course_ai.admin_roles (
  user_id uuid primary key,
  role text not null check (role in ('owner', 'config_editor', 'evaluator', 'observer')),
  active boolean not null default true,
  granted_by text not null check (length(btrim(granted_by)) between 1 and 128 and granted_by = btrim(granted_by)),
  granted_at timestamptz not null default statement_timestamp(),
  revoked_at timestamptz,
  check (active or revoked_at is not null)
);
alter table course_ai.admin_roles enable row level security;
revoke all on course_ai.admin_roles from public, anon, authenticated, service_role;

create table course_ai.config_revisions (
  revision_id uuid primary key default gen_random_uuid(),
  environment text not null check (environment in ('local', 'staging', 'production')),
  version_number integer not null check (version_number >= 1),
  draft_revision integer not null default 1 check (draft_revision >= 1),
  status text not null default 'draft' check (status in ('draft', 'validated', 'published', 'superseded')),
  config_json jsonb not null,
  config_sha256 text not null check (config_sha256 ~ '^[0-9a-f]{64}$'),
  validation_passed boolean not null default false,
  validation_errors jsonb not null default '[]'::jsonb,
  created_by uuid not null,
  updated_by uuid not null,
  published_by uuid,
  published_at timestamptz,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  unique (environment, version_number),
  check ((config_json->'cachePolicy'->'privateResponseCacheEnabled') = 'false'::jsonb),
  check (status <> 'published' or (published_by is not null and published_at is not null and validation_passed))
);
alter table course_ai.config_revisions enable row level security;
revoke all on course_ai.config_revisions from public, anon, authenticated, service_role;

create table course_ai.active_configs (
  environment text primary key check (environment in ('local', 'staging', 'production')),
  generation bigint not null default 0 check (generation >= 0),
  active_revision_id uuid references course_ai.config_revisions (revision_id) on delete restrict,
  updated_by uuid,
  updated_at timestamptz not null default statement_timestamp()
);
alter table course_ai.active_configs enable row level security;
revoke all on course_ai.active_configs from public, anon, authenticated, service_role;
insert into course_ai.active_configs (environment, generation, active_revision_id) values
  ('local', 0, null),
  ('staging', 0, null),
  ('production', 0, null);

create table course_ai.emergency_controls (
  control_key text primary key check (control_key in ('global_ai_disabled', 'external_inference_disabled', 'ingestion_disabled')),
  disabled boolean not null,
  reason text not null check (length(btrim(reason)) between 1 and 500),
  updated_by text not null check (length(btrim(updated_by)) between 1 and 128),
  updated_at timestamptz not null default statement_timestamp()
);
alter table course_ai.emergency_controls enable row level security;
revoke all on course_ai.emergency_controls from public, anon, authenticated, service_role;
insert into course_ai.emergency_controls (control_key, disabled, reason, updated_by) values
  ('global_ai_disabled', false, 'Local retrieval pilot isolated behind feature flag', 'system-bootstrap'),
  ('external_inference_disabled', true, 'Zero external model spend until explicit owner approval', 'system-bootstrap'),
  ('ingestion_disabled', false, 'Local synthetic fixtures only', 'system-bootstrap');

create table course_ai.admin_audit_events (
  event_id uuid primary key default gen_random_uuid(),
  actor_user_id uuid not null,
  actor_role text not null check (actor_role in ('owner', 'config_editor', 'evaluator', 'observer')),
  action text not null check (length(btrim(action)) between 1 and 80),
  target_type text not null check (length(btrim(target_type)) between 1 and 64),
  target_id text not null check (length(btrim(target_id)) between 1 and 160),
  environment text check (environment is null or environment in ('local', 'staging', 'production')),
  reason text not null check (length(btrim(reason)) between 1 and 500),
  details_json jsonb not null default '{}'::jsonb,
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp()
);
alter table course_ai.admin_audit_events enable row level security;
revoke all on course_ai.admin_audit_events from public, anon, authenticated, service_role;
create index course_ai_admin_audit_created_idx on course_ai.admin_audit_events (created_at desc);

create function course_ai.forbid_audit_mutation() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'course_ai.admin_audit_events is append-only and immutable';
end $$;
revoke all on function course_ai.forbid_audit_mutation() from public, anon, authenticated, service_role;

create trigger course_ai_admin_audit_immutable
  before update or delete on course_ai.admin_audit_events
  for each row execute function course_ai.forbid_audit_mutation();

create trigger course_ai_admin_audit_no_truncate
  before truncate on course_ai.admin_audit_events
  for each statement execute function course_ai.forbid_audit_mutation();

-- Private append-only audit writer (callable only from SECURITY DEFINER admin RPCs).
create function course_ai.append_admin_audit(
  p_actor_id uuid,
  p_actor_role text,
  p_action text,
  p_target_type text,
  p_target_id text,
  p_environment text,
  p_reason text,
  p_details jsonb default '{}'::jsonb
) returns uuid
language plpgsql set search_path = '' as $$
declare
  v_event_id uuid;
  v_payload text;
begin
  v_payload := jsonb_build_object(
    'actorUserId', p_actor_id,
    'actorRole', p_actor_role,
    'action', p_action,
    'targetType', p_target_type,
    'targetId', p_target_id,
    'environment', p_environment,
    'reason', p_reason,
    'details', coalesce(p_details, '{}'::jsonb)
  )::text;
  insert into course_ai.admin_audit_events (
    actor_user_id, actor_role, action, target_type, target_id,
    environment, reason, details_json, payload_sha256
  ) values (
    p_actor_id, p_actor_role, p_action, p_target_type, p_target_id,
    p_environment, p_reason, coalesce(p_details, '{}'::jsonb),
    encode(sha256(convert_to(v_payload, 'UTF8')), 'hex')
  ) returning event_id into v_event_id;
  return v_event_id;
end $$;
revoke all on function course_ai.append_admin_audit(uuid, text, text, text, text, text, text, jsonb)
  from public, anon, authenticated, service_role;

-- Server-verified live admin role & fine-grained permission check against primary DB.
create function course_ai.admin_actor_role(p_required_permission text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_role text;
  v_allowed boolean := false;
begin
  if v_uid is null or p_required_permission is null or length(btrim(p_required_permission)) = 0 then
    return null;
  end if;

  select r.role into v_role
    from course_ai.admin_roles r
   where r.user_id = v_uid
     and r.active is true
     and r.revoked_at is null;
  if not found then
    return null;
  end if;

  if v_role = 'owner' then
    v_allowed := p_required_permission in (
      'ai.config.read', 'ai.config.edit', 'ai.config.publish', 'ai.endpoint.approve',
      'ai.usage.aggregate.read', 'ai.usage.account.read', 'ai.usage.export',
      'ai.budget.manage', 'ai.reconcile', 'ai.emergency.disable'
    );
  elsif v_role = 'config_editor' then
    v_allowed := p_required_permission in ('ai.config.read', 'ai.config.edit', 'ai.usage.aggregate.read');
  elsif v_role in ('evaluator', 'observer') then
    v_allowed := p_required_permission in ('ai.config.read', 'ai.usage.aggregate.read');
  end if;

  if not v_allowed then
    return null;
  end if;
  return jsonb_build_object('userId', v_uid, 'role', v_role);
end $$;
revoke all on function course_ai.admin_actor_role(text) from public, anon, service_role;
grant execute on function course_ai.admin_actor_role(text) to authenticated;

-- Step-up requires BOTH explicit confirmation AND a Supabase MFA-elevated (aal2) session; client assertion alone never suffices.
create function course_ai.step_up_verified(p_confirmed boolean) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(p_confirmed, false) and coalesce(auth.jwt()->>'aal', '') = 'aal2'
$$;
revoke all on function course_ai.step_up_verified(boolean) from public, anon, authenticated, service_role;

-- Strict config + live endpoint approval validator (private helper).
create function course_ai.validate_studio_config_json(p_config jsonb, p_check_live_endpoints boolean default false) returns jsonb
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
         or ep_primary.approval_status <> 'approved'
         or not ep_primary.zdr_enforced
         or ep_primary.allow_data_collection
         or ep_primary.expires_at <= statement_timestamp()
         or ep_primary.modality <> 'text'
         or ep_primary.capability_class <> 'routine_tutor' then
        v_errors := v_errors || to_jsonb('primary endpoint is not currently approved, unexpired, ZDR routine_tutor text endpoint'::text);
      end if;
    end if;
    if v_backup is not null then
      select * into ep_backup from course_ai.endpoint_approvals where endpoint_id = v_backup;
      if not found
         or ep_backup.approval_status <> 'approved'
         or not ep_backup.zdr_enforced
         or ep_backup.allow_data_collection
         or ep_backup.expires_at <= statement_timestamp()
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
revoke all on function course_ai.validate_studio_config_json(jsonb, boolean)
  from public, anon, authenticated, service_role;

-- Create config draft (requires ai.config.edit).
create function course_ai.admin_create_draft(
  p_environment text,
  p_config_json jsonb,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.edit');
  v_uid uuid;
  v_role text;
  v_check jsonb;
  v_next_ver integer;
  v_rev_id uuid;
  v_sha text;
begin
  if v_actor is null then
    return null;
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_check := course_ai.validate_studio_config_json(p_config_json, false);
  if not (v_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_check->'errors');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  -- Lock environment row to allocate monotonic version_number safely.
  perform 1 from course_ai.active_configs where environment = p_environment for update;
  select coalesce(max(version_number), 0) + 1 into v_next_ver
    from course_ai.config_revisions where environment = p_environment;

  v_sha := encode(sha256(convert_to(p_config_json::text, 'UTF8')), 'hex');
  insert into course_ai.config_revisions (
    environment, version_number, draft_revision, status, config_json, config_sha256,
    validation_passed, validation_errors, created_by, updated_by
  ) values (
    p_environment, v_next_ver, 1, 'draft', p_config_json, v_sha,
    false, '[]'::jsonb, v_uid, v_uid
  ) returning revision_id into v_rev_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'config.draft.create', 'config_revision', v_rev_id::text,
    p_environment, btrim(p_reason),
    jsonb_build_object('versionNumber', v_next_ver, 'configSha256', v_sha)
  );

  return jsonb_build_object(
    'revisionId', v_rev_id,
    'environment', p_environment,
    'versionNumber', v_next_ver,
    'draftRevision', 1,
    'status', 'draft',
    'configSha256', v_sha
  );
end $$;
revoke all on function course_ai.admin_create_draft(text, jsonb, text) from public, anon, service_role;
grant execute on function course_ai.admin_create_draft(text, jsonb, text) to authenticated;

-- Update config draft with optimistic CAS (requires ai.config.edit).
create function course_ai.admin_update_draft(
  p_revision_id uuid,
  p_expected_draft_rev integer,
  p_config_json jsonb,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.edit');
  v_uid uuid;
  v_role text;
  v_rev course_ai.config_revisions;
  v_check jsonb;
  v_sha text;
begin
  if v_actor is null then
    return null;
  end if;
  if p_revision_id is null or p_expected_draft_rev is null or p_expected_draft_rev < 1
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_check := course_ai.validate_studio_config_json(p_config_json, false);
  if not (v_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_check->'errors');
  end if;

  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_rev.status not in ('draft', 'validated') then
    return jsonb_build_object('error', 'immutable_revision');
  end if;
  if v_rev.draft_revision <> p_expected_draft_rev then
    return jsonb_build_object('error', 'conflict', 'currentDraftRevision', v_rev.draft_revision);
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';
  v_sha := encode(sha256(convert_to(p_config_json::text, 'UTF8')), 'hex');

  update course_ai.config_revisions
     set config_json = p_config_json,
         config_sha256 = v_sha,
         draft_revision = v_rev.draft_revision + 1,
         status = 'draft',
         validation_passed = false,
         validation_errors = '[]'::jsonb,
         updated_by = v_uid,
         updated_at = statement_timestamp()
   where revision_id = v_rev.revision_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'config.draft.update', 'config_revision', v_rev.revision_id::text,
    v_rev.environment, btrim(p_reason),
    jsonb_build_object('draftRevision', v_rev.draft_revision + 1, 'configSha256', v_sha)
  );

  return jsonb_build_object(
    'revisionId', v_rev.revision_id,
    'draftRevision', v_rev.draft_revision + 1,
    'status', 'draft',
    'configSha256', v_sha
  );
end $$;
revoke all on function course_ai.admin_update_draft(uuid, integer, jsonb, text) from public, anon, service_role;
grant execute on function course_ai.admin_update_draft(uuid, integer, jsonb, text) to authenticated;

-- Validate draft against schema AND live endpoint approvals (requires ai.config.edit).
create function course_ai.admin_validate_draft(p_revision_id uuid) returns jsonb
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
    'valid', v_ok,
    'status', case when v_ok then 'validated' else 'draft' end,
    'errors', v_check->'errors'
  );
end $$;
revoke all on function course_ai.admin_validate_draft(uuid) from public, anon, service_role;
grant execute on function course_ai.admin_validate_draft(uuid) to authenticated;

-- Publish validated revision with generation CAS + step-up + live endpoint re-check (owner only).
create function course_ai.admin_publish_revision(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_step_up_confirmed boolean,
  p_reason text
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
  if v_active.generation <> p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  -- Re-verify live endpoint approvals right at publish time (ADM-03).
  v_check := course_ai.validate_studio_config_json(v_rev.config_json, true);
  if not (v_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_check->'errors');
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
revoke all on function course_ai.admin_publish_revision(uuid, bigint, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_publish_revision(uuid, bigint, boolean, text) to authenticated;

-- Rollback to a prior published/superseded revision if still eligible under current policy (ADM-11).
create function course_ai.admin_rollback_config(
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
  if v_active.generation <> p_expected_generation then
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
  v_check := course_ai.validate_studio_config_json(v_target.config_json, true);
  if not (v_check->>'valid')::boolean then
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
revoke all on function course_ai.admin_rollback_config(text, uuid, bigint, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_rollback_config(text, uuid, bigint, boolean, text) to authenticated;

-- Emergency kill-switch toggle (disable requires ai.emergency.disable; re-enable requires ai.config.publish + step-up).
create function course_ai.admin_set_emergency_control(
  p_control_key text,
  p_disabled boolean,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_perm text;
  v_actor jsonb;
  v_uid uuid;
  v_role text;
begin
  -- Verify live admin membership before validating parameters so non-admins always receive null (F-07).
  if course_ai.admin_actor_role('ai.config.read') is null then
    return null;
  end if;
  if p_control_key is null or p_control_key not in ('global_ai_disabled', 'external_inference_disabled', 'ingestion_disabled')
     or p_disabled is null
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_perm := case when p_disabled then 'ai.emergency.disable' else 'ai.config.publish' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return null;
  end if;
  if not p_disabled and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  update course_ai.emergency_controls
     set disabled = p_disabled,
         reason = btrim(p_reason),
         updated_by = v_uid::text,
         updated_at = statement_timestamp()
   where control_key = p_control_key;

  perform course_ai.append_admin_audit(
    v_uid, v_role,
    case when p_disabled then 'emergency.disable' else 'emergency.reenable' end,
    'emergency_control', p_control_key, null, btrim(p_reason),
    jsonb_build_object('disabled', p_disabled)
  );

  return jsonb_build_object('controlKey', p_control_key, 'disabled', p_disabled);
end $$;
revoke all on function course_ai.admin_set_emergency_control(text, boolean, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_emergency_control(text, boolean, boolean, text) to authenticated;

-- Live primary DB overview for /admin/ai (requires ai.config.read; zero secrets or raw student content).
create function course_ai.admin_overview(p_environment text default 'local') returns jsonb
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
    'reservedMicroUsd', coalesce((select sum(reserved_micro_usd) from course_ai.ledger_attempts where period_key = v_period and dispatch_state in ('reserved', 'sending')), 0),
    'uncertainMicroUsd', coalesce((select sum(reserved_micro_usd) from course_ai.ledger_attempts where period_key = v_period and dispatch_state = 'uncertain_quarantined'), 0),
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
revoke all on function course_ai.admin_overview(text) from public, anon, service_role;
grant execute on function course_ai.admin_overview(text) to authenticated;

-- Thin SECURITY INVOKER public RPC wrapper so PostgREST can call admin_overview with signed-in JWT only.
create function public.course_ai_admin_overview(p_environment text default 'local') returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_overview(p_environment)
$$;
revoke all on function public.course_ai_admin_overview(text) from public, anon, service_role;
grant execute on function public.course_ai_admin_overview(text) to authenticated;
