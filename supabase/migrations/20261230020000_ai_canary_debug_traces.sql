-- GetStudy CANARY Full Diagnostic Trace Capture (Additive, Self-Expiring, Fail-Closed on GO)
--
-- Purpose:
--   During CANARY / local / staging testing, record complete per-request diagnostic traces
--   (prompt, input context, routing/TurnPlan decision, retrieved passages summary, model/provider,
--   token/cost breakdown, raw model output, final student response, stage timings, and attempts)
--   so owners can troubleshoot live behavior directly in /admin/ai/traces.
--
-- Hard Security & Privacy Invariants:
--   1. Stored strictly in private schema `course_ai.canary_debug_traces` with FORCE ROW LEVEL SECURITY
--      and zero privileges for public, anon, or authenticated.
--   2. DB-level fail-closed posture gate:
--      - If `course_ai.release_posture.posture = 'GO'` for the target environment, the writer
--        IMMEDIATELY returns without persisting anything.
--      - In `production`, capture ONLY runs when `posture = 'CANARY'` AND `p_owner_id` is an active
--        row in `course_ai.canary_allowlist` (non-canary accounts NEVER have prompts/outputs stored).
--   3. Automatic 14-day TTL (`expires_at`) + bounded 500-row cap + explicit admin clear RPC
--      (`ai.config.publish` + immutable `course_ai.admin_audit_events` entry).
--   4. Admin read RPC enforces zero-oracle 404 for non-admins (`ai.config.read`) and 403 for
--      admins lacking `ai.usage.account.read`.

create table if not exists course_ai.canary_debug_traces (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default (clock_timestamp() + interval '14 days'),
  correlation_id text not null check (length(btrim(correlation_id)) between 1 and 128),
  owner_id uuid not null,
  conversation_id uuid,
  environment text not null check (environment in ('local', 'staging', 'production')),
  release_posture text not null check (release_posture in ('NO_GO', 'CANARY', 'GO')),
  route_event text not null check (length(btrim(route_event)) between 1 and 80),
  route_intent text check (route_intent is null or length(route_intent) <= 80),
  outcome text not null check (outcome in ('ok', 'fallback', 'denied', 'error')),
  failure_code text check (failure_code is null or length(failure_code) <= 80),
  route_tier text check (route_tier is null or route_tier in ('local', 'affordable', 'premium')),
  active_profile text check (active_profile is null or length(active_profile) <= 40),
  endpoint_id text check (endpoint_id is null or length(endpoint_id) <= 128),
  model_revision text check (model_revision is null or length(model_revision) <= 160),
  provider_name text check (provider_name is null or length(provider_name) <= 120),
  schema_version text check (schema_version is null or length(schema_version) <= 24),
  active_skill text check (active_skill is null or length(active_skill) <= 64),
  detected_language text check (detected_language is null or length(detected_language) <= 16),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  reasoning_output_tokens integer not null default 0 check (reasoning_output_tokens >= 0),
  cached_input_tokens integer not null default 0 check (cached_input_tokens >= 0),
  settled_micro_usd bigint not null default 0 check (settled_micro_usd >= 0),
  total_ms integer not null default 0 check (total_ms >= 0),
  prompt_text text check (prompt_text is null or length(prompt_text) <= 4000),
  input_context jsonb not null default '{}'::jsonb,
  system_prompt_meta jsonb not null default '{}'::jsonb,
  raw_model_output text check (raw_model_output is null or length(raw_model_output) <= 24000),
  response_payload jsonb not null default '{}'::jsonb,
  stages jsonb not null default '[]'::jsonb,
  attempts jsonb not null default '[]'::jsonb
);

alter table course_ai.canary_debug_traces enable row level security;
alter table course_ai.canary_debug_traces force row level security;
revoke all on table course_ai.canary_debug_traces from public, anon, authenticated, service_role;

create index if not exists canary_debug_traces_created_idx
  on course_ai.canary_debug_traces (created_at desc, id desc);
create index if not exists canary_debug_traces_owner_created_idx
  on course_ai.canary_debug_traces (owner_id, created_at desc);
create index if not exists canary_debug_traces_expires_idx
  on course_ai.canary_debug_traces (expires_at);

-- Helper: bounded JSONB coercion so oversized debug blobs never throw or bloat storage.
create or replace function security_internal.bound_debug_jsonb(
  p_value jsonb,
  p_max_bytes integer,
  p_fallback jsonb
) returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_val jsonb := coalesce(p_value, p_fallback);
begin
  if octet_length(v_val::text) <= p_max_bytes then
    return v_val;
  end if;
  return jsonb_build_object(
    '_truncated', true,
    'originalBytes', octet_length(v_val::text),
    'preview', left(v_val::text, greatest(256, least(p_max_bytes - 128, 4000)))
  );
end $$;

revoke all on function security_internal.bound_debug_jsonb(jsonb, integer, jsonb)
  from public, anon, authenticated, service_role;

-- Service-role-only writer with hard DB-level posture & canary allowlist gate.
create or replace function security_internal.record_ai_canary_debug_trace(
  p_correlation_id text,
  p_owner_id uuid,
  p_conversation_id uuid default null,
  p_environment text default 'local',
  p_route_event text default 'ask',
  p_route_intent text default null,
  p_outcome text default 'ok',
  p_failure_code text default null,
  p_route_tier text default null,
  p_active_profile text default null,
  p_endpoint_id text default null,
  p_model_revision text default null,
  p_provider_name text default null,
  p_schema_version text default null,
  p_active_skill text default null,
  p_detected_language text default null,
  p_input_tokens integer default 0,
  p_output_tokens integer default 0,
  p_reasoning_output_tokens integer default 0,
  p_cached_input_tokens integer default 0,
  p_settled_micro_usd bigint default 0,
  p_total_ms integer default 0,
  p_prompt_text text default null,
  p_input_context jsonb default '{}'::jsonb,
  p_system_prompt_meta jsonb default '{}'::jsonb,
  p_raw_model_output text default null,
  p_response_payload jsonb default '{}'::jsonb,
  p_stages jsonb default '[]'::jsonb,
  p_attempts jsonb default '[]'::jsonb
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_env text := coalesce(nullif(btrim(p_environment), ''), 'local');
  v_posture text;
  v_canary_ok boolean := false;
  v_trace_id uuid;
  v_outcome text := case when p_outcome in ('ok', 'fallback', 'denied', 'error') then p_outcome else 'error' end;
  v_tier text := case when p_route_tier in ('local', 'affordable', 'premium') then p_route_tier else null end;
begin
  if p_owner_id is null
     or p_correlation_id is null
     or length(btrim(p_correlation_id)) = 0
     or v_env not in ('local', 'staging', 'production') then
    return null;
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = v_env;
  v_posture := coalesce(v_posture, 'NO_GO');

  -- HARD FAIL-CLOSED PRIVACY GATE: NEVER persist raw prompt/output traces in GO mode!
  if v_posture = 'GO' then
    return null;
  end if;

  -- In production, ONLY capture for explicitly allowlisted active CANARY accounts while posture = 'CANARY'.
  if v_env = 'production' then
    if v_posture <> 'CANARY' then
      return null;
    end if;
    select exists(
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = 'production'
         and ca.user_id = p_owner_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return null;
    end if;
  end if;

  insert into course_ai.canary_debug_traces (
    correlation_id,
    owner_id,
    conversation_id,
    environment,
    release_posture,
    route_event,
    route_intent,
    outcome,
    failure_code,
    route_tier,
    active_profile,
    endpoint_id,
    model_revision,
    provider_name,
    schema_version,
    active_skill,
    detected_language,
    input_tokens,
    output_tokens,
    reasoning_output_tokens,
    cached_input_tokens,
    settled_micro_usd,
    total_ms,
    prompt_text,
    input_context,
    system_prompt_meta,
    raw_model_output,
    response_payload,
    stages,
    attempts
  ) values (
    left(btrim(p_correlation_id), 128),
    p_owner_id,
    p_conversation_id,
    v_env,
    v_posture,
    left(coalesce(nullif(btrim(p_route_event), ''), 'ask'), 80),
    left(nullif(btrim(coalesce(p_route_intent, '')), ''), 80),
    v_outcome,
    left(nullif(btrim(coalesce(p_failure_code, '')), ''), 80),
    v_tier,
    left(nullif(btrim(coalesce(p_active_profile, '')), ''), 40),
    left(nullif(btrim(coalesce(p_endpoint_id, '')), ''), 128),
    left(nullif(btrim(coalesce(p_model_revision, '')), ''), 160),
    left(nullif(btrim(coalesce(p_provider_name, '')), ''), 120),
    left(nullif(btrim(coalesce(p_schema_version, '')), ''), 24),
    left(nullif(btrim(coalesce(p_active_skill, '')), ''), 64),
    left(nullif(btrim(coalesce(p_detected_language, '')), ''), 16),
    greatest(0, coalesce(p_input_tokens, 0)),
    greatest(0, coalesce(p_output_tokens, 0)),
    greatest(0, coalesce(p_reasoning_output_tokens, 0)),
    greatest(0, coalesce(p_cached_input_tokens, 0)),
    greatest(0, coalesce(p_settled_micro_usd, 0)),
    greatest(0, coalesce(p_total_ms, 0)),
    case when p_prompt_text is null then null else left(p_prompt_text, 4000) end,
    security_internal.bound_debug_jsonb(p_input_context, 16384, '{}'::jsonb),
    security_internal.bound_debug_jsonb(p_system_prompt_meta, 8192, '{}'::jsonb),
    case when p_raw_model_output is null then null else left(p_raw_model_output, 24000) end,
    security_internal.bound_debug_jsonb(p_response_payload, 24576, '{}'::jsonb),
    security_internal.bound_debug_jsonb(
      case when jsonb_typeof(coalesce(p_stages, '[]'::jsonb)) = 'array' then p_stages else '[]'::jsonb end,
      8192,
      '[]'::jsonb
    ),
    security_internal.bound_debug_jsonb(
      case when jsonb_typeof(coalesce(p_attempts, '[]'::jsonb)) = 'array' then p_attempts else '[]'::jsonb end,
      16384,
      '[]'::jsonb
    )
  ) returning id into v_trace_id;

  -- Keep retention strictly bounded: prune expired rows and keep at most 500 newest canary traces.
  delete from course_ai.canary_debug_traces
   where expires_at < clock_timestamp()
      or id in (
        select id
          from course_ai.canary_debug_traces
         order by created_at desc, id desc
         offset 500
      );

  return v_trace_id;
end $$;

revoke all on function security_internal.record_ai_canary_debug_trace(
  text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text,
  integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function security_internal.record_ai_canary_debug_trace(
  text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text,
  integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb
) to service_role;

create or replace function public.record_ai_canary_debug_trace(
  p_correlation_id text,
  p_owner_id uuid,
  p_conversation_id uuid default null,
  p_environment text default 'local',
  p_route_event text default 'ask',
  p_route_intent text default null,
  p_outcome text default 'ok',
  p_failure_code text default null,
  p_route_tier text default null,
  p_active_profile text default null,
  p_endpoint_id text default null,
  p_model_revision text default null,
  p_provider_name text default null,
  p_schema_version text default null,
  p_active_skill text default null,
  p_detected_language text default null,
  p_input_tokens integer default 0,
  p_output_tokens integer default 0,
  p_reasoning_output_tokens integer default 0,
  p_cached_input_tokens integer default 0,
  p_settled_micro_usd bigint default 0,
  p_total_ms integer default 0,
  p_prompt_text text default null,
  p_input_context jsonb default '{}'::jsonb,
  p_system_prompt_meta jsonb default '{}'::jsonb,
  p_raw_model_output text default null,
  p_response_payload jsonb default '{}'::jsonb,
  p_stages jsonb default '[]'::jsonb,
  p_attempts jsonb default '[]'::jsonb
) returns uuid
language sql
volatile
security invoker
set search_path = ''
as $$
  select security_internal.record_ai_canary_debug_trace(
    p_correlation_id, p_owner_id, p_conversation_id, p_environment, p_route_event, p_route_intent,
    p_outcome, p_failure_code, p_route_tier, p_active_profile, p_endpoint_id, p_model_revision,
    p_provider_name, p_schema_version, p_active_skill, p_detected_language,
    p_input_tokens, p_output_tokens, p_reasoning_output_tokens, p_cached_input_tokens,
    p_settled_micro_usd, p_total_ms, p_prompt_text, p_input_context, p_system_prompt_meta,
    p_raw_model_output, p_response_payload, p_stages, p_attempts
  );
$$;

revoke all on function public.record_ai_canary_debug_trace(
  text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text,
  integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.record_ai_canary_debug_trace(
  text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text,
  integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb
) to service_role;

-- Admin read RPC: zero-oracle 404 for non-admins, 403 without `ai.usage.account.read`.
create or replace function course_ai.admin_list_canary_traces(
  p_limit integer default 50,
  p_outcome text default null,
  p_search text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_outcome text := nullif(btrim(coalesce(p_outcome, '')), '');
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_search_pattern text;
  v_traces jsonb := '[]'::jsonb;
  v_total bigint := 0;
  v_prod_posture text := 'NO_GO';
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.account.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if v_outcome is not null and v_outcome not in ('ok', 'fallback', 'denied', 'error') then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if v_search is not null then
    v_search := left(v_search, 120);
    v_search_pattern := '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  select rp.posture
    into v_prod_posture
    from course_ai.release_posture rp
   where rp.environment = 'production';
  v_prod_posture := coalesce(v_prod_posture, 'NO_GO');

  select count(*)
    into v_total
    from course_ai.canary_debug_traces t
   where t.expires_at > clock_timestamp()
     and (v_outcome is null or t.outcome = v_outcome)
     and (
       v_search_pattern is null
       or t.correlation_id ilike v_search_pattern escape '\'
       or coalesce(t.route_event, '') ilike v_search_pattern escape '\'
       or coalesce(t.route_intent, '') ilike v_search_pattern escape '\'
       or coalesce(t.endpoint_id, '') ilike v_search_pattern escape '\'
       or coalesce(t.model_revision, '') ilike v_search_pattern escape '\'
       or coalesce(t.failure_code, '') ilike v_search_pattern escape '\'
       or coalesce(t.prompt_text, '') ilike v_search_pattern escape '\'
     );

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', row_data.id,
        'createdAt', row_data.created_at,
        'expiresAt', row_data.expires_at,
        'correlationId', row_data.correlation_id,
        'ownerId', row_data.owner_id,
        'ownerName', row_data.owner_name,
        'conversationId', row_data.conversation_id,
        'environment', row_data.environment,
        'releasePosture', row_data.release_posture,
        'routeEvent', row_data.route_event,
        'routeIntent', row_data.route_intent,
        'outcome', row_data.outcome,
        'failureCode', row_data.failure_code,
        'routeTier', row_data.route_tier,
        'activeProfile', row_data.active_profile,
        'endpointId', row_data.endpoint_id,
        'modelRevision', row_data.model_revision,
        'providerName', row_data.provider_name,
        'schemaVersion', row_data.schema_version,
        'activeSkill', row_data.active_skill,
        'detectedLanguage', row_data.detected_language,
        'inputTokens', row_data.input_tokens,
        'outputTokens', row_data.output_tokens,
        'reasoningOutputTokens', row_data.reasoning_output_tokens,
        'cachedInputTokens', row_data.cached_input_tokens,
        'settledMicroUsd', row_data.settled_micro_usd,
        'totalMs', row_data.total_ms,
        'promptText', row_data.prompt_text,
        'inputContext', row_data.input_context,
        'systemPromptMeta', row_data.system_prompt_meta,
        'rawModelOutput', row_data.raw_model_output,
        'responsePayload', row_data.response_payload,
        'stages', row_data.stages,
        'attempts', row_data.attempts
      )
      order by row_data.created_at desc, row_data.id desc
    ),
    '[]'::jsonb
  )
    into v_traces
    from (
      select
        t.*,
        coalesce(
          nullif(btrim(u.raw_user_meta_data->>'full_name'), ''),
          nullif(split_part(coalesce(u.email, ''), '@', 1), '')
        ) as owner_name
      from course_ai.canary_debug_traces t
      left join auth.users u on u.id = t.owner_id
      where t.expires_at > clock_timestamp()
        and (v_outcome is null or t.outcome = v_outcome)
        and (
          v_search_pattern is null
          or t.correlation_id ilike v_search_pattern escape '\'
          or coalesce(t.route_event, '') ilike v_search_pattern escape '\'
          or coalesce(t.route_intent, '') ilike v_search_pattern escape '\'
          or coalesce(t.endpoint_id, '') ilike v_search_pattern escape '\'
          or coalesce(t.model_revision, '') ilike v_search_pattern escape '\'
          or coalesce(t.failure_code, '') ilike v_search_pattern escape '\'
          or coalesce(t.prompt_text, '') ilike v_search_pattern escape '\'
        )
      order by t.created_at desc, t.id desc
      limit v_limit
    ) row_data;

  return jsonb_build_object(
    'traces', v_traces,
    'totalCount', v_total,
    'productionPosture', v_prod_posture,
    'captureActiveInProduction', (v_prod_posture = 'CANARY')
  );
end $$;

revoke all on function course_ai.admin_list_canary_traces(integer, text, text) from public, anon, service_role;
grant execute on function course_ai.admin_list_canary_traces(integer, text, text) to authenticated;

create or replace function public.course_ai_admin_list_canary_traces(
  p_limit integer default 50,
  p_outcome text default null,
  p_search text default null
) returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select course_ai.admin_list_canary_traces(p_limit, p_outcome, p_search);
$$;

revoke all on function public.course_ai_admin_list_canary_traces(integer, text, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_list_canary_traces(integer, text, text) to authenticated;

-- Admin clear RPC: requires live admin session (`live_account_actor()` / aal2 when MFA enrolled)
-- with `ai.config.publish` permission + appends immutable audit event.
create or replace function course_ai.admin_clear_canary_traces(
  p_reason text default 'Cleared canary debug traces'
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_reason text := left(coalesce(nullif(btrim(p_reason), ''), 'Cleared canary debug traces'), 500);
  v_deleted integer := 0;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.config.publish');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  -- Explicit WHERE clause required by Supabase PostgREST pg_safeupdate.
  delete from course_ai.canary_debug_traces where id is not null;
  get diagnostics v_deleted = row_count;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'canary_traces.clear', 'canary_debug_traces', 'all',
    null, v_reason,
    jsonb_build_object('deletedCount', v_deleted)
  );

  return jsonb_build_object('deletedCount', v_deleted);
end $$;

revoke all on function course_ai.admin_clear_canary_traces(text) from public, anon, service_role;
grant execute on function course_ai.admin_clear_canary_traces(text) to authenticated;

create or replace function public.course_ai_admin_clear_canary_traces(
  p_reason text default 'Cleared canary debug traces'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select course_ai.admin_clear_canary_traces(p_reason);
$$;

revoke all on function public.course_ai_admin_clear_canary_traces(text) from public, anon, service_role;
grant execute on function public.course_ai_admin_clear_canary_traces(text) to authenticated;
