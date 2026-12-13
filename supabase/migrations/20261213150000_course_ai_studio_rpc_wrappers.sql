-- Phase L3 Slice 5: PostgREST-exposed SECURITY INVOKER RPC wrappers for AI Studio
-- admin control plane operations, plus read-only revision listing and audit export.
-- All write/read authorization, role checks, aal2 MFA step-up, review binding,
-- and append-only audit logging remain enforced inside course_ai.* SECURITY DEFINER RPCs.

-- Read-only revision listing for /admin/ai (requires ai.config.read; null for non-admins).
create or replace function course_ai.admin_list_revisions(
  p_environment text default 'local',
  p_limit integer default 50
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_revisions jsonb;
begin
  if v_actor is null then
    return null;
  end if;
  if p_environment is null or p_environment not in ('local', 'staging', 'production')
     or p_limit is null or p_limit < 1 or p_limit > 100 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select coalesce(jsonb_agg(rev order by version_number desc), '[]'::jsonb) into v_revisions
    from (
      select
        r.version_number,
        jsonb_build_object(
          'revisionId', r.revision_id,
          'environment', r.environment,
          'versionNumber', r.version_number,
          'draftRevision', r.draft_revision,
          'status', r.status,
          'configSha256', r.config_sha256,
          'validationPassed', r.validation_passed,
          'validationErrors', r.validation_errors,
          'reviewCurrent', course_ai.review_current(r),
          'evaluatedBinding', r.evaluated_binding,
          'evaluatedGeneration', r.evaluated_generation,
          'publishedAt', r.published_at,
          'updatedAt', r.updated_at,
          'configJson', r.config_json
        ) as rev
      from course_ai.config_revisions r
      where r.environment = p_environment
      order by r.version_number desc
      limit p_limit
    ) sub;

  return jsonb_build_object(
    'actorRole', v_actor->>'role',
    'environment', p_environment,
    'revisions', v_revisions
  );
end $$;
revoke all on function course_ai.admin_list_revisions(text, integer) from public, anon, service_role;
grant execute on function course_ai.admin_list_revisions(text, integer) to authenticated;

-- Bounded, non-PII admin audit export (requires ai.usage.export; records an immutable export audit event).
create or replace function course_ai.admin_audit_export(
  p_limit integer default 200
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_export_actor jsonb;
  v_uid uuid;
  v_role text;
  v_rows jsonb;
  v_count integer;
begin
  -- Fail closed to null for non-admins before validating parameters (ADM-01).
  if v_read_actor is null then
    return null;
  end if;
  v_export_actor := course_ai.admin_actor_role('ai.usage.export');
  if v_export_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_uid := (v_export_actor->>'userId')::uuid;
  v_role := v_export_actor->>'role';

  select coalesce(jsonb_agg(ev order by created_at desc), '[]'::jsonb), count(*)
    into v_rows, v_count
    from (
      select created_at, jsonb_build_object(
        'eventId', event_id,
        'createdAt', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'actorRole', actor_role,
        'action', action,
        'targetType', target_type,
        'targetId', target_id,
        'environment', coalesce(environment, ''),
        'reason', reason
      ) as ev
      from course_ai.admin_audit_events
      order by created_at desc
      limit p_limit
    ) sub;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'audit.export', 'admin_audit_events', 'recent',
    null, 'Exported bounded admin audit CSV',
    jsonb_build_object('rowCount', v_count, 'limit', p_limit)
  );

  return jsonb_build_object(
    'actorRole', v_role,
    'exportedAtUtc', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'rows', v_rows
  );
end $$;
revoke all on function course_ai.admin_audit_export(integer) from public, anon, service_role;
grant execute on function course_ai.admin_audit_export(integer) to authenticated;

-- Thin SECURITY INVOKER public RPC wrappers for signed-in JWT PostgREST calls only.
create or replace function public.course_ai_admin_actor() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_actor_role('ai.config.read')
$$;
revoke all on function public.course_ai_admin_actor() from public, anon, service_role;
grant execute on function public.course_ai_admin_actor() to authenticated;

create or replace function public.course_ai_admin_list_revisions(
  p_environment text default 'local',
  p_limit integer default 50
) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_list_revisions(p_environment, p_limit)
$$;
revoke all on function public.course_ai_admin_list_revisions(text, integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_list_revisions(text, integer) to authenticated;

create or replace function public.course_ai_admin_create_draft(
  p_environment text,
  p_config_json jsonb,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_create_draft(p_environment, p_config_json, p_reason)
$$;
revoke all on function public.course_ai_admin_create_draft(text, jsonb, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_create_draft(text, jsonb, text) to authenticated;

create or replace function public.course_ai_admin_update_draft(
  p_revision_id uuid,
  p_expected_draft_rev integer,
  p_config_json jsonb,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_update_draft(p_revision_id, p_expected_draft_rev, p_config_json, p_reason)
$$;
revoke all on function public.course_ai_admin_update_draft(uuid, integer, jsonb, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_update_draft(uuid, integer, jsonb, text) to authenticated;

create or replace function public.course_ai_admin_validate_draft(
  p_revision_id uuid
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_validate_draft(p_revision_id)
$$;
revoke all on function public.course_ai_admin_validate_draft(uuid) from public, anon, service_role;
grant execute on function public.course_ai_admin_validate_draft(uuid) to authenticated;

create or replace function public.course_ai_admin_publish_revision(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_step_up_confirmed boolean,
  p_reason text,
  p_expected_binding text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_publish_revision(
    p_revision_id, p_expected_generation, p_step_up_confirmed, p_reason, p_expected_binding
  )
$$;
revoke all on function public.course_ai_admin_publish_revision(uuid, bigint, boolean, text, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_publish_revision(uuid, bigint, boolean, text, text) to authenticated;

create or replace function public.course_ai_admin_rollback_config(
  p_environment text,
  p_target_revision_id uuid,
  p_expected_generation bigint,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_rollback_config(
    p_environment, p_target_revision_id, p_expected_generation, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_rollback_config(text, uuid, bigint, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_rollback_config(text, uuid, bigint, boolean, text) to authenticated;

create or replace function public.course_ai_admin_set_emergency_control(
  p_control_key text,
  p_disabled boolean,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_set_emergency_control(
    p_control_key, p_disabled, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_set_emergency_control(text, boolean, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_emergency_control(text, boolean, boolean, text) to authenticated;

create or replace function public.course_ai_admin_audit_export(
  p_limit integer default 200
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_audit_export(p_limit)
$$;
revoke all on function public.course_ai_admin_audit_export(integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_audit_export(integer) to authenticated;
