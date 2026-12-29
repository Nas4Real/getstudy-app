-- GetStudy AI Assistant v2 (Slice 3): Approve `general_tutor_v1` in Studio config validation
-- while continuing to require `course_explainer_v1` and preserving all strict ZDR, deferred
-- capability, and live endpoint checks verbatim.

create or replace function course_ai.validate_studio_config_json(p_config jsonb, p_check_live_endpoints boolean default false) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_errors jsonb := '[]'::jsonb;
  v_primary text;
  v_backup text;
  ep_primary course_ai.endpoint_approvals;
  ep_backup course_ai.endpoint_approvals;
  v_flag text;
  v_skills jsonb;
  v_skill_elem jsonb;
  v_skill_text text;
  v_seen_skills text[] := array[]::text[];
  v_has_course_explainer boolean := false;
  v_skills_valid boolean := true;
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

  -- Skills: 1..4 distinct approved built-in skills; course_explainer_v1 is always required.
  v_skills := p_config->'skills'->'enabledBuiltins';
  if v_skills is null
     or jsonb_typeof(v_skills) <> 'array'
     or jsonb_array_length(v_skills) not between 1 and 4 then
    v_skills_valid := false;
  else
    for v_skill_elem in select value from jsonb_array_elements(v_skills) loop
      if jsonb_typeof(v_skill_elem) <> 'string' then
        v_skills_valid := false;
        exit;
      end if;
      v_skill_text := v_skill_elem #>> '{}';
      if v_skill_text not in ('course_explainer_v1', 'general_tutor_v1')
         or v_skill_text = any(v_seen_skills) then
        v_skills_valid := false;
        exit;
      end if;
      v_seen_skills := array_append(v_seen_skills, v_skill_text);
      if v_skill_text = 'course_explainer_v1' then
        v_has_course_explainer := true;
      end if;
    end loop;
    if not v_has_course_explainer then
      v_skills_valid := false;
    end if;
  end if;
  if not v_skills_valid then
    v_errors := v_errors || to_jsonb('skills.enabledBuiltins must contain course_explainer_v1 and only approved built-in skills without duplicates'::text);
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
