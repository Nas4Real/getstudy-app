-- GetStudy AI Core v5.1 (PR 3 — F08):
--   Additive, zero-downtime `schema_version` and `prompt_contract_version` binding on
--   `course_ai.endpoint_qualification_runs` and `course_ai.endpoint_qualification_receipts`.
--
-- Security & Compatibility Invariants:
--   1. Zero new tables (`course_ai` RLS-forced table count remains 55).
--   2. Strictly additive columns with honest legacy defaults (`schema_version = 'v1'`,
--      `prompt_contract_version = 'prompt-v1'`) — NEVER retroactively manufactures v2 receipts.
--   3. Preserves existing 12-arg `course_ai_service_record_qualification_probe` and 7-arg
--      `course_ai_service_mint_qualification_receipt` signatures intact for rolling deployments.
--   4. Adds `course_ai_service_record_qualification_probe_v2` (14-arg) and
--      `course_ai_service_mint_qualification_receipt_v2` (7-arg), strictly `service_role` ONLY,
--      binding `schema_version` and `prompt_contract_version` into the immutable `digest_sha256`.

alter table course_ai.endpoint_qualification_runs
  add column if not exists schema_version text not null default 'v1'
    check (schema_version in ('v1', 'v2')),
  add column if not exists prompt_contract_version text not null default 'prompt-v1'
    check (prompt_contract_version ~ '^[a-z0-9._-]{3,64}$');

alter table course_ai.endpoint_qualification_receipts
  add column if not exists schema_version text not null default 'v1'
    check (schema_version in ('v1', 'v2')),
  add column if not exists prompt_contract_version text not null default 'prompt-v1'
    check (prompt_contract_version ~ '^[a-z0-9._-]{3,64}$');

-- SERVICE_ROLE ONLY: v2 probe staging RPC binding exact `schema_version` and `prompt_contract_version` (F08).
create or replace function course_ai.service_record_qualification_probe_v2(
  p_run_id uuid,
  p_endpoint_id text,
  p_actor_user_id uuid,
  p_probe_key text,
  p_probe_result jsonb,
  p_exact_endpoint_slug text default null,
  p_region_or_tier text default null,
  p_safety_retention boolean default false,
  p_schema_fingerprint text default null,
  p_verified_zdr_status text default 'standard_zdr',
  p_account_guardrail_id text default null,
  p_byok_private_policy text default 'none',
  p_schema_version text default 'v2',
  p_prompt_contract_version text default 'prompt-v5.1-v2'
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_schema_ver text := case when p_schema_version is null then 'v2' else btrim(p_schema_version) end;
  v_prompt_ver text := case when p_prompt_contract_version is null then 'prompt-v5.1-v2' else btrim(p_prompt_contract_version) end;
  v_base jsonb;
  v_run_id uuid;
  v_existing course_ai.endpoint_qualification_runs;
begin
  if v_schema_ver not in ('v1', 'v2')
     or v_prompt_ver !~ '^[a-z0-9._-]{3,64}$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if p_run_id is not null then
    select * into v_existing
      from course_ai.endpoint_qualification_runs
     where run_id = p_run_id
     for update;
    if found and (
      v_existing.schema_version is distinct from v_schema_ver
      or v_existing.prompt_contract_version is distinct from v_prompt_ver
    ) then
      return jsonb_build_object('error', 'qualification_run_contract_mismatch');
    end if;
  end if;

  v_base := course_ai.service_record_qualification_probe(
    p_run_id,
    p_endpoint_id,
    p_actor_user_id,
    p_probe_key,
    p_probe_result,
    p_exact_endpoint_slug,
    p_region_or_tier,
    p_safety_retention,
    p_schema_fingerprint,
    p_verified_zdr_status,
    p_account_guardrail_id,
    p_byok_private_policy
  );

  if v_base is null or v_base ? 'error' then
    return v_base;
  end if;

  v_run_id := (v_base->>'runId')::uuid;
  if p_run_id is null and v_run_id is not null then
    update course_ai.endpoint_qualification_runs
       set schema_version = v_schema_ver,
           prompt_contract_version = v_prompt_ver,
           updated_at = clock_timestamp()
     where run_id = v_run_id;
  end if;

  return v_base || jsonb_build_object(
    'schemaVersion', v_schema_ver,
    'promptContractVersion', v_prompt_ver
  );
end;
$$;

revoke all on function course_ai.service_record_qualification_probe_v2(
  uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function course_ai.service_record_qualification_probe_v2(
  uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text, text, text
) to service_role;

create or replace function public.course_ai_service_record_qualification_probe_v2(
  p_run_id uuid,
  p_endpoint_id text,
  p_actor_user_id uuid,
  p_probe_key text,
  p_probe_result jsonb,
  p_exact_endpoint_slug text default null,
  p_region_or_tier text default null,
  p_safety_retention boolean default false,
  p_schema_fingerprint text default null,
  p_verified_zdr_status text default 'standard_zdr',
  p_account_guardrail_id text default null,
  p_byok_private_policy text default 'none',
  p_schema_version text default 'v2',
  p_prompt_contract_version text default 'prompt-v5.1-v2'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.service_record_qualification_probe_v2(
    p_run_id, p_endpoint_id, p_actor_user_id, p_probe_key, p_probe_result,
    p_exact_endpoint_slug, p_region_or_tier, p_safety_retention,
    p_schema_fingerprint, p_verified_zdr_status, p_account_guardrail_id,
    p_byok_private_policy, p_schema_version, p_prompt_contract_version
  );
$$;

revoke all on function public.course_ai_service_record_qualification_probe_v2(
  uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.course_ai_service_record_qualification_probe_v2(
  uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text, text, text
) to service_role;

-- SERVICE_ROLE ONLY: Mints an immutable v2 qualification receipt binding `schema_version` & `prompt_contract_version` (F08).
create or replace function course_ai.service_mint_qualification_receipt_v2(
  p_run_id uuid,
  p_capability_profile jsonb,
  p_supported_parameters jsonb default '[]'::jsonb,
  p_reasoning_behavior jsonb default '{}'::jsonb,
  p_financial_limits jsonb default '{}'::jsonb,
  p_probe_matrix_summary jsonb default '{}'::jsonb,
  p_ttl_days integer default 30
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_run course_ai.endpoint_qualification_runs;
  v_now timestamptz := clock_timestamp();
  v_expires timestamptz;
  v_ttl integer := coalesce(p_ttl_days, 30);
  v_digest text;
  v_receipt_id uuid;
begin
  if p_run_id is null
     or v_ttl not between 1 and 90
     or not course_ai.validate_endpoint_capability_profile(p_capability_profile)
     or p_supported_parameters is null or jsonb_typeof(p_supported_parameters) <> 'array'
     or p_reasoning_behavior is null or jsonb_typeof(p_reasoning_behavior) <> 'object'
     or p_financial_limits is null or jsonb_typeof(p_financial_limits) <> 'object'
     or p_probe_matrix_summary is null or jsonb_typeof(p_probe_matrix_summary) <> 'object' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_run
    from course_ai.endpoint_qualification_runs
   where run_id = p_run_id
   for update;
  if not found then
    return jsonb_build_object('error', 'qualification_run_not_found');
  end if;
  if v_run.status <> 'in_progress' then
    return jsonb_build_object('error', 'qualification_run_not_in_progress', 'status', v_run.status);
  end if;
  if v_run.expires_at <= v_now then
    update course_ai.endpoint_qualification_runs set status = 'expired', updated_at = v_now where run_id = p_run_id;
    return jsonb_build_object('error', 'qualification_run_expired');
  end if;

  if coalesce((v_run.probe_results_json #>> '{probe_1,passed}')::boolean, false) is not true
     or coalesce((v_run.probe_results_json #>> '{probe_2,passed}')::boolean, false) is not true
     or coalesce((v_run.probe_results_json #>> '{probe_3,passed}')::boolean, false) is not true then
    return jsonb_build_object('error', 'incomplete_probe_matrix');
  end if;

  v_expires := v_now + make_interval(days => v_ttl);
  v_digest := encode(sha256(convert_to(jsonb_build_array(
    'qual-receipt-v2', v_run.run_id, v_run.endpoint_id, v_run.provider, v_run.exact_endpoint_slug,
    v_run.region_or_tier, v_run.safety_retention, v_run.model_revision,
    v_run.schema_version, v_run.prompt_contract_version, v_run.schema_fingerprint,
    v_run.retention_policy, v_run.verified_zdr_status, v_run.account_guardrail_id, v_run.byok_private_policy,
    v_run.input_nano_usd_per_token, v_run.output_nano_usd_per_token,
    p_capability_profile, p_supported_parameters, p_reasoning_behavior, p_financial_limits,
    to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )::text, 'UTF8')), 'hex');

  insert into course_ai.endpoint_qualification_receipts (
    run_id, endpoint_id, provider, exact_endpoint_slug, region_or_tier,
    safety_retention, model_revision, schema_version, prompt_contract_version,
    schema_fingerprint, retention_policy,
    verified_zdr_status, account_guardrail_id, byok_private_policy,
    input_nano_usd_per_token, output_nano_usd_per_token,
    supported_parameters, reasoning_behavior, financial_limits,
    capability_profile, probe_matrix_summary,
    qualified_at, expires_at, verified_by, digest_sha256
  ) values (
    v_run.run_id, v_run.endpoint_id, v_run.provider, v_run.exact_endpoint_slug, v_run.region_or_tier,
    v_run.safety_retention, v_run.model_revision, v_run.schema_version, v_run.prompt_contract_version,
    v_run.schema_fingerprint, v_run.retention_policy,
    v_run.verified_zdr_status, v_run.account_guardrail_id, v_run.byok_private_policy,
    v_run.input_nano_usd_per_token, v_run.output_nano_usd_per_token,
    p_supported_parameters, p_reasoning_behavior, p_financial_limits,
    p_capability_profile, p_probe_matrix_summary,
    v_now, v_expires, v_run.actor_user_id, v_digest
  ) returning receipt_id into v_receipt_id;

  update course_ai.endpoint_qualification_runs
     set status = 'completed', updated_at = v_now
   where run_id = p_run_id;

  return jsonb_build_object(
    'receiptId', v_receipt_id,
    'endpointId', v_run.endpoint_id,
    'exactEndpointSlug', v_run.exact_endpoint_slug,
    'schemaVersion', v_run.schema_version,
    'promptContractVersion', v_run.prompt_contract_version,
    'safetyRetention', v_run.safety_retention,
    'digestSha256', v_digest,
    'qualifiedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt', to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;

revoke all on function course_ai.service_mint_qualification_receipt_v2(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  from public, anon, authenticated;
grant execute on function course_ai.service_mint_qualification_receipt_v2(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  to service_role;

create or replace function public.course_ai_service_mint_qualification_receipt_v2(
  p_run_id uuid,
  p_capability_profile jsonb,
  p_supported_parameters jsonb default '[]'::jsonb,
  p_reasoning_behavior jsonb default '{}'::jsonb,
  p_financial_limits jsonb default '{}'::jsonb,
  p_probe_matrix_summary jsonb default '{}'::jsonb,
  p_ttl_days integer default 30
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.service_mint_qualification_receipt_v2(
    p_run_id, p_capability_profile, p_supported_parameters,
    p_reasoning_behavior, p_financial_limits, p_probe_matrix_summary, p_ttl_days
  );
$$;

revoke all on function public.course_ai_service_mint_qualification_receipt_v2(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_mint_qualification_receipt_v2(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  to service_role;
