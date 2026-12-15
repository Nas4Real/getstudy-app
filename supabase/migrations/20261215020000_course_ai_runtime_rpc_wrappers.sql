-- PostgREST-exposed service_role-only wrappers for the private course_ai runtime
-- routing state and budget ledger RPCs. Keeps the course_ai schema unexposed in
-- PostgREST while allowing server-side route handlers authenticating as service_role
-- to read active routing state and execute atomic reserve -> claim -> settle cycles.

create function public.course_ai_get_active_routing_state(
  p_environment text default 'local',
  p_user_id uuid default null,
  p_period_key text default null
) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.get_active_routing_state(p_environment, p_user_id, p_period_key);
$$;
revoke all on function public.course_ai_get_active_routing_state(text, uuid, text) from public, anon, authenticated;
grant execute on function public.course_ai_get_active_routing_state(text, uuid, text) to service_role;

create function public.course_ai_reserve_attempt(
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
language sql volatile security invoker set search_path = '' as $$
  select course_ai.reserve_attempt(
    p_user_id, p_run_id, p_job_id, p_endpoint_id, p_capability, p_quota_group,
    p_period_key, p_payload_sha256, p_idempotency_key, p_est_input_tokens, p_est_output_tokens
  );
$$;
revoke all on function public.course_ai_reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.course_ai_reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer) to service_role;

create function public.course_ai_claim_dispatch(
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.claim_dispatch(p_attempt_id, p_user_id);
$$;
revoke all on function public.course_ai_claim_dispatch(uuid, uuid) from public, anon, authenticated;
grant execute on function public.course_ai_claim_dispatch(uuid, uuid) to service_role;

create function public.course_ai_settle_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer default null,
  p_retry_after_sec integer default null
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens, p_outcome, p_http_status, p_retry_after_sec
  );
$$;
revoke all on function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer) from public, anon, authenticated;
grant execute on function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer) to service_role;
