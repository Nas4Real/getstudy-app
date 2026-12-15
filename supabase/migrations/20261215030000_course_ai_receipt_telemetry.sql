-- Sprint 1 (T1.8 / BUG-06 / F03, F69, F72): Additive gateway receipt telemetry columns
-- and 11-arg overload of course_ai.settle_attempt / public.course_ai_settle_attempt.
-- Preserves exact 7-arg signatures and grants for 100% backward compatibility.
-- Source-independent accounting: stores opaque counts, micro-USD, and revision identifiers only (zero raw student text).

alter table course_ai.ledger_attempts
  add column if not exists reported_micro_usd bigint
    check (reported_micro_usd is null or reported_micro_usd >= 0),
  add column if not exists served_model_revision text
    check (served_model_revision is null or (length(btrim(served_model_revision)) between 1 and 160)),
  add column if not exists cached_input_tokens integer
    check (cached_input_tokens is null or cached_input_tokens >= 0),
  add column if not exists reasoning_output_tokens integer
    check (reasoning_output_tokens is null or reasoning_output_tokens >= 0),
  add column if not exists model_revision_drift boolean not null default false,
  add column if not exists suspicious_zero_cost boolean not null default false;

create or replace function course_ai.settle_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer,
  p_reported_micro_usd bigint,
  p_served_model_revision text,
  p_cached_input_tokens integer,
  p_reasoning_output_tokens integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_res jsonb;
  v_clean_model text := nullif(btrim(coalesce(p_served_model_revision, '')), '');
  v_requested_model text;
  v_drift boolean := false;
  v_zero_cost boolean := false;
begin
  if (p_reported_micro_usd is not null and p_reported_micro_usd < 0)
     or (p_cached_input_tokens is not null and p_cached_input_tokens < 0)
     or (p_reasoning_output_tokens is not null and p_reasoning_output_tokens < 0)
     or (v_clean_model is not null and length(v_clean_model) > 160) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_res := course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec
  );

  if v_res ? 'error' or coalesce((v_res->>'idempotent')::boolean, false) then
    return v_res;
  end if;

  if p_outcome = 'settled' then
    select ep.model_revision into v_requested_model
      from course_ai.ledger_attempts a
      join course_ai.endpoint_approvals ep on ep.endpoint_id = a.endpoint_id
     where a.attempt_id = p_attempt_id;

    v_drift := v_clean_model is not null and v_requested_model is not null and v_clean_model <> v_requested_model;
    v_zero_cost := coalesce(p_reported_micro_usd = 0, false) and (coalesce(p_input_tokens, 0) + coalesce(p_output_tokens, 0)) > 0;

    update course_ai.ledger_attempts
       set reported_micro_usd = p_reported_micro_usd,
           served_model_revision = v_clean_model,
           cached_input_tokens = p_cached_input_tokens,
           reasoning_output_tokens = p_reasoning_output_tokens,
           model_revision_drift = v_drift,
           suspicious_zero_cost = v_zero_cost
     where attempt_id = p_attempt_id;

    return v_res || jsonb_build_object(
      'reportedMicroUsd', p_reported_micro_usd,
      'servedModelRevision', v_clean_model,
      'cachedInputTokens', p_cached_input_tokens,
      'reasoningOutputTokens', p_reasoning_output_tokens,
      'modelRevisionDrift', v_drift,
      'suspiciousZeroCost', v_zero_cost
    );
  end if;

  return v_res;
end $$;

revoke all on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) from public, anon, authenticated;
grant execute on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) to service_role;

create or replace function public.course_ai_settle_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer,
  p_reported_micro_usd bigint,
  p_served_model_revision text,
  p_cached_input_tokens integer,
  p_reasoning_output_tokens integer
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens
  );
$$;

revoke all on function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) from public, anon, authenticated;
grant execute on function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer) to service_role;
