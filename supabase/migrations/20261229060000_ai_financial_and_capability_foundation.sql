-- GetStudy AI Master Plan v4.2 (PR 2A): Database & Financial Foundation
--
-- Audit guarantees enforced:
--   F01 / F09 / A01: Service-role-only atomic `admin_probe` ledger accounting participating in
--     `global_cap_micro_usd` + `shared_pool_micro_usd` + dedicated `daily_probe_cap_micro_usd`,
--     completely isolated from student `account_*` balance tables, `rate_denial` dim 2, and
--     per-account student usage views. Authenticated admins ONLY call `admin_authorize_probe_request`
--     (RBAC + live aal2 + kill switches + 5/min rate limit); zero client write access to settlement.
--   F04 / F11 / A02 / A08: Server-owned `endpoint_qualification_runs` staging table, append-only
--     immutable `endpoint_qualification_receipts`, distinct `provider` (response display name) vs
--     `exact_endpoint_slug` (OpenRouter routing tag) + `safety_retention` + strict
--     `validate_endpoint_capability_profile(jsonb)`.
--   F05 / F12: Preserve 17-arg `admin_upsert_endpoint` (`v1`) signature while invalidating
--     `capability_profile` and `qualification_receipt_id` on any security-relevant edit; add
--     additive `admin_upsert_endpoint_v2` verifying server-issued receipts (never trusting client
--     capability/digest blobs).
--   F02: Serialize under `SHARE ROW EXCLUSIVE` locks; upgrade `review_binding` to `'studio-review-v2'`
--     hashing explicit columns (excl. `updated_at`) across all 4 routing slots; seed parity-preserving
--     baseline `capability_profile` on the 4 live endpoints matching `94a3444` behavior; refresh
--     `evaluated_binding` ONLY for pre-captured currently active `review_current = true` revisions.
--   F03 / A07 / A11: Dual-tier `admit_for_run` (`lean` hard lock, strict per-tier backup failover,
--     receipt expiry check, zero post-dispatch downgrade), 49 KB `validate_studio_config_json` with
--     `v83Policy` + escalation slot checks, upgraded `get_active_routing_state` & `admin_overview`,
--     and additive `record_ai_run_stage_metric_v2` + `admin_stage_metrics_summary`.

-- ============================================================================
-- 1. BUDGET POLICY DAILY PROBE CAP & LEDGER ACCOUNTING SCOPE (F01 / F09 / A01)
-- ============================================================================

alter table course_ai.budget_policies
  add column if not exists daily_probe_cap_micro_usd bigint not null default 250000
    check (daily_probe_cap_micro_usd >= 0);

alter table course_ai.ledger_attempts
  add column if not exists accounting_scope text not null default 'student'
    check (accounting_scope in ('student', 'admin_probe'));

create index if not exists course_ai_ledger_admin_probe_created_idx
  on course_ai.ledger_attempts (created_at desc)
  where accounting_scope = 'admin_probe';

-- Pool-only balance delta helper for `accounting_scope = 'admin_probe'` (never touches student account tables).
create or replace function course_ai.apply_pool_balance_delta(
  p_period_key text,
  p_quota_group text,
  p_settled_delta bigint,
  p_attempt_hold_delta bigint,
  p_envelope_hold_delta bigint
) returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_settled_delta <> 0 then
    insert into course_ai.pool_period_settled (period_key, quota_group, settled_micro_usd)
    values (p_period_key, p_quota_group, 0)
    on conflict (period_key, quota_group) do nothing;

    update course_ai.pool_period_settled
       set settled_micro_usd = settled_micro_usd + p_settled_delta,
           updated_at = clock_timestamp()
     where period_key = p_period_key
       and quota_group = p_quota_group;
  end if;

  if p_attempt_hold_delta <> 0 or p_envelope_hold_delta <> 0 then
    update course_ai.pool_active_holds
       set reserved_attempts_micro_usd = reserved_attempts_micro_usd + p_attempt_hold_delta,
           unclaimed_envelopes_micro_usd = unclaimed_envelopes_micro_usd + p_envelope_hold_delta,
           updated_at = clock_timestamp()
     where quota_group = p_quota_group;
  end if;
end $$;

revoke all on function course_ai.apply_pool_balance_delta(text, text, bigint, bigint, bigint)
  from public, anon, authenticated, service_role;

-- Update ledger balance trigger so `admin_probe` posts ONLY to `pool_*` tables (A01).
create or replace function course_ai.sync_ledger_attempt_balances()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old_settled bigint := 0;
  v_new_settled bigint := 0;
  v_old_hold bigint := 0;
  v_new_hold bigint := 0;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    if old.dispatch_state = 'settled' then
      v_old_settled := old.settled_micro_usd;
    elsif old.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then
      v_old_hold := old.reserved_micro_usd;
    end if;
  end if;

  if tg_op in ('INSERT', 'UPDATE') then
    if new.dispatch_state = 'settled' then
      v_new_settled := new.settled_micro_usd;
    elsif new.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then
      v_new_hold := new.reserved_micro_usd;
    end if;
  end if;

  if tg_op = 'INSERT' then
    if v_new_settled <> 0 or v_new_hold <> 0 then
      if new.accounting_scope = 'admin_probe' then
        perform course_ai.apply_pool_balance_delta(new.period_key, new.quota_group, v_new_settled, v_new_hold, 0);
      else
        perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, v_new_settled, v_new_hold, 0);
      end if;
    end if;
    return null;
  end if;

  if tg_op = 'DELETE' then
    if v_old_settled <> 0 or v_old_hold <> 0 then
      if old.accounting_scope = 'admin_probe' then
        perform course_ai.apply_pool_balance_delta(old.period_key, old.quota_group, -v_old_settled, -v_old_hold, 0);
      else
        perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, -v_old_settled, -v_old_hold, 0);
      end if;
    end if;
    return null;
  end if;

  -- UPDATE fast path when routing key & accounting scope are unchanged
  if old.period_key = new.period_key
     and old.user_id = new.user_id
     and old.quota_group = new.quota_group
     and old.accounting_scope = new.accounting_scope then
    if v_new_settled = v_old_settled and v_new_hold = v_old_hold then
      return null;
    end if;
    if new.accounting_scope = 'admin_probe' then
      perform course_ai.apply_pool_balance_delta(
        new.period_key, new.quota_group,
        v_new_settled - v_old_settled,
        v_new_hold - v_old_hold,
        0
      );
    else
      perform course_ai.apply_balance_delta(
        new.period_key, new.user_id, new.quota_group,
        v_new_settled - v_old_settled,
        v_new_hold - v_old_hold,
        0
      );
    end if;
    return null;
  end if;

  -- Key columns or accounting_scope changed: reverse OLD, apply NEW
  if v_old_settled <> 0 or v_old_hold <> 0 then
    if old.accounting_scope = 'admin_probe' then
      perform course_ai.apply_pool_balance_delta(old.period_key, old.quota_group, -v_old_settled, -v_old_hold, 0);
    else
      perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, -v_old_settled, -v_old_hold, 0);
    end if;
  end if;
  if v_new_settled <> 0 or v_new_hold <> 0 then
    if new.accounting_scope = 'admin_probe' then
      perform course_ai.apply_pool_balance_delta(new.period_key, new.quota_group, v_new_settled, v_new_hold, 0);
    else
      perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, v_new_settled, v_new_hold, 0);
    end if;
  end if;
  return null;
end $$;

revoke all on function course_ai.sync_ledger_attempt_balances() from public, anon, authenticated, service_role;

-- Update rate_denial so `admin_probe` attempts do NOT count against dim 2 (`user_id = who`) personal student rate limits (A01).
create or replace function course_ai.rate_denial(
  ep course_ai.endpoint_approvals,
  pol course_ai.budget_policies,
  who uuid,
  tokens bigint,
  claiming uuid
) returns text
language sql
stable
set search_path = ''
as $$
  with pending as (
    select
      a.endpoint_id,
      a.user_id,
      a.accounting_scope,
      a.provider_at_reserve,
      a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') as occupied,
      true as recent,
      greatest(a.est_input_tokens::bigint + a.est_output_tokens, a.input_tokens::bigint + a.output_tokens) as cost
    from course_ai.ledger_attempts a
    where greatest(a.created_at, a.dispatched_at) > statement_timestamp() - interval '60 seconds'
      and a.dispatch_state <> 'released'
      and a.attempt_id is distinct from claiming
    union all
    select
      a.endpoint_id,
      a.user_id,
      a.accounting_scope,
      a.provider_at_reserve,
      true as occupied,
      false as recent,
      greatest(a.est_input_tokens::bigint + a.est_output_tokens, a.input_tokens::bigint + a.output_tokens) as cost
    from course_ai.ledger_attempts a
    where a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
      and greatest(a.created_at, a.dispatched_at) <= statement_timestamp() - interval '60 seconds'
      and a.attempt_id is distinct from claiming
  ),
  usage as (
    select
      dimension,
      count(*) filter (where occupied) as slots,
      count(*) filter (where recent) as rpm,
      coalesce(sum(cost) filter (where recent), 0) as tpm
    from pending
    cross join lateral (values
      (1, endpoint_id = ep.endpoint_id),
      (2, user_id = who and accounting_scope = 'student'),
      (3, provider_at_reserve is null or provider_at_reserve = ep.provider),
      (4, true)
    ) scope(dimension, applies)
    where applies
    group by dimension
  )
  select case
    when coalesce(slots, 0) >= concurrency_cap then 'concurrency_limit_reached'
    when coalesce(rpm, 0) >= rpm_cap then 'rpm_limit_reached'
    else 'tpm_limit_reached'
  end
  from (values
    (1, ep.max_concurrency, ep.max_rpm, ep.max_tpm),
    (2, pol.account_concurrency, pol.account_rpm, pol.account_tpm),
    (3, pol.provider_concurrency, pol.provider_rpm, pol.provider_tpm),
    (4, pol.global_concurrency, pol.global_rpm, pol.global_tpm)
  ) caps(dimension, concurrency_cap, rpm_cap, tpm_cap)
  left join usage using (dimension)
  where coalesce(slots, 0) >= concurrency_cap
     or coalesce(rpm, 0) >= rpm_cap
     or coalesce(tpm, 0) + tokens > tpm_cap
  order by dimension
  limit 1
$$;

revoke all on function course_ai.rate_denial(course_ai.endpoint_approvals, course_ai.budget_policies, uuid, bigint, uuid)
  from public, anon, authenticated, service_role;

-- Update admin_set_budget_policy in-place (preserving exact 7-arg signature) to carry forward `daily_probe_cap_micro_usd`.
create or replace function course_ai.admin_set_budget_policy(
  p_period_key text,
  p_global_cap_micro_usd bigint,
  p_student_pool_micro_usd bigint,
  p_shared_pool_micro_usd bigint,
  p_default_account_cap_micro_usd bigint,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_prev course_ai.budget_policies;
  v_has_prev boolean := false;
  v_policy_id uuid;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.budget.manage');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_global_cap_micro_usd is null or p_global_cap_micro_usd < 0
     or p_student_pool_micro_usd is null or p_student_pool_micro_usd < 0
     or p_shared_pool_micro_usd is null or p_shared_pool_micro_usd < 0
     or p_default_account_cap_micro_usd is null or p_default_account_cap_micro_usd < 0
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if (p_student_pool_micro_usd::numeric + p_shared_pool_micro_usd::numeric) > p_global_cap_micro_usd::numeric
     or p_default_account_cap_micro_usd > p_student_pool_micro_usd then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('budget_pool_bounds_invalid'));
  end if;

  if p_global_cap_micro_usd > 0 and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));

  select * into v_prev
    from course_ai.budget_policies
   where period_key = p_period_key and active
   for update;
  v_has_prev := found;

  if v_has_prev then
    update course_ai.budget_policies
       set active = false
     where policy_id = v_prev.policy_id;
  end if;

  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, daily_probe_cap_micro_usd, active, approved_by, approved_at,
    runtime_environment,
    account_rpm, account_tpm, account_concurrency,
    provider_rpm, provider_tpm, provider_concurrency,
    global_rpm, global_tpm, global_concurrency
  ) values (
    p_period_key, p_global_cap_micro_usd, p_student_pool_micro_usd, p_shared_pool_micro_usd,
    p_default_account_cap_micro_usd,
    case when v_has_prev then v_prev.daily_probe_cap_micro_usd else 250000 end,
    true, v_uid::text, statement_timestamp(),
    case when v_has_prev then v_prev.runtime_environment else null end,
    case when v_has_prev then v_prev.account_rpm else 0 end,
    case when v_has_prev then v_prev.account_tpm else 0 end,
    case when v_has_prev then v_prev.account_concurrency else 0 end,
    case when v_has_prev then v_prev.provider_rpm else 0 end,
    case when v_has_prev then v_prev.provider_tpm else 0 end,
    case when v_has_prev then v_prev.provider_concurrency else 0 end,
    case when v_has_prev then v_prev.global_rpm else 0 end,
    case when v_has_prev then v_prev.global_tpm else 0 end,
    case when v_has_prev then v_prev.global_concurrency else 0 end
  ) returning policy_id into v_policy_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'budget.policy.set', 'budget_policy', p_period_key, null, v_reason,
    jsonb_build_object(
      'policyId', v_policy_id,
      'globalCapMicroUsd', p_global_cap_micro_usd,
      'studentPoolMicroUsd', p_student_pool_micro_usd,
      'sharedPoolMicroUsd', p_shared_pool_micro_usd,
      'defaultAccountCapMicroUsd', p_default_account_cap_micro_usd
    )
  );

  return jsonb_build_object(
    'policyId', v_policy_id,
    'periodKey', p_period_key,
    'globalCapMicroUsd', p_global_cap_micro_usd,
    'studentPoolMicroUsd', p_student_pool_micro_usd,
    'sharedPoolMicroUsd', p_shared_pool_micro_usd,
    'defaultAccountCapMicroUsd', p_default_account_cap_micro_usd
  );
end $$;

revoke all on function course_ai.admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_budget_policy(text, bigint, bigint, bigint, bigint, boolean, text) to authenticated;

-- Update admin_get_analytics_summary to exclude `admin_probe` from active student accounts (A01).
create or replace function course_ai.admin_get_analytics_summary(
  p_period_key text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_now timestamptz := clock_timestamp();
  v_period text := coalesce(nullif(btrim(coalesce(p_period_key, '')), ''), to_char(v_now at time zone 'UTC', 'YYYY-MM'));
  v_start timestamptz;
  v_end timestamptz;
  v_pol course_ai.budget_policies;
  v_has_policy boolean := false;
  v_spent bigint := 0;
  v_reserved bigint := 0;
  v_uncertain bigint := 0;
  v_committed bigint := 0;
  v_over_reserve bigint := 0;
  v_att_total bigint := 0;
  v_att_settled bigint := 0;
  v_att_reserved bigint := 0;
  v_att_sending bigint := 0;
  v_att_uncertain bigint := 0;
  v_att_failed bigint := 0;
  v_att_released bigint := 0;
  v_oldest_uncertain timestamptz := null;
  v_in_tokens bigint := 0;
  v_out_tokens bigint := 0;
  v_run_total bigint := 0;
  v_run_excerpts bigint := 0;
  v_run_no_evidence bigint := 0;
  v_run_unsupported bigint := 0;
  v_run_clarify bigint := 0;
  v_active_accounts bigint := 0;
  v_paused_accounts bigint := 0;
  v_models jsonb := '[]'::jsonb;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.aggregate.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_start := make_timestamptz(
    split_part(v_period, '-', 1)::int,
    split_part(v_period, '-', 2)::int,
    1, 0, 0, 0, 'UTC'
  );
  v_end := v_start + interval '1 month';

  select * into v_pol
    from course_ai.budget_policies
   where active and period_key = v_period;
  v_has_policy := found;

  select
    coalesce(sum(settled_micro_usd) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint,
    coalesce(sum(reserved_micro_usd) filter (where dispatch_state in ('reserved', 'sending')), 0)::bigint,
    coalesce(sum(reserved_micro_usd) filter (where dispatch_state = 'uncertain_quarantined'), 0)::bigint,
    coalesce(sum(actual_over_reserve_micro_usd) filter (where period_key = v_period), 0)::bigint,
    count(*) filter (where period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')),
    count(*) filter (where period_key = v_period and dispatch_state = 'settled'),
    count(*) filter (where dispatch_state = 'reserved'),
    count(*) filter (where dispatch_state = 'sending'),
    count(*) filter (where dispatch_state = 'uncertain_quarantined'),
    count(*) filter (where period_key = v_period and dispatch_state = 'failed_unbilled'),
    count(*) filter (where period_key = v_period and dispatch_state = 'released'),
    min(created_at) filter (where dispatch_state = 'uncertain_quarantined'),
    coalesce(sum(input_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint,
    coalesce(sum(output_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint
  into
    v_spent, v_reserved, v_uncertain, v_over_reserve,
    v_att_total, v_att_settled, v_att_reserved, v_att_sending, v_att_uncertain, v_att_failed, v_att_released,
    v_oldest_uncertain, v_in_tokens, v_out_tokens
  from course_ai.ledger_attempts;

  v_committed := course_ai.current_exposure_micro_usd(v_period);

  select
    count(*),
    count(*) filter (where outcome = 'excerpts'),
    count(*) filter (where outcome = 'no_evidence'),
    count(*) filter (where outcome = 'unsupported'),
    count(*) filter (where outcome = 'clarify')
  into v_run_total, v_run_excerpts, v_run_no_evidence, v_run_unsupported, v_run_clarify
  from course_ai.runs
  where admitted_at >= v_start and admitted_at < v_end;

  select count(distinct uid) into v_active_accounts
  from (
    select owner_id as uid from course_ai.runs where admitted_at >= v_start and admitted_at < v_end
    union
    select user_id as uid from course_ai.ledger_attempts
     where accounting_scope = 'student'
       and (period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
  ) active_u;

  select count(*) into v_paused_accounts
  from course_ai.account_quotas
  where period_key = v_period and ai_paused is true;

  select coalesce(jsonb_agg(row_obj order by committed_m desc, ep_id asc), '[]'::jsonb)
  into v_models
  from (
    select
      la.endpoint_id as ep_id,
      (
        coalesce(sum(la.settled_micro_usd) filter (where la.period_key = v_period and la.dispatch_state = 'settled'), 0)
        + coalesce(sum(la.reserved_micro_usd) filter (where la.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')), 0)
      )::bigint as committed_m,
      jsonb_build_object(
        'endpointId', la.endpoint_id,
        'provider', coalesce(ea.provider, max(la.provider_at_reserve)),
        'modelRevision', ea.model_revision,
        'approvalStatus', ea.approval_status,
        'attemptCount', count(*),
        'settledCount', count(*) filter (where la.period_key = v_period and la.dispatch_state = 'settled'),
        'uncertainCount', count(*) filter (where la.dispatch_state = 'uncertain_quarantined'),
        'failedUnbilledCount', count(*) filter (where la.period_key = v_period and la.dispatch_state = 'failed_unbilled'),
        'spentMicroUsd', coalesce(sum(la.settled_micro_usd) filter (where la.period_key = v_period and la.dispatch_state = 'settled'), 0)::bigint,
        'reservedMicroUsd', coalesce(sum(la.reserved_micro_usd) filter (where la.dispatch_state in ('reserved', 'sending')), 0)::bigint,
        'uncertainMicroUsd', coalesce(sum(la.reserved_micro_usd) filter (where la.dispatch_state = 'uncertain_quarantined'), 0)::bigint,
        'inputTokens', coalesce(sum(la.input_tokens) filter (where la.period_key = v_period and la.dispatch_state = 'settled'), 0)::bigint,
        'outputTokens', coalesce(sum(la.output_tokens) filter (where la.period_key = v_period and la.dispatch_state = 'settled'), 0)::bigint
      ) as row_obj
    from course_ai.ledger_attempts la
    left join course_ai.endpoint_approvals ea on ea.endpoint_id = la.endpoint_id
    where la.period_key = v_period or la.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
    group by la.endpoint_id, ea.provider, ea.model_revision, ea.approval_status
    order by committed_m desc, la.endpoint_id asc
    limit 50
  ) m;

  return jsonb_build_object(
    'periodKey', v_period,
    'timeBasis', 'UTC',
    'asOf', v_now,
    'environment', case when v_has_policy then v_pol.runtime_environment else null end,
    'budget', jsonb_build_object(
      'hasActivePolicy', v_has_policy,
      'globalCapMicroUsd', case when v_has_policy then v_pol.global_cap_micro_usd else null end,
      'studentPoolMicroUsd', case when v_has_policy then v_pol.student_pool_micro_usd else null end,
      'sharedPoolMicroUsd', case when v_has_policy then v_pol.shared_pool_micro_usd else null end,
      'defaultAccountCapMicroUsd', case when v_has_policy then v_pol.default_account_cap_micro_usd else null end,
      'spentMicroUsd', v_spent,
      'reservedMicroUsd', v_reserved,
      'uncertainMicroUsd', v_uncertain,
      'committedExposureMicroUsd', v_committed,
      'availableHeadroomMicroUsd', case when v_has_policy then greatest(0::bigint, v_pol.global_cap_micro_usd - v_committed) else null end,
      'actualOverReserveMicroUsd', v_over_reserve
    ),
    'attempts', jsonb_build_object(
      'total', v_att_total,
      'settled', v_att_settled,
      'reserved', v_att_reserved,
      'sending', v_att_sending,
      'uncertainQuarantined', v_att_uncertain,
      'failedUnbilled', v_att_failed,
      'released', v_att_released,
      'reconciliationCoverageRatio', case
        when v_att_total > 0 then round((v_att_settled + v_att_failed + v_att_released)::numeric / v_att_total::numeric, 6)
        else null
      end,
      'oldestUncertainAt', v_oldest_uncertain,
      'totalInputTokens', v_in_tokens,
      'totalOutputTokens', v_out_tokens
    ),
    'runs', jsonb_build_object(
      'distinctRuns', v_run_total,
      'activeAiAccounts', v_active_accounts,
      'pausedAiAccounts', v_paused_accounts,
      'outcomes', jsonb_build_object(
        'excerpts', v_run_excerpts,
        'no_evidence', v_run_no_evidence,
        'unsupported', v_run_unsupported,
        'clarify', v_run_clarify
      ),
      'costPerSuccessfulAnswerMicroUsd', case
        when v_run_excerpts > 0 then round(v_spent::numeric / v_run_excerpts::numeric, 2)
        else null
      end
    ),
    'modelBreakdown', v_models
  );
end $$;

revoke all on function course_ai.admin_get_analytics_summary(text) from public, anon, service_role;
grant execute on function course_ai.admin_get_analytics_summary(text) to authenticated;

-- Update admin_get_account_usage_detail to exclude `accounting_scope = 'admin_probe'` from per-account student totals/recentAttempts (A01).
create or replace function course_ai.admin_get_account_usage_detail(
  p_account_id uuid,
  p_period_key text default null,
  p_attempt_limit integer default 50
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
  v_now timestamptz := clock_timestamp();
  v_period text := coalesce(nullif(btrim(coalesce(p_period_key, '')), ''), to_char(v_now at time zone 'UTC', 'YYYY-MM'));
  v_start timestamptz;
  v_end timestamptz;
  v_pol course_ai.budget_policies;
  v_has_policy boolean := false;
  v_aq course_ai.account_quotas;
  v_has_aq boolean := false;
  v_eff_cap bigint := null;
  v_spent bigint := 0;
  v_reserved bigint := 0;
  v_uncertain bigint := 0;
  v_committed bigint := 0;
  v_in_tokens bigint := 0;
  v_out_tokens bigint := 0;
  v_run_total bigint := 0;
  v_run_excerpts bigint := 0;
  v_run_no_evidence bigint := 0;
  v_run_unsupported bigint := 0;
  v_run_clarify bigint := 0;
  v_attempts jsonb := '[]'::jsonb;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.account.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_account_id is null
     or v_period !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_attempt_limit is null or p_attempt_limit not between 1 and 100 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  v_start := make_timestamptz(
    split_part(v_period, '-', 1)::int,
    split_part(v_period, '-', 2)::int,
    1, 0, 0, 0, 'UTC'
  );
  v_end := v_start + interval '1 month';

  select * into v_pol from course_ai.budget_policies where active and period_key = v_period;
  v_has_policy := found;

  select * into v_aq from course_ai.account_quotas where user_id = p_account_id and period_key = v_period;
  v_has_aq := found;

  if v_has_policy then
    if v_has_aq and (v_aq.expires_at is null or v_aq.expires_at > v_now) then
      v_eff_cap := least(v_aq.cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
    else
      v_eff_cap := least(v_pol.default_account_cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
    end if;
  else
    v_eff_cap := null;
  end if;

  select
    coalesce(sum(settled_micro_usd) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint,
    coalesce(sum(reserved_micro_usd) filter (where dispatch_state in ('reserved', 'sending')), 0)::bigint,
    coalesce(sum(reserved_micro_usd) filter (where dispatch_state = 'uncertain_quarantined'), 0)::bigint,
    coalesce(sum(input_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint,
    coalesce(sum(output_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint
  into v_spent, v_reserved, v_uncertain, v_in_tokens, v_out_tokens
  from course_ai.ledger_attempts
  where user_id = p_account_id
    and accounting_scope = 'student';

  v_committed := v_spent + v_reserved + v_uncertain;

  select
    count(*),
    count(*) filter (where outcome = 'excerpts'),
    count(*) filter (where outcome = 'no_evidence'),
    count(*) filter (where outcome = 'unsupported'),
    count(*) filter (where outcome = 'clarify')
  into v_run_total, v_run_excerpts, v_run_no_evidence, v_run_unsupported, v_run_clarify
  from course_ai.runs
  where owner_id = p_account_id and admitted_at >= v_start and admitted_at < v_end;

  select coalesce(jsonb_agg(item order by created_at desc, attempt_id desc), '[]'::jsonb)
  into v_attempts
  from (
    select
      created_at,
      attempt_id,
      jsonb_build_object(
        'attemptId', attempt_id,
        'runId', run_id,
        'jobId', job_id,
        'endpointId', endpoint_id,
        'capability', capability,
        'quotaGroup', quota_group,
        'periodKey', period_key,
        'dispatchState', dispatch_state,
        'reservedMicroUsd', reserved_micro_usd,
        'settledMicroUsd', settled_micro_usd,
        'actualOverReserveMicroUsd', actual_over_reserve_micro_usd,
        'inputTokens', input_tokens,
        'outputTokens', output_tokens,
        'httpStatus', http_status,
        'createdAt', created_at,
        'settledAt', settled_at
      ) as item
    from course_ai.ledger_attempts
    where user_id = p_account_id
      and accounting_scope = 'student'
      and (period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
    order by created_at desc, attempt_id desc
    limit p_attempt_limit
  ) recent;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'analytics.account.read', 'account', p_account_id::text,
    case when v_has_policy then v_pol.runtime_environment else null end,
    'Privileged per-account usage detail read',
    jsonb_build_object('accountId', p_account_id, 'periodKey', v_period, 'attemptLimit', p_attempt_limit)
  );

  return jsonb_build_object(
    'accountId', p_account_id,
    'periodKey', v_period,
    'timeBasis', 'UTC',
    'asOf', v_now,
    'quota', jsonb_build_object(
      'aiPaused', (v_has_aq and v_aq.ai_paused),
      'hasOverride', v_has_aq,
      'effectiveCapMicroUsd', v_eff_cap,
      'overrideCapMicroUsd', case when v_has_aq then v_aq.cap_micro_usd else null end,
      'overrideExpiresAt', case when v_has_aq then v_aq.expires_at else null end,
      'overrideReason', case when v_has_aq then v_aq.reason else null end,
      'defaultCapMicroUsd', case when v_has_policy then v_pol.default_account_cap_micro_usd else null end,
      'globalCapMicroUsd', case when v_has_policy then v_pol.global_cap_micro_usd else null end
    ),
    'totals', jsonb_build_object(
      'spentMicroUsd', v_spent,
      'reservedMicroUsd', v_reserved,
      'uncertainMicroUsd', v_uncertain,
      'committedExposureMicroUsd', v_committed,
      'availableMicroUsd', case when v_eff_cap is not null then greatest(0::bigint, v_eff_cap - v_committed) else null end,
      'inputTokens', v_in_tokens,
      'outputTokens', v_out_tokens
    ),
    'runOutcomes', jsonb_build_object(
      'total', v_run_total,
      'excerpts', v_run_excerpts,
      'no_evidence', v_run_no_evidence,
      'unsupported', v_run_unsupported,
      'clarify', v_run_clarify
    ),
    'recentAttempts', v_attempts
  );
end $$;

revoke all on function course_ai.admin_get_account_usage_detail(uuid, text, integer) from public, anon, service_role;
grant execute on function course_ai.admin_get_account_usage_detail(uuid, text, integer) to authenticated;

-- Update admin_list_account_usage to exclude `accounting_scope = 'admin_probe'` from per-account student spend (A01).
create or replace function course_ai.admin_list_account_usage(
  p_period_key text default null,
  p_limit integer default 25,
  p_after uuid default null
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
  v_now timestamptz := clock_timestamp();
  v_period text := coalesce(nullif(btrim(coalesce(p_period_key, '')), ''), to_char(v_now at time zone 'UTC', 'YYYY-MM'));
  v_start timestamptz;
  v_end timestamptz;
  v_pol course_ai.budget_policies;
  v_has_policy boolean := false;
  v_items jsonb := '[]'::jsonb;
  v_next_cursor uuid := null;
  v_row_count integer := 0;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.account.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if v_period !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_limit is null or p_limit not between 1 and 100 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  v_start := make_timestamptz(
    split_part(v_period, '-', 1)::int,
    split_part(v_period, '-', 2)::int,
    1, 0, 0, 0, 'UTC'
  );
  v_end := v_start + interval '1 month';

  select * into v_pol from course_ai.budget_policies where active and period_key = v_period;
  v_has_policy := found;

  with all_accounts as (
    select distinct uid from (
      select user_id as uid from course_ai.ledger_attempts
       where accounting_scope = 'student'
         and (period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
      union
      select owner_id as uid from course_ai.runs
       where admitted_at >= v_start and admitted_at < v_end
      union
      select user_id as uid from course_ai.account_quotas
       where period_key = v_period
    ) u
    where p_after is null or uid > p_after
    order by uid asc
    limit p_limit + 1
  ),
  page_accounts as (
    select uid, row_number() over (order by uid asc) as rn
    from all_accounts
  ),
  limited as (
    select uid from page_accounts where rn <= p_limit
  ),
  att_agg as (
    select
      user_id as uid,
      count(*) as attempt_count,
      coalesce(sum(settled_micro_usd) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint as spent_m,
      coalesce(sum(reserved_micro_usd) filter (where dispatch_state in ('reserved', 'sending')), 0)::bigint as reserved_m,
      coalesce(sum(reserved_micro_usd) filter (where dispatch_state = 'uncertain_quarantined'), 0)::bigint as uncertain_m,
      coalesce(sum(input_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint as in_tok,
      coalesce(sum(output_tokens) filter (where period_key = v_period and dispatch_state = 'settled'), 0)::bigint as out_tok
    from course_ai.ledger_attempts
    where accounting_scope = 'student'
      and user_id in (select uid from limited)
      and (period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
    group by user_id
  ),
  run_agg as (
    select owner_id as uid, count(*) as run_count
    from course_ai.runs
    where owner_id in (select uid from limited)
      and admitted_at >= v_start and admitted_at < v_end
    group by owner_id
  ),
  assembled as (
    select
      l.uid,
      jsonb_build_object(
        'accountId', l.uid,
        'aiPaused', coalesce(aq.ai_paused, false),
        'hasOverride', (aq.user_id is not null),
        'overrideCapMicroUsd', aq.cap_micro_usd,
        'overrideExpiresAt', aq.expires_at,
        'effectiveCapMicroUsd', case
          when not v_has_policy then null
          when aq.user_id is not null and (aq.expires_at is null or aq.expires_at > v_now)
            then least(aq.cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd)
          else least(v_pol.default_account_cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd)
        end,
        'spentMicroUsd', coalesce(a.spent_m, 0)::bigint,
        'reservedMicroUsd', coalesce(a.reserved_m, 0)::bigint,
        'uncertainMicroUsd', coalesce(a.uncertain_m, 0)::bigint,
        'committedExposureMicroUsd', (coalesce(a.spent_m, 0) + coalesce(a.reserved_m, 0) + coalesce(a.uncertain_m, 0))::bigint,
        'attemptCount', coalesce(a.attempt_count, 0),
        'runCount', coalesce(r.run_count, 0),
        'inputTokens', coalesce(a.in_tok, 0)::bigint,
        'outputTokens', coalesce(a.out_tok, 0)::bigint
      ) as item
    from limited l
    left join course_ai.account_quotas aq on aq.user_id = l.uid and aq.period_key = v_period
    left join att_agg a on a.uid = l.uid
    left join run_agg r on r.uid = l.uid
    order by l.uid asc
  )
  select
    coalesce(jsonb_agg(item order by uid asc), '[]'::jsonb),
    count(*),
    case when (select count(*) from page_accounts) > p_limit then (select uid from limited order by uid desc limit 1) else null end
  into v_items, v_row_count, v_next_cursor
  from assembled;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'analytics.accounts.list', 'analytics', v_period,
    case when v_has_policy then v_pol.runtime_environment else null end,
    'Privileged per-account usage list read',
    jsonb_build_object('periodKey', v_period, 'limit', p_limit, 'after', p_after, 'returnedCount', v_row_count)
  );

  return jsonb_build_object(
    'periodKey', v_period,
    'timeBasis', 'UTC',
    'asOf', v_now,
    'items', v_items,
    'nextCursor', v_next_cursor
  );
end $$;

revoke all on function course_ai.admin_list_account_usage(text, integer, uuid) from public, anon, service_role;
grant execute on function course_ai.admin_list_account_usage(text, integer, uuid) to authenticated;

-- Update reserve_attempt in-place (preserving exact 11-arg single overload) so Layer 1 account uncertain count filters `accounting_scope = 'student'`.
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
  v_account_uncertain_count integer := 0;
  v_global_uncertain_exposure bigint := 0;
  v_global_cap bigint := 0;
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

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.ledger_attempts
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.accounting_scope = 'student'
       and existing.payload_sha256 = p_payload_sha256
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

  select count(*)::integer into v_account_uncertain_count
    from course_ai.ledger_attempts
   where user_id = p_user_id
     and accounting_scope = 'student'
     and dispatch_state = 'uncertain_quarantined';
  if v_account_uncertain_count >= 2 then
    return jsonb_build_object('error', 'account_uncertain_cap_reached');
  end if;

  select coalesce(bp.global_cap_micro_usd, 0) into v_global_cap
    from course_ai.budget_policies bp
   where bp.period_key = p_period_key
     and bp.active
   limit 1;
  if v_global_cap > 0 then
    select coalesce(sum(reserved_micro_usd), 0)::bigint into v_global_uncertain_exposure
      from course_ai.ledger_attempts
     where dispatch_state = 'uncertain_quarantined';
    if v_global_uncertain_exposure >= greatest(25000::bigint, v_global_cap / 4) then
      return jsonb_build_object('error', 'global_uncertain_budget_exceeded');
    end if;
  end if;

  decision := course_ai.admit_for_run(
    p_user_id, p_endpoint_id, p_period_key, p_quota_group, p_capability,
    p_est_input_tokens, p_est_output_tokens, null::uuid, p_run_id
  );
  if decision ? 'error' then return decision; end if;
  v_reserve := (decision->>'reservedMicroUsd')::bigint;
  select * into strict ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id;

  begin
    insert into course_ai.ledger_attempts (
      user_id, run_id, job_id, endpoint_id, capability, quota_group, period_key,
      payload_sha256, idempotency_key,
      est_input_tokens, est_output_tokens,
      input_nano_usd_per_token, output_nano_usd_per_token,
      reserved_micro_usd, dispatch_state, remote_occupied, dispatch_binding, provider_at_reserve,
      accounting_scope
    ) values (
      p_user_id, p_run_id, p_job_id, p_endpoint_id, p_capability, p_quota_group, p_period_key,
      p_payload_sha256, p_idempotency_key,
      p_est_input_tokens, p_est_output_tokens,
      ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
      v_reserve, 'reserved', false, decision->>'binding', ep.provider,
      'student'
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

alter function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  set lock_timeout = '2000ms';
revoke all on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  to service_role;

-- ============================================================================
-- 2. ADMIN PROBE AUTHORIZATION & SERVICE-ROLE-ONLY PROBE LEDGER RPCS (F01 / F09)
-- ============================================================================

create table if not exists course_ai.admin_probe_rate_events (
  id bigint generated always as identity primary key,
  actor_user_id uuid not null,
  endpoint_id text not null check (length(btrim(endpoint_id)) between 1 and 128),
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists course_ai_admin_probe_rate_actor_idx
  on course_ai.admin_probe_rate_events (actor_user_id, created_at desc);
alter table course_ai.admin_probe_rate_events enable row level security;
alter table course_ai.admin_probe_rate_events force row level security;
revoke all on table course_ai.admin_probe_rate_events from public, anon, authenticated, service_role;

-- Authenticated owner authorization gate ONLY (zero write access to ledger or settlement — F09).
create or replace function course_ai.admin_authorize_probe_request(
  p_endpoint_id text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2000ms'
as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_id text := btrim(coalesce(p_endpoint_id, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_recent integer := 0;
  v_ep course_ai.endpoint_approvals;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.endpoint.approve');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  select * into v_ep from course_ai.endpoint_approvals where endpoint_id = v_id;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_ep.approval_status in ('revoked', 'quarantined') then
    return jsonb_build_object('error', 'endpoint_not_probeable');
  end if;
  if v_ep.model_revision ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
  end if;
  if not course_ai.is_strict_zdr_retention_policy(v_ep.retention_policy)
     or not v_ep.zdr_enforced or v_ep.allow_data_collection then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('zdr_retention_policy_invalid'));
  end if;
  if v_ep.input_nano_usd_per_token = 0 and v_ep.output_nano_usd_per_token = 0 then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('paid_pricing_required'));
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  -- DB-serialized 5 probes / minute / admin rate limit
  perform pg_advisory_xact_lock(7151229, hashtext(v_uid::text));

  delete from course_ai.admin_probe_rate_events
   where actor_user_id = v_uid
     and created_at < clock_timestamp() - interval '10 minutes';

  select count(*)::integer into v_recent
    from course_ai.admin_probe_rate_events
   where actor_user_id = v_uid
     and created_at > clock_timestamp() - interval '60 seconds';

  if v_recent >= 5 then
    return jsonb_build_object('error', 'probe_rate_limited');
  end if;

  insert into course_ai.admin_probe_rate_events (actor_user_id, endpoint_id)
  values (v_uid, v_id);

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.probe.authorize', 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object('maxProbeMicroUsd', 30000, 'recentProbesInMinute', v_recent + 1)
  );

  return jsonb_build_object(
    'ok', true,
    'actorUserId', v_uid,
    'actorRole', v_role,
    'endpointId', v_id,
    'maxProbeMicroUsd', 30000,
    'authorizedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end $$;

revoke all on function course_ai.admin_authorize_probe_request(text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_authorize_probe_request(text, boolean, text) to authenticated;

create or replace function public.course_ai_admin_authorize_probe_request(
  p_endpoint_id text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_authorize_probe_request(p_endpoint_id, p_step_up_confirmed, p_reason);
$$;

revoke all on function public.course_ai_admin_authorize_probe_request(text, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_authorize_probe_request(text, boolean, text) to authenticated;

-- SERVICE_ROLE ONLY: Atomically reserves <= $0.03 + claims 1 dispatch under `admin_probe`,
-- enforcing global cap, shared_pool cap, and dedicated `daily_probe_cap_micro_usd` (F01 / F09).
create or replace function course_ai.service_reserve_admin_probe(
  p_actor_user_id uuid,
  p_endpoint_id text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer
) returns jsonb
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '2000ms'
as $$
declare
  ep course_ai.endpoint_approvals;
  pol course_ai.budget_policies;
  existing course_ai.ledger_attempts;
  v_now timestamptz := clock_timestamp();
  v_day_start timestamptz := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  v_reserve bigint;
  v_daily_probe_exp bigint := 0;
  v_global_uncertain_exp bigint := 0;
  v_attempt_id uuid;
begin
  if p_actor_user_id is null
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128 or p_endpoint_id <> btrim(p_endpoint_id)
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if p_period_key <> to_char(v_now, 'YYYY-MM') then
    return jsonb_build_object('error', 'invalid_period');
  end if;

  -- Canonical ledger lock order matching reserve_attempt / settle_attempt
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_actor_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.ledger_attempts
   where user_id = p_actor_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.accounting_scope = 'admin_probe'
       and existing.payload_sha256 = p_payload_sha256
       and existing.endpoint_id = p_endpoint_id
       and existing.period_key = p_period_key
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

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id for share;
  if not found then
    return jsonb_build_object('error', 'endpoint_not_found');
  end if;
  if ep.approval_status in ('revoked', 'quarantined') then
    return jsonb_build_object('error', 'endpoint_not_probeable');
  end if;
  if ep.model_revision ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
    return jsonb_build_object('error', 'forbidden_model_revision');
  end if;
  if not ep.zdr_enforced or ep.allow_data_collection or not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    return jsonb_build_object('error', 'zdr_retention_policy_invalid');
  end if;

  select * into pol from course_ai.budget_policies where period_key = p_period_key and active for share;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;

  v_reserve := course_ai.compute_reserve_micro_usd(
    p_est_input_tokens, p_est_output_tokens, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
  );
  if v_reserve <= 0 then
    return jsonb_build_object('error', 'invalid_reserve');
  end if;
  if v_reserve > 30000 then
    return jsonb_build_object('error', 'probe_cost_cap_exceeded', 'maxProbeMicroUsd', 30000, 'requiredMicroUsd', v_reserve);
  end if;

  -- Global uncertain exposure circuit breaker
  if pol.global_cap_micro_usd > 0 then
    select coalesce(sum(reserved_micro_usd), 0)::bigint into v_global_uncertain_exp
      from course_ai.ledger_attempts
     where dispatch_state = 'uncertain_quarantined';
    if v_global_uncertain_exp >= greatest(25000::bigint, pol.global_cap_micro_usd / 4) then
      return jsonb_build_object('error', 'global_uncertain_budget_exceeded');
    end if;
  end if;

  -- Atomic pool & global cap checks (never charges student account caps)
  if course_ai.current_exposure_micro_usd(p_period_key, null, 'shared_pool') + v_reserve > pol.shared_pool_micro_usd then
    return jsonb_build_object('error', 'pool_budget_exhausted', 'requiredMicroUsd', v_reserve);
  end if;
  if course_ai.current_exposure_micro_usd(p_period_key, null, null) + v_reserve > pol.global_cap_micro_usd then
    return jsonb_build_object('error', 'global_budget_exhausted', 'requiredMicroUsd', v_reserve);
  end if;

  -- Dedicated UTC daily admin_probe budget cap (F09)
  select coalesce(sum(
    case
      when dispatch_state = 'settled' then settled_micro_usd
      when dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') then reserved_micro_usd
      else 0::bigint
    end
  ), 0::bigint)::bigint into v_daily_probe_exp
    from course_ai.ledger_attempts
   where accounting_scope = 'admin_probe'
     and (
       created_at >= v_day_start
       or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
     );

  if v_daily_probe_exp + v_reserve > pol.daily_probe_cap_micro_usd then
    return jsonb_build_object(
      'error', 'daily_probe_budget_exhausted',
      'dailyProbeCapMicroUsd', pol.daily_probe_cap_micro_usd,
      'dailyProbeExposureMicroUsd', v_daily_probe_exp,
      'requiredMicroUsd', v_reserve
    );
  end if;

  begin
    insert into course_ai.ledger_attempts (
      user_id, endpoint_id, capability, quota_group, period_key,
      payload_sha256, idempotency_key,
      est_input_tokens, est_output_tokens,
      input_nano_usd_per_token, output_nano_usd_per_token,
      reserved_micro_usd, dispatch_state, remote_occupied,
      dispatched_at, provider_at_reserve, accounting_scope
    ) values (
      p_actor_user_id, p_endpoint_id, 'admin_probe', 'shared_pool', p_period_key,
      p_payload_sha256, p_idempotency_key,
      p_est_input_tokens, p_est_output_tokens,
      ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
      v_reserve, 'sending', true,
      v_now, ep.provider, 'admin_probe'
    ) returning attempt_id into v_attempt_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'idempotency_conflict');
  end;

  return jsonb_build_object(
    'attemptId', v_attempt_id,
    'state', 'sending',
    'reservedMicroUsd', v_reserve,
    'dailyProbeRemainingMicroUsd', greatest(0::bigint, pol.daily_probe_cap_micro_usd - (v_daily_probe_exp + v_reserve)),
    'idempotent', false
  );
end $$;

revoke all on function course_ai.service_reserve_admin_probe(uuid, text, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.service_reserve_admin_probe(uuid, text, text, text, text, integer, integer)
  to service_role;

create or replace function public.course_ai_service_reserve_admin_probe(
  p_actor_user_id uuid,
  p_endpoint_id text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.service_reserve_admin_probe(
    p_actor_user_id, p_endpoint_id, p_period_key, p_payload_sha256,
    p_idempotency_key, p_est_input_tokens, p_est_output_tokens
  );
$$;

revoke all on function public.course_ai_service_reserve_admin_probe(uuid, text, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_reserve_admin_probe(uuid, text, text, text, text, integer, integer)
  to service_role;

-- SERVICE_ROLE ONLY: Settles an `admin_probe` attempt via canonical `settle_attempt_v2`
-- and trips `external_inference_disabled` on over-reserve (F09).
create or replace function course_ai.service_settle_admin_probe(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer default null,
  p_retry_after_sec integer default null,
  p_reported_micro_usd bigint default null,
  p_served_model_revision text default null,
  p_cached_input_tokens integer default null,
  p_reasoning_output_tokens integer default null,
  p_served_provider text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2500ms'
as $$
declare
  v_scope text;
  v_res jsonb;
  v_over bigint := 0;
begin
  if p_attempt_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select accounting_scope into v_scope
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;
  if v_scope <> 'admin_probe' then
    return jsonb_build_object('error', 'wrong_accounting_scope');
  end if;

  v_res := course_ai.settle_attempt_v2(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens, p_served_provider
  );

  if not (v_res ? 'error') and not coalesce((v_res->>'idempotent')::boolean, false) then
    v_over := coalesce((v_res->>'overReserveMicroUsd')::bigint, 0::bigint);
    if v_over > 0 then
      update course_ai.emergency_controls
         set disabled = true,
             reason = 'Automatic freeze: admin_probe settled over reserved budget',
             updated_by = 'ledger-over-reserve-breaker',
             updated_at = clock_timestamp()
       where control_key = 'external_inference_disabled';
    end if;
  end if;

  return v_res;
end $$;

revoke all on function course_ai.service_settle_admin_probe(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text)
  from public, anon, authenticated;
grant execute on function course_ai.service_settle_admin_probe(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text)
  to service_role;

create or replace function public.course_ai_service_settle_admin_probe(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer default null,
  p_retry_after_sec integer default null,
  p_reported_micro_usd bigint default null,
  p_served_model_revision text default null,
  p_cached_input_tokens integer default null,
  p_reasoning_output_tokens integer default null,
  p_served_provider text default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2500ms'
as $$
  select course_ai.service_settle_admin_probe(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens, p_served_provider
  );
$$;

revoke all on function public.course_ai_service_settle_admin_probe(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_settle_admin_probe(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer, text)
  to service_role;

-- ============================================================================
-- 3. ENDPOINT CAPABILITIES, QUALIFICATION STAGING RUNS & IMMUTABLE RECEIPTS (F04 / F11 / A02 / A08)
-- ============================================================================

create or replace function course_ai.validate_endpoint_capability_profile(p_profile jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_min_reason integer;
  v_max_out integer;
  v_max_in integer;
  v_timeout integer;
  v_tps numeric;
begin
  if p_profile is null or jsonb_typeof(p_profile) <> 'object' then
    return false;
  end if;
  if octet_length(p_profile::text) > 4096 then
    return false;
  end if;
  if coalesce(p_profile->>'schemaVersion', '') <> 'endpoint-capability-v1' then
    return false;
  end if;
  if jsonb_typeof(p_profile->'strictJsonSchemaSupported') <> 'boolean'
     or jsonb_typeof(p_profile->'temperatureSupported') <> 'boolean'
     or jsonb_typeof(p_profile->'reasoningEffortSupported') <> 'boolean' then
    return false;
  end if;
  if coalesce(p_profile->>'reasoningMode', '') not in ('none', 'optional', 'mandatory') then
    return false;
  end if;
  if jsonb_typeof(p_profile->'minReasoningBudgetTokens') <> 'number'
     or (p_profile->>'minReasoningBudgetTokens') !~ '^[0-9]{1,5}$'
     or jsonb_typeof(p_profile->'maxOutputTokens') <> 'number'
     or (p_profile->>'maxOutputTokens') !~ '^[0-9]{1,4}$'
     or jsonb_typeof(p_profile->'maxInputContextTokens') <> 'number'
     or (p_profile->>'maxInputContextTokens') !~ '^[0-9]{1,7}$'
     or jsonb_typeof(p_profile->'providerTimeoutMs') <> 'number'
     or (p_profile->>'providerTimeoutMs') !~ '^[0-9]{1,5}$' then
    return false;
  end if;

  v_min_reason := (p_profile->>'minReasoningBudgetTokens')::integer;
  v_max_out := (p_profile->>'maxOutputTokens')::integer;
  v_max_in := (p_profile->>'maxInputContextTokens')::integer;
  v_timeout := (p_profile->>'providerTimeoutMs')::integer;

  if v_min_reason not between 0 and 16384
     or v_max_out not between 128 and 8000
     or v_max_in not between 1024 and 2000000
     or v_timeout not between 2000 and 45000 then
    return false;
  end if;

  if (p_profile ? 'measuredTokensPerSec') and jsonb_typeof(p_profile->'measuredTokensPerSec') <> 'null' then
    if jsonb_typeof(p_profile->'measuredTokensPerSec') <> 'number' then
      return false;
    end if;
    v_tps := (p_profile->>'measuredTokensPerSec')::numeric;
    if v_tps <= 0 or v_tps > 100000 then
      return false;
    end if;
  end if;

  return true;
end $$;

revoke all on function course_ai.validate_endpoint_capability_profile(jsonb)
  from public, anon, authenticated, service_role;

-- Server-owned staging table for multi-probe qualification runs (A02)
create table if not exists course_ai.endpoint_qualification_runs (
  run_id uuid primary key default gen_random_uuid(),
  endpoint_id text not null references course_ai.endpoint_approvals(endpoint_id) on delete cascade,
  actor_user_id uuid not null,
  provider text not null check (length(btrim(provider)) between 1 and 128 and provider = btrim(provider)),
  exact_endpoint_slug text not null check (length(btrim(exact_endpoint_slug)) between 1 and 160 and exact_endpoint_slug = btrim(exact_endpoint_slug) and exact_endpoint_slug !~ '[[:space:][:cntrl:]]'),
  region_or_tier text check (region_or_tier is null or (length(btrim(region_or_tier)) between 1 and 64)),
  safety_retention boolean not null default false,
  model_revision text not null check (length(btrim(model_revision)) between 1 and 160 and model_revision = btrim(model_revision)),
  schema_fingerprint text not null check (schema_fingerprint ~ '^[0-9a-f]{64}$'),
  retention_policy text not null check (course_ai.is_strict_zdr_retention_policy(retention_policy)),
  verified_zdr_status text not null default 'standard_zdr'
    check (verified_zdr_status in ('standard_zdr', 'verified_zdr', 'unknown')),
  account_guardrail_id text check (account_guardrail_id is null or length(btrim(account_guardrail_id)) between 1 and 128),
  byok_private_policy text not null default 'none'
    check (byok_private_policy in ('none', 'byok_disallowed', 'private_only')),
  input_nano_usd_per_token bigint not null check (input_nano_usd_per_token >= 0),
  output_nano_usd_per_token bigint not null check (output_nano_usd_per_token >= 0),
  probe_results_json jsonb not null default '{}'::jsonb
    check (jsonb_typeof(probe_results_json) = 'object' and octet_length(probe_results_json::text) <= 16384),
  status text not null default 'in_progress'
    check (status in ('in_progress', 'completed', 'failed', 'expired')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '1 hour',
  check (expires_at > created_at)
);
create index if not exists course_ai_qual_runs_endpoint_idx
  on course_ai.endpoint_qualification_runs (endpoint_id, created_at desc);
alter table course_ai.endpoint_qualification_runs enable row level security;
alter table course_ai.endpoint_qualification_runs force row level security;
revoke all on table course_ai.endpoint_qualification_runs from public, anon, authenticated, service_role;

-- Append-only immutable server-issued qualification receipts (F04 / F11)
create table if not exists course_ai.endpoint_qualification_receipts (
  receipt_id uuid primary key default gen_random_uuid(),
  run_id uuid unique references course_ai.endpoint_qualification_runs(run_id) on delete restrict,
  endpoint_id text not null references course_ai.endpoint_approvals(endpoint_id) on delete restrict,
  provider text not null check (length(btrim(provider)) between 1 and 128 and provider = btrim(provider)),
  exact_endpoint_slug text not null check (length(btrim(exact_endpoint_slug)) between 1 and 160 and exact_endpoint_slug = btrim(exact_endpoint_slug) and exact_endpoint_slug !~ '[[:space:][:cntrl:]]'),
  region_or_tier text check (region_or_tier is null or length(btrim(region_or_tier)) between 1 and 64),
  safety_retention boolean not null default false,
  model_revision text not null check (length(btrim(model_revision)) between 1 and 160 and model_revision = btrim(model_revision)),
  schema_fingerprint text not null check (schema_fingerprint ~ '^[0-9a-f]{64}$'),
  retention_policy text not null check (course_ai.is_strict_zdr_retention_policy(retention_policy)),
  verified_zdr_status text not null default 'standard_zdr'
    check (verified_zdr_status in ('standard_zdr', 'verified_zdr', 'unknown')),
  account_guardrail_id text check (account_guardrail_id is null or length(btrim(account_guardrail_id)) between 1 and 128),
  byok_private_policy text not null default 'none'
    check (byok_private_policy in ('none', 'byok_disallowed', 'private_only')),
  input_nano_usd_per_token bigint not null check (input_nano_usd_per_token >= 0),
  output_nano_usd_per_token bigint not null check (output_nano_usd_per_token >= 0),
  supported_parameters jsonb not null default '[]'::jsonb
    check (jsonb_typeof(supported_parameters) = 'array' and octet_length(supported_parameters::text) <= 2048),
  reasoning_behavior jsonb not null default '{}'::jsonb
    check (jsonb_typeof(reasoning_behavior) = 'object' and octet_length(reasoning_behavior::text) <= 2048),
  financial_limits jsonb not null default '{}'::jsonb
    check (jsonb_typeof(financial_limits) = 'object' and octet_length(financial_limits::text) <= 2048),
  capability_profile jsonb not null
    check (course_ai.validate_endpoint_capability_profile(capability_profile)),
  probe_matrix_summary jsonb not null default '{}'::jsonb
    check (jsonb_typeof(probe_matrix_summary) = 'object' and octet_length(probe_matrix_summary::text) <= 4096),
  qualified_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  verified_by uuid not null,
  digest_sha256 text not null check (digest_sha256 ~ '^[0-9a-f]{64}$'),
  check (expires_at > qualified_at)
);
create index if not exists course_ai_qual_receipts_endpoint_idx
  on course_ai.endpoint_qualification_receipts (endpoint_id, qualified_at desc);
alter table course_ai.endpoint_qualification_receipts enable row level security;
alter table course_ai.endpoint_qualification_receipts force row level security;
revoke all on table course_ai.endpoint_qualification_receipts from public, anon, authenticated, service_role;

create or replace function course_ai.forbid_qualification_receipt_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'course_ai.endpoint_qualification_receipts is append-only and immutable';
end $$;
revoke all on function course_ai.forbid_qualification_receipt_mutation() from public, anon, authenticated, service_role;

drop trigger if exists course_ai_qual_receipt_immutable on course_ai.endpoint_qualification_receipts;
create trigger course_ai_qual_receipt_immutable
  before update or delete on course_ai.endpoint_qualification_receipts
  for each row execute function course_ai.forbid_qualification_receipt_mutation();

drop trigger if exists course_ai_qual_receipt_no_truncate on course_ai.endpoint_qualification_receipts;
create trigger course_ai_qual_receipt_no_truncate
  before truncate on course_ai.endpoint_qualification_receipts
  for each statement execute function course_ai.forbid_qualification_receipt_mutation();

-- Extend endpoint_approvals with additive exact slug, safety_retention, capability_profile, and receipt FK (A08)
alter table course_ai.endpoint_approvals
  add column if not exists exact_endpoint_slug text
    check (exact_endpoint_slug is null or (length(btrim(exact_endpoint_slug)) between 1 and 160 and exact_endpoint_slug = btrim(exact_endpoint_slug) and exact_endpoint_slug !~ '[[:space:][:cntrl:]]')),
  add column if not exists safety_retention boolean,
  add column if not exists capability_profile jsonb
    check (capability_profile is null or course_ai.validate_endpoint_capability_profile(capability_profile)),
  add column if not exists qualification_receipt_id uuid
    references course_ai.endpoint_qualification_receipts(receipt_id) on delete set null;

-- SERVICE_ROLE ONLY: Record a server-verified qualification probe step in `endpoint_qualification_runs` (A02).
create or replace function course_ai.service_record_qualification_probe(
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
  p_byok_private_policy text default 'none'
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2000ms'
as $$
declare
  v_ep course_ai.endpoint_approvals;
  v_run course_ai.endpoint_qualification_runs;
  v_run_id uuid;
  v_slug text := btrim(coalesce(p_exact_endpoint_slug, ''));
  v_merged jsonb;
  v_passed boolean;
begin
  if p_endpoint_id is null or p_actor_user_id is null
     or p_probe_key is null or p_probe_key not in ('probe_1', 'probe_2', 'probe_3')
     or p_probe_result is null or jsonb_typeof(p_probe_result) <> 'object'
     or octet_length(p_probe_result::text) > 4096
     or jsonb_typeof(p_probe_result->'passed') <> 'boolean' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_passed := (p_probe_result->>'passed')::boolean;

  if p_run_id is null then
    if length(v_slug) not between 1 and 160 or v_slug ~ '[[:space:][:cntrl:]]'
       or p_schema_fingerprint is null or p_schema_fingerprint !~ '^[0-9a-f]{64}$'
       or coalesce(p_verified_zdr_status, 'standard_zdr') not in ('standard_zdr', 'verified_zdr', 'unknown')
       or coalesce(p_byok_private_policy, 'none') not in ('none', 'byok_disallowed', 'private_only') then
      return jsonb_build_object('error', 'invalid_request');
    end if;

    select * into v_ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id for share;
    if not found then
      return jsonb_build_object('error', 'endpoint_not_found');
    end if;
    if not course_ai.is_strict_zdr_retention_policy(v_ep.retention_policy) then
      return jsonb_build_object('error', 'zdr_retention_policy_invalid');
    end if;

    insert into course_ai.endpoint_qualification_runs (
      endpoint_id, actor_user_id, provider, exact_endpoint_slug, region_or_tier,
      safety_retention, model_revision, schema_fingerprint, retention_policy,
      verified_zdr_status, account_guardrail_id, byok_private_policy,
      input_nano_usd_per_token, output_nano_usd_per_token,
      probe_results_json, status
    ) values (
      v_ep.endpoint_id, p_actor_user_id, v_ep.provider, v_slug,
      nullif(btrim(coalesce(p_region_or_tier, '')), ''),
      coalesce(p_safety_retention, false),
      v_ep.model_revision, p_schema_fingerprint, v_ep.retention_policy,
      coalesce(p_verified_zdr_status, 'standard_zdr'),
      nullif(btrim(coalesce(p_account_guardrail_id, '')), ''),
      coalesce(p_byok_private_policy, 'none'),
      v_ep.input_nano_usd_per_token, v_ep.output_nano_usd_per_token,
      jsonb_build_object(p_probe_key, p_probe_result),
      case when v_passed then 'in_progress' else 'failed' end
    ) returning run_id, probe_results_json into v_run_id, v_merged;

    return jsonb_build_object(
      'runId', v_run_id,
      'status', case when v_passed then 'in_progress' else 'failed' end,
      'completedProbes', (select jsonb_agg(k order by k) from jsonb_object_keys(v_merged) as k)
    );
  end if;

  select * into v_run
    from course_ai.endpoint_qualification_runs
   where run_id = p_run_id
   for update;
  if not found then
    return jsonb_build_object('error', 'qualification_run_not_found');
  end if;
  if v_run.endpoint_id <> p_endpoint_id or v_run.actor_user_id <> p_actor_user_id then
    return jsonb_build_object('error', 'qualification_run_mismatch');
  end if;
  if v_run.status <> 'in_progress' then
    return jsonb_build_object('error', 'qualification_run_closed', 'status', v_run.status);
  end if;
  if v_run.expires_at <= clock_timestamp() then
    update course_ai.endpoint_qualification_runs
       set status = 'expired', updated_at = clock_timestamp()
     where run_id = p_run_id;
    return jsonb_build_object('error', 'qualification_run_expired');
  end if;

  v_merged := v_run.probe_results_json || jsonb_build_object(p_probe_key, p_probe_result);
  update course_ai.endpoint_qualification_runs
     set probe_results_json = v_merged,
         status = case when v_passed then 'in_progress' else 'failed' end,
         updated_at = clock_timestamp()
   where run_id = p_run_id;

  return jsonb_build_object(
    'runId', p_run_id,
    'status', case when v_passed then 'in_progress' else 'failed' end,
    'completedProbes', (select jsonb_agg(k order by k) from jsonb_object_keys(v_merged) as k)
  );
end $$;

revoke all on function course_ai.service_record_qualification_probe(uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text)
  from public, anon, authenticated;
grant execute on function course_ai.service_record_qualification_probe(uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text)
  to service_role;

create or replace function public.course_ai_service_record_qualification_probe(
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
  p_byok_private_policy text default 'none'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.service_record_qualification_probe(
    p_run_id, p_endpoint_id, p_actor_user_id, p_probe_key, p_probe_result,
    p_exact_endpoint_slug, p_region_or_tier, p_safety_retention,
    p_schema_fingerprint, p_verified_zdr_status, p_account_guardrail_id, p_byok_private_policy
  );
$$;

revoke all on function public.course_ai_service_record_qualification_probe(uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_record_qualification_probe(uuid, text, uuid, text, jsonb, text, text, boolean, text, text, text, text)
  to service_role;

-- SERVICE_ROLE ONLY: Mints an immutable qualification receipt ONLY after all 3 server-verified probes pass (F04 / A02).
create or replace function course_ai.service_mint_qualification_receipt(
  p_run_id uuid,
  p_capability_profile jsonb,
  p_supported_parameters jsonb default '[]'::jsonb,
  p_reasoning_behavior jsonb default '{}'::jsonb,
  p_financial_limits jsonb default '{}'::jsonb,
  p_probe_matrix_summary jsonb default '{}'::jsonb,
  p_ttl_days integer default 30
) returns jsonb
language plpgsql
security definer
set search_path = ''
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
    'qual-receipt-v1', v_run.run_id, v_run.endpoint_id, v_run.provider, v_run.exact_endpoint_slug,
    v_run.region_or_tier, v_run.safety_retention, v_run.model_revision, v_run.schema_fingerprint,
    v_run.retention_policy, v_run.verified_zdr_status, v_run.account_guardrail_id, v_run.byok_private_policy,
    v_run.input_nano_usd_per_token, v_run.output_nano_usd_per_token,
    p_capability_profile, p_supported_parameters, p_reasoning_behavior, p_financial_limits,
    to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )::text, 'UTF8')), 'hex');

  insert into course_ai.endpoint_qualification_receipts (
    run_id, endpoint_id, provider, exact_endpoint_slug, region_or_tier,
    safety_retention, model_revision, schema_fingerprint, retention_policy,
    verified_zdr_status, account_guardrail_id, byok_private_policy,
    input_nano_usd_per_token, output_nano_usd_per_token,
    supported_parameters, reasoning_behavior, financial_limits,
    capability_profile, probe_matrix_summary,
    qualified_at, expires_at, verified_by, digest_sha256
  ) values (
    v_run.run_id, v_run.endpoint_id, v_run.provider, v_run.exact_endpoint_slug, v_run.region_or_tier,
    v_run.safety_retention, v_run.model_revision, v_run.schema_fingerprint, v_run.retention_policy,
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
    'safetyRetention', v_run.safety_retention,
    'digestSha256', v_digest,
    'qualifiedAt', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'expiresAt', to_char(v_expires at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end $$;

revoke all on function course_ai.service_mint_qualification_receipt(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  from public, anon, authenticated;
grant execute on function course_ai.service_mint_qualification_receipt(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  to service_role;

create or replace function public.course_ai_service_mint_qualification_receipt(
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
  select course_ai.service_mint_qualification_receipt(
    p_run_id, p_capability_profile, p_supported_parameters,
    p_reasoning_behavior, p_financial_limits, p_probe_matrix_summary, p_ttl_days
  );
$$;

revoke all on function public.course_ai_service_mint_qualification_receipt(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_service_mint_qualification_receipt(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, integer)
  to service_role;

-- ============================================================================
-- 4. SAFE F02 REVIEW_BINDING V2 MIGRATION (SINGLE ATOMIC DO BLOCK, ZERO SILENT RE-APPROVAL)
-- ============================================================================

do $f02$
declare
  v_rev_ids uuid[];
begin
  lock table course_ai.active_configs, course_ai.config_revisions, course_ai.endpoint_approvals
    in share row exclusive mode;

  -- Capture ONLY currently active revisions that already satisfy review_current(r) = true BEFORE
  -- upgrading review_binding or seeding parity-preserving baseline metadata.
  select coalesce(array_agg(r.revision_id), array[]::uuid[])
    into v_rev_ids
    from course_ai.config_revisions r
    join course_ai.active_configs a on a.active_revision_id = r.revision_id
   where course_ai.review_current(r) is true;

  -- Seed baseline capability_profile + exact_endpoint_slug ONLY on the 4 live endpoints,
  -- strictly matching their existing 94a3444 hardcoded runtime limits (zero behavioral change).
  update course_ai.endpoint_approvals
     set exact_endpoint_slug = coalesce(exact_endpoint_slug, 'openai'),
         safety_retention = coalesce(safety_retention, true),
         capability_profile = coalesce(capability_profile, jsonb_build_object(
           'schemaVersion', 'endpoint-capability-v1',
           'strictJsonSchemaSupported', true,
           'temperatureSupported', true,
           'reasoningMode', 'none',
           'reasoningEffortSupported', false,
           'minReasoningBudgetTokens', 0,
           'maxOutputTokens', 1200,
           'maxInputContextTokens', 128000,
           'providerTimeoutMs', 18000,
           'measuredTokensPerSec', null
         ))
   where endpoint_id = 'openrouter-gpt-4o-mini-2024-07-18-openai'
     and model_revision = 'openai/gpt-4o-mini-2024-07-18';

  update course_ai.endpoint_approvals
     set exact_endpoint_slug = coalesce(exact_endpoint_slug, 'deepinfra/fp8'),
         safety_retention = coalesce(safety_retention, false),
         capability_profile = coalesce(capability_profile, jsonb_build_object(
           'schemaVersion', 'endpoint-capability-v1',
           'strictJsonSchemaSupported', false,
           'temperatureSupported', true,
           'reasoningMode', 'none',
           'reasoningEffortSupported', false,
           'minReasoningBudgetTokens', 0,
           'maxOutputTokens', 1200,
           'maxInputContextTokens', 32768,
           'providerTimeoutMs', 18000,
           'measuredTokensPerSec', null
         ))
   where endpoint_id = 'openrouter-mistral-small-3-2-24b-deepinfra'
     and model_revision = 'mistralai/mistral-small-3.2-24b-instruct';

  update course_ai.endpoint_approvals
     set exact_endpoint_slug = coalesce(exact_endpoint_slug, 'google-vertex/global'),
         safety_retention = coalesce(safety_retention, false),
         capability_profile = coalesce(capability_profile, jsonb_build_object(
           'schemaVersion', 'endpoint-capability-v1',
           'strictJsonSchemaSupported', true,
           'temperatureSupported', true,
           'reasoningMode', 'optional',
           'reasoningEffortSupported', true,
           'minReasoningBudgetTokens', 1024,
           'maxOutputTokens', 1800,
           'maxInputContextTokens', 200000,
           'providerTimeoutMs', 22000,
           'measuredTokensPerSec', null
         ))
   where endpoint_id = 'openrouter-claude-sonnet-5-6-google'
     and model_revision = 'anthropic/claude-sonnet-5.6';

  update course_ai.endpoint_approvals
     set exact_endpoint_slug = coalesce(exact_endpoint_slug, 'openai'),
         safety_retention = coalesce(safety_retention, true),
         capability_profile = coalesce(capability_profile, jsonb_build_object(
           'schemaVersion', 'endpoint-capability-v1',
           'strictJsonSchemaSupported', true,
           'temperatureSupported', true,
           'reasoningMode', 'optional',
           'reasoningEffortSupported', true,
           'minReasoningBudgetTokens', 1024,
           'maxOutputTokens', 1800,
           'maxInputContextTokens', 200000,
           'providerTimeoutMs', 22000,
           'measuredTokensPerSec', null
         ))
   where endpoint_id = 'openrouter-gpt-5-4-openai'
     and model_revision = 'openai/gpt-5.4';

  -- Upgrade review_binding to 'studio-review-v2' inside the same locked block (atomic under psql -f & CLI).
  execute $fn$
    create or replace function course_ai.review_binding(r course_ai.config_revisions, base_generation bigint)
    returns text
    language sql
    stable
    strict
    set search_path = ''
    set timezone = 'UTC'
    as $rb$
      select encode(sha256(convert_to(jsonb_build_array(
        'studio-review-v2', r.environment, r.revision_id, r.draft_revision, r.config_json, base_generation,
        (
          select jsonb_agg(
            jsonb_build_object(
              'endpointId', e.endpoint_id,
              'provider', e.provider,
              'exactEndpointSlug', e.exact_endpoint_slug,
              'safetyRetention', e.safety_retention,
              'modelRevision', e.model_revision,
              'modality', e.modality,
              'capabilityClass', e.capability_class,
              'region', e.region,
              'retentionPolicy', e.retention_policy,
              'zdrEnforced', e.zdr_enforced,
              'allowDataCollection', e.allow_data_collection,
              'privateDataApproved', e.private_data_approved,
              'inputNanoUsdPerToken', e.input_nano_usd_per_token,
              'outputNanoUsdPerToken', e.output_nano_usd_per_token,
              'maxRpm', e.max_rpm,
              'maxTpm', e.max_tpm,
              'maxConcurrency', e.max_concurrency,
              'approvalStatus', e.approval_status,
              'expiresAt', to_char(e.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'capabilityProfile', e.capability_profile,
              'qualificationReceiptId', e.qualification_receipt_id
            )
            order by e.endpoint_id
          )
          from course_ai.endpoint_approvals e
          where e.endpoint_id in (
            r.config_json #>> '{routing,routineTutorEndpointId}',
            r.config_json #>> '{routing,routineTutorBackupEndpointId}',
            r.config_json #>> '{routing,escalationTutorEndpointId}',
            r.config_json #>> '{routing,escalationTutorBackupEndpointId}'
          )
        )
      )::text, 'UTF8')), 'hex')
    $rb$;
  $fn$;

  execute 'revoke all on function course_ai.review_binding(course_ai.config_revisions, bigint) from public, anon, authenticated, service_role';

  -- Refresh evaluated_binding ONLY on pre-captured active revisions whose effective runtime
  -- behavior was provably unchanged by the metadata backfill (F02).
  update course_ai.config_revisions r
     set evaluated_binding = course_ai.review_binding(r, r.evaluated_generation)
   where r.revision_id = any(v_rev_ids);
end $f02$;

-- Update all 4 release governance RPCs to lock all 4 routing endpoint slots FOR SHARE (P1 #4).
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
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 or p_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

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

  perform 1 from course_ai.admin_roles
    where user_id = (v_actor->>'userId')::uuid and active and revoked_at is null and role='owner' for share;
  if not found or course_ai.admin_actor_role('ai.config.publish') is null then return null; end if;

  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_rev.config_json #>> '{routing,routineTutorEndpointId}',
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorBackupEndpointId}'
  ) order by endpoint_id for share;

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
revoke all on function course_ai.admin_publish_revision(uuid, bigint, boolean, text, text) from public, anon, service_role;
grant execute on function course_ai.admin_publish_revision(uuid, bigint, boolean, text, text) to authenticated;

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
     or p_reason is null or length(btrim(p_reason)) not between 1 and 500 or p_reason ~ '[[:cntrl:]]' then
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

  perform 1 from course_ai.admin_roles
    where user_id = (v_actor->>'userId')::uuid and active and revoked_at is null and role='owner' for share;
  if not found or course_ai.admin_actor_role('ai.config.publish') is null then return null; end if;

  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_target.config_json #>> '{routing,routineTutorEndpointId}',
    v_target.config_json #>> '{routing,routineTutorBackupEndpointId}',
    v_target.config_json #>> '{routing,escalationTutorEndpointId}',
    v_target.config_json #>> '{routing,escalationTutorBackupEndpointId}'
  ) order by endpoint_id for share;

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
revoke all on function course_ai.admin_rollback_config(text, uuid, bigint, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_rollback_config(text, uuid, bigint, boolean, text) to authenticated;

create or replace function course_ai.admin_record_evaluation_run(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_expected_binding text,
  p_corpus_id text,
  p_corpus_digest text,
  p_scorer_version text,
  p_metrics_json jsonb,
  p_report_digest text,
  p_passed boolean,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_env text;
  v_active course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_cfg_check jsonb;
  v_metrics_check jsonb;
  v_live_binding text;
  v_eval_id uuid;
  v_corpus text := btrim(coalesce(p_corpus_id, ''));
  v_scorer text := btrim(coalesce(p_scorer_version, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.eval.record');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_revision_id is null
     or p_expected_generation is null or p_expected_generation < 0
     or p_expected_binding is null or p_expected_binding !~ '^[0-9a-f]{64}$'
     or length(v_corpus) not between 1 and 128 or v_corpus <> p_corpus_id or v_corpus !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_corpus_digest is null or p_corpus_digest !~ '^[0-9a-f]{64}$'
     or length(v_scorer) not between 1 and 64 or v_scorer <> p_scorer_version or v_scorer !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'
     or p_report_digest is null or p_report_digest !~ '^[0-9a-f]{64}$'
     or p_passed is null
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_metrics_check := course_ai.validate_eval_metrics_json(p_metrics_json, p_passed);
  if not (v_metrics_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_metrics_check->'errors');
  end if;

  select environment into v_env from course_ai.config_revisions where revision_id = p_revision_id;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  select * into v_active from course_ai.active_configs where environment = v_env for update;
  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id for update;
  if not found or v_rev.environment <> v_env then
    return jsonb_build_object('error', 'not_found');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  perform 1 from course_ai.admin_roles
    where user_id = v_uid and active is true and revoked_at is null and role = 'evaluator' for share;
  if not found or course_ai.admin_actor_role('ai.eval.record') is null then
    return null;
  end if;

  if v_rev.status <> 'validated' or not v_rev.validation_passed then
    return jsonb_build_object('error', 'validation_required');
  end if;
  if v_uid = v_rev.created_by or v_uid = v_rev.updated_by then
    return jsonb_build_object('error', 'separation_of_duties_violation');
  end if;
  if v_active.generation is distinct from p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_rev.config_json #>> '{routing,routineTutorEndpointId}',
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorBackupEndpointId}'
  ) order by endpoint_id for share;

  v_cfg_check := course_ai.validate_studio_config_json(v_rev.config_json, true);
  if not (v_cfg_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_cfg_check->'errors');
  end if;

  v_live_binding := course_ai.review_binding(v_rev, v_active.generation);
  if v_live_binding is distinct from p_expected_binding then
    return jsonb_build_object('error', 'binding_mismatch', 'currentReviewBinding', v_live_binding);
  end if;

  insert into course_ai.evaluation_runs (
    revision_id, environment, draft_revision, review_binding, base_generation,
    corpus_id, corpus_digest, scorer_version, metrics_json, report_digest,
    passed, reason, recorded_by, recorded_role
  ) values (
    v_rev.revision_id, v_rev.environment, v_rev.draft_revision, v_live_binding, v_active.generation,
    v_corpus, p_corpus_digest, v_scorer, p_metrics_json, p_report_digest,
    p_passed, v_reason, v_uid, v_role
  ) returning evaluation_run_id into v_eval_id;

  if not p_passed then
    update course_ai.config_revisions
       set evaluated_binding = null,
           evaluated_generation = null,
           passing_report_sha256 = null
     where revision_id = v_rev.revision_id;
  end if;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'eval.run.recorded', 'config_revision', v_rev.revision_id::text, v_rev.environment, v_reason,
    jsonb_build_object(
      'evaluationRunId', v_eval_id,
      'reviewBinding', v_live_binding,
      'baseGeneration', v_active.generation,
      'corpusId', v_corpus,
      'corpusDigest', p_corpus_digest,
      'scorerVersion', v_scorer,
      'reportDigest', p_report_digest,
      'passed', p_passed
    )
  );

  return jsonb_build_object(
    'evaluationRunId', v_eval_id,
    'revisionId', v_rev.revision_id,
    'environment', v_rev.environment,
    'reviewBinding', v_live_binding,
    'baseGeneration', v_active.generation,
    'reportDigest', p_report_digest,
    'passed', p_passed
  );
end $$;
revoke all on function course_ai.admin_record_evaluation_run(uuid, bigint, text, text, text, text, jsonb, text, boolean, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_record_evaluation_run(uuid, bigint, text, text, text, text, jsonb, text, boolean, boolean, text) to authenticated;

create or replace function course_ai.admin_record_release_approval(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_expected_binding text,
  p_evaluation_run_id uuid,
  p_decision text,
  p_step_up_confirmed boolean,
  p_rationale text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_env text;
  v_active course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_eval course_ai.evaluation_runs;
  v_cfg_check jsonb;
  v_live_binding text;
  v_approval_id uuid;
  v_rationale text := btrim(coalesce(p_rationale, ''));
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.release.approve');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_revision_id is null
     or p_expected_generation is null or p_expected_generation < 0
     or p_expected_binding is null or p_expected_binding !~ '^[0-9a-f]{64}$'
     or p_decision is null or p_decision not in ('approved', 'rejected')
     or (p_decision = 'approved' and p_evaluation_run_id is null)
     or length(v_rationale) not between 1 and 500 or v_rationale ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  select environment into v_env from course_ai.config_revisions where revision_id = p_revision_id;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  select * into v_active from course_ai.active_configs where environment = v_env for update;
  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id for update;
  if not found or v_rev.environment <> v_env then
    return jsonb_build_object('error', 'not_found');
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  perform 1 from course_ai.admin_roles
    where user_id = v_uid and active is true and revoked_at is null and role = 'evaluator' for share;
  if not found or course_ai.admin_actor_role('ai.release.approve') is null then
    return null;
  end if;

  if v_rev.status <> 'validated' or not v_rev.validation_passed then
    return jsonb_build_object('error', 'validation_required');
  end if;
  if v_uid = v_rev.created_by or v_uid = v_rev.updated_by then
    return jsonb_build_object('error', 'separation_of_duties_violation');
  end if;
  if v_active.generation is distinct from p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_rev.config_json #>> '{routing,routineTutorEndpointId}',
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorEndpointId}',
    v_rev.config_json #>> '{routing,escalationTutorBackupEndpointId}'
  ) order by endpoint_id for share;

  v_live_binding := course_ai.review_binding(v_rev, v_active.generation);
  if v_live_binding is distinct from p_expected_binding then
    return jsonb_build_object('error', 'binding_mismatch', 'currentReviewBinding', v_live_binding);
  end if;

  if p_evaluation_run_id is not null then
    select * into v_eval from course_ai.evaluation_runs where evaluation_run_id = p_evaluation_run_id;
    if not found or v_eval.revision_id <> v_rev.revision_id then
      return jsonb_build_object('error', 'evaluation_not_found');
    end if;
  end if;

  if p_decision = 'approved' then
    v_cfg_check := course_ai.validate_studio_config_json(v_rev.config_json, true);
    if not (v_cfg_check->>'valid')::boolean then
      return jsonb_build_object('error', 'validation_failed', 'errors', v_cfg_check->'errors');
    end if;
    if not v_eval.passed
       or v_eval.review_binding is distinct from v_live_binding
       or v_eval.base_generation is distinct from v_active.generation then
      return jsonb_build_object('error', 'passing_evaluation_required');
    end if;
    update course_ai.config_revisions
       set evaluated_binding = v_live_binding,
           evaluated_generation = v_active.generation,
           passing_report_sha256 = v_eval.report_digest
     where revision_id = v_rev.revision_id;
  else
    update course_ai.config_revisions
       set evaluated_binding = null,
           evaluated_generation = null,
           passing_report_sha256 = null
     where revision_id = v_rev.revision_id;
  end if;

  insert into course_ai.release_approvals (
    revision_id, environment, draft_revision, review_binding, base_generation,
    evaluation_run_id, decision, rationale, approver_user_id, approver_role
  ) values (
    v_rev.revision_id, v_rev.environment, v_rev.draft_revision, v_live_binding, v_active.generation,
    p_evaluation_run_id, p_decision, v_rationale, v_uid, v_role
  ) returning approval_id into v_approval_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role,
    case when p_decision = 'approved' then 'release.approved' else 'release.rejected' end,
    'config_revision', v_rev.revision_id::text, v_rev.environment, v_rationale,
    jsonb_build_object(
      'approvalId', v_approval_id,
      'evaluationRunId', p_evaluation_run_id,
      'reviewBinding', v_live_binding,
      'baseGeneration', v_active.generation,
      'decision', p_decision
    )
  );

  return jsonb_build_object(
    'approvalId', v_approval_id,
    'revisionId', v_rev.revision_id,
    'environment', v_rev.environment,
    'reviewBinding', v_live_binding,
    'baseGeneration', v_active.generation,
    'evaluationRunId', p_evaluation_run_id,
    'decision', p_decision
  );
end $$;
revoke all on function course_ai.admin_record_release_approval(uuid, bigint, text, uuid, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_record_release_approval(uuid, bigint, text, uuid, text, boolean, text) to authenticated;

-- ============================================================================
-- 5. F05 / F12: ENDPOINT UPSERT V1 (SECURITY INVALIDATION) & ADDITIVE V2
-- ============================================================================

-- Patch v1 in-place (preserving exact 17-arg signature) so ANY security-relevant change
-- immediately invalidates stale `capability_profile` and `qualification_receipt_id` (F12).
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
        -- F12: Clear stale qualification on any security-relevant change; preserve only on non-security edits.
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

-- Additive v2 endpoint upsert: verifies server-issued immutable receipt ID (never accepts browser capability blobs — F04 / F05 / F12).
create or replace function course_ai.admin_upsert_endpoint_v2(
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
  p_reason text,
  p_exact_endpoint_slug text default null,
  p_safety_retention boolean default null,
  p_qualification_receipt_id uuid default null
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
  v_slug text := case when p_exact_endpoint_slug is null then null else btrim(p_exact_endpoint_slug) end;
  v_existing course_ai.endpoint_approvals;
  v_has_existing boolean := false;
  v_receipt course_ai.endpoint_qualification_receipts;
  v_security_changed boolean := false;
  v_final_slug text;
  v_final_safety boolean;
  v_final_cap jsonb;
  v_final_receipt_id uuid;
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
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]'
     or (p_exact_endpoint_slug is not null and (length(v_slug) not between 1 and 160 or v_slug <> p_exact_endpoint_slug or v_slug ~ '[[:space:][:cntrl:]]')) then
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

  if p_qualification_receipt_id is not null then
    select * into v_receipt
      from course_ai.endpoint_qualification_receipts
     where receipt_id = p_qualification_receipt_id;
    if not found then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_not_found'));
    end if;
    if v_receipt.expires_at <= clock_timestamp() then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_expired'));
    end if;
    if v_receipt.endpoint_id <> v_id
       or v_receipt.provider <> v_provider
       or v_receipt.model_revision <> v_model
       or v_receipt.retention_policy <> v_retention
       or v_receipt.input_nano_usd_per_token <> p_input_nano_usd_per_token
       or v_receipt.output_nano_usd_per_token <> p_output_nano_usd_per_token
       or (v_slug is not null and v_receipt.exact_endpoint_slug <> v_slug)
       or (p_safety_retention is not null and v_receipt.safety_retention <> p_safety_retention)
       or (v_receipt.region_or_tier is not null and v_receipt.region_or_tier <> v_region) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_mismatch'));
    end if;

    v_final_slug := v_receipt.exact_endpoint_slug;
    v_final_safety := v_receipt.safety_retention;
    v_final_cap := v_receipt.capability_profile;
    v_final_receipt_id := v_receipt.receipt_id;
  else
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
        or v_existing.output_nano_usd_per_token is distinct from p_output_nano_usd_per_token
        or (v_slug is not null and v_existing.exact_endpoint_slug is distinct from v_slug)
        or (p_safety_retention is not null and v_existing.safety_retention is distinct from p_safety_retention);
    end if;

    -- P1 #3: Never attach unverified caller-supplied exact_endpoint_slug or safety_retention onto an
    -- approved endpoint without a receipt, AND block 2-step draft->approved promotion of unverified metadata.
    if p_approval_status = 'approved'
       and (
         (v_slug is not null and (not v_has_existing or v_existing.exact_endpoint_slug is distinct from v_slug))
         or (p_safety_retention is not null and (not v_has_existing or v_existing.safety_retention is distinct from p_safety_retention))
         or (
           v_has_existing
           and v_existing.approval_status <> 'approved'
           and v_existing.qualification_receipt_id is null
           and v_existing.capability_profile is null
           and (coalesce(v_slug, v_existing.exact_endpoint_slug) is not null or coalesce(p_safety_retention, v_existing.safety_retention) is not null)
         )
       ) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_required_for_exact_slug'));
    end if;

    if v_security_changed then
      -- F12: Clear stale qualification metadata on any security-relevant change (for drafts, preserve draft slug/safety only when explicitly passed).
      v_final_slug := case when p_approval_status = 'approved' then null else v_slug end;
      v_final_safety := case when p_approval_status = 'approved' then null else p_safety_retention end;
      v_final_cap := null;
      v_final_receipt_id := null;
    elsif not v_has_existing then
      v_final_slug := case when p_approval_status = 'approved' then null else v_slug end;
      v_final_safety := case when p_approval_status = 'approved' then null else p_safety_retention end;
      v_final_cap := null;
      v_final_receipt_id := null;
    else
      v_final_slug := coalesce(v_slug, v_existing.exact_endpoint_slug);
      v_final_safety := coalesce(p_safety_retention, v_existing.safety_retention);
      v_final_cap := v_existing.capability_profile;
      v_final_receipt_id := v_existing.qualification_receipt_id;
    end if;
  end if;

  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, exact_endpoint_slug, safety_retention, model_revision,
    modality, capability_class, region, retention_policy,
    zdr_enforced, allow_data_collection, private_data_approved,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency,
    capability_profile, qualification_receipt_id,
    approval_status, approved_by, approved_at, expires_at, updated_at
  ) values (
    v_id, v_provider, v_final_slug, v_final_safety, v_model,
    p_modality, p_capability_class, v_region, v_retention,
    true, false, p_private_data_approved,
    p_input_nano_usd_per_token, p_output_nano_usd_per_token,
    p_max_rpm, p_max_tpm, p_max_concurrency,
    v_final_cap, v_final_receipt_id,
    p_approval_status,
    case when p_approval_status = 'approved' then v_uid::text else null end,
    case when p_approval_status = 'approved' then statement_timestamp() else null end,
    p_expires_at,
    statement_timestamp()
  )
  on conflict (endpoint_id) do update
    set provider = excluded.provider,
        exact_endpoint_slug = excluded.exact_endpoint_slug,
        safety_retention = excluded.safety_retention,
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
        capability_profile = excluded.capability_profile,
        qualification_receipt_id = excluded.qualification_receipt_id,
        approval_status = excluded.approval_status,
        approved_by = case when excluded.approval_status = 'approved' then v_uid::text else course_ai.endpoint_approvals.approved_by end,
        approved_at = case when excluded.approval_status = 'approved' then statement_timestamp() else course_ai.endpoint_approvals.approved_at end,
        expires_at = excluded.expires_at,
        updated_at = statement_timestamp();

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.upsert_v2', 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object(
      'provider', v_provider,
      'exactEndpointSlug', v_final_slug,
      'safetyRetention', v_final_safety,
      'modelRevision', v_model,
      'capabilityClass', p_capability_class,
      'approvalStatus', p_approval_status,
      'privateDataApproved', p_private_data_approved,
      'qualificationReceiptId', v_final_receipt_id,
      'qualificationInvalidated', v_security_changed
    )
  );

  return jsonb_build_object(
    'endpointId', v_id,
    'exactEndpointSlug', v_final_slug,
    'safetyRetention', v_final_safety,
    'approvalStatus', p_approval_status,
    'privateDataApproved', p_private_data_approved,
    'qualificationReceiptId', v_final_receipt_id,
    'qualificationInvalidated', v_security_changed,
    'expiresAt', p_expires_at
  );
end $$;

revoke all on function course_ai.admin_upsert_endpoint_v2(
  text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text, text, boolean, uuid
) from public, anon, service_role;
grant execute on function course_ai.admin_upsert_endpoint_v2(
  text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text, text, boolean, uuid
) to authenticated;

create or replace function public.course_ai_admin_upsert_endpoint_v2(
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
  p_reason text,
  p_exact_endpoint_slug text default null,
  p_safety_retention boolean default null,
  p_qualification_receipt_id uuid default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.admin_upsert_endpoint_v2(
    p_endpoint_id, p_provider, p_model_revision, p_modality, p_capability_class,
    p_region, p_retention_policy, p_private_data_approved,
    p_input_nano_usd_per_token, p_output_nano_usd_per_token,
    p_max_rpm, p_max_tpm, p_max_concurrency,
    p_approval_status, p_expires_at, p_step_up_confirmed, p_reason,
    p_exact_endpoint_slug, p_safety_retention, p_qualification_receipt_id
  );
$$;

revoke all on function public.course_ai_admin_upsert_endpoint_v2(
  text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text, text, boolean, uuid
) from public, anon, service_role;
grant execute on function public.course_ai_admin_upsert_endpoint_v2(
  text, text, text, text, text, text, text, boolean, bigint, bigint, integer, integer, integer, text, timestamptz, boolean, text, text, boolean, uuid
) to authenticated;

-- Mirror 2-step draft->approved guard on admin_set_endpoint_status so unqualified draft slug/safety metadata cannot be promoted without a receipt.
create or replace function course_ai.admin_set_endpoint_status(
  p_endpoint_id text,
  p_approval_status text,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_perm text;
  v_actor jsonb;
  v_uid uuid;
  v_role text;
  v_id text := btrim(coalesce(p_endpoint_id, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_ep course_ai.endpoint_approvals;
begin
  if v_read_actor is null then
    return null;
  end if;
  if course_ai.admin_actor_role('ai.emergency.disable') is null
     and course_ai.admin_actor_role('ai.endpoint.approve') is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if length(v_id) not between 1 and 128 or v_id <> p_endpoint_id or v_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_approval_status is null or p_approval_status not in ('approved', 'revoked', 'quarantined')
     or length(v_reason) not between 1 and 500 or v_reason ~ '[[:cntrl:]]' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_perm := case when p_approval_status = 'approved' then 'ai.endpoint.approve' else 'ai.emergency.disable' end;
  v_actor := course_ai.admin_actor_role(v_perm);
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_approval_status = 'approved' and not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  perform pg_advisory_xact_lock(2, hashtext(v_id));
  select * into v_ep from course_ai.endpoint_approvals where endpoint_id = v_id for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;

  if p_approval_status = 'approved' then
    if v_ep.model_revision ~* '[[:space:]]|^(?:openrouter/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)' then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('forbidden_model_revision_slug'));
    end if;
    if not course_ai.is_strict_zdr_retention_policy(v_ep.retention_policy) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('zdr_retention_policy_invalid'));
    end if;
    if not v_ep.private_data_approved or not v_ep.zdr_enforced or v_ep.allow_data_collection then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('private_zdr_policy_required'));
    end if;
    if v_ep.input_nano_usd_per_token = 0 and v_ep.output_nano_usd_per_token = 0 then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('paid_pricing_required'));
    end if;
    if v_ep.expires_at <= statement_timestamp() then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('approval_expired'));
    end if;
    if v_ep.approval_status <> 'approved'
       and v_ep.qualification_receipt_id is null
       and v_ep.capability_profile is null
       and (v_ep.exact_endpoint_slug is not null or v_ep.safety_retention is not null) then
      return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('qualification_receipt_required_for_exact_slug'));
    end if;
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  update course_ai.endpoint_approvals
     set approval_status = p_approval_status,
         approved_by = case when p_approval_status = 'approved' then v_uid::text else approved_by end,
         approved_at = case when p_approval_status = 'approved' then statement_timestamp() else approved_at end,
         updated_at = statement_timestamp()
   where endpoint_id = v_id;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'endpoint.status.' || p_approval_status, 'endpoint_approval', v_id, null, v_reason,
    jsonb_build_object('previousStatus', v_ep.approval_status, 'approvalStatus', p_approval_status)
  );

  return jsonb_build_object('endpointId', v_id, 'approvalStatus', p_approval_status);
end $$;
revoke all on function course_ai.admin_set_endpoint_status(text, text, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_endpoint_status(text, text, boolean, text) to authenticated;

-- ============================================================================
-- 6. A07 / F03: VALIDATE_STUDIO_CONFIG_JSON (49 KB + V8.3 + ESCALATION) & DUAL-TIER ADMIT_FOR_RUN
-- ============================================================================

create or replace function course_ai.validate_studio_config_json(
  p_config jsonb,
  p_check_live_endpoints boolean default false
) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_errors jsonb := '[]'::jsonb;
  v_primary text;
  v_backup text;
  v_esc_primary text;
  v_esc_backup text;
  ep_primary course_ai.endpoint_approvals;
  ep_backup course_ai.endpoint_approvals;
  ep_esc_primary course_ai.endpoint_approvals;
  ep_esc_backup course_ai.endpoint_approvals;
  v_flag text;
  v_skills jsonb;
  v_skill_elem jsonb;
  v_skill_text text;
  v_seen_skills text[] := array[]::text[];
  v_has_course_explainer boolean := false;
  v_skills_valid boolean := true;
  v_v83 jsonb;
  v_active_profile text;
  v_receipt_expired boolean := false;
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

  -- A07: Raise serialized config cap from 16 KB to 49 KB to hold v83Policy + escalation slots safely.
  if length(p_config::text) > 49152 then
    v_errors := v_errors || to_jsonb('config exceeds 49152 serialized characters'::text);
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

  -- Optional escalation tier endpoints (for adaptive dual-tier routing)
  if (p_config->'routing') ? 'escalationTutorEndpointId' then
    if jsonb_typeof(p_config->'routing'->'escalationTutorEndpointId') not in ('null', 'string') then
      v_errors := v_errors || to_jsonb('routing.escalationTutorEndpointId must be null or string'::text);
    elsif jsonb_typeof(p_config->'routing'->'escalationTutorEndpointId') = 'string' then
      v_esc_primary := p_config->'routing'->>'escalationTutorEndpointId';
      if length(v_esc_primary) not between 1 and 128 or v_esc_primary <> btrim(v_esc_primary) then
        v_errors := v_errors || to_jsonb('routing.escalationTutorEndpointId must be a trimmed 1-128 character string'::text);
        v_esc_primary := null;
      end if;
    end if;
  end if;

  if (p_config->'routing') ? 'escalationTutorBackupEndpointId' then
    if jsonb_typeof(p_config->'routing'->'escalationTutorBackupEndpointId') not in ('null', 'string') then
      v_errors := v_errors || to_jsonb('routing.escalationTutorBackupEndpointId must be null or string'::text);
    elsif jsonb_typeof(p_config->'routing'->'escalationTutorBackupEndpointId') = 'string' then
      v_esc_backup := p_config->'routing'->>'escalationTutorBackupEndpointId';
      if length(v_esc_backup) not between 1 and 128 or v_esc_backup <> btrim(v_esc_backup) then
        v_errors := v_errors || to_jsonb('routing.escalationTutorBackupEndpointId must be a trimmed 1-128 character string'::text);
        v_esc_backup := null;
      end if;
    end if;
  end if;

  -- Optional v83Policy validation
  if p_config ? 'v83Policy' and jsonb_typeof(p_config->'v83Policy') <> 'null' then
    v_v83 := p_config->'v83Policy';
    if jsonb_typeof(v_v83) <> 'object' then
      v_errors := v_errors || to_jsonb('v83Policy must be a JSON object'::text);
    else
      v_active_profile := v_v83->>'activeProfile';
      if v_active_profile is not null and v_active_profile not in ('lean', 'affordable', 'premium', 'adaptive', 'custom') then
        v_errors := v_errors || to_jsonb('v83Policy.activeProfile must be lean, affordable, premium, adaptive, or custom'::text);
      end if;
      if v_active_profile = 'adaptive' and v_primary is not null and v_esc_primary is null then
        v_errors := v_errors || to_jsonb('adaptive profile requires routing.escalationTutorEndpointId'::text);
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

  if v_esc_backup is not null and v_esc_primary is null then
    v_errors := v_errors || to_jsonb('escalation backup endpoint requires an escalation primary endpoint'::text);
  elsif v_esc_backup is not null and v_esc_backup = v_esc_primary then
    v_errors := v_errors || to_jsonb('escalation backup endpoint must differ from escalation primary endpoint'::text);
  end if;

  if p_check_live_endpoints then
    if v_primary is not null then
      select * into ep_primary from course_ai.endpoint_approvals where endpoint_id = v_primary;
      v_receipt_expired := found and ep_primary.qualification_receipt_id is not null and not exists (
        select 1 from course_ai.endpoint_qualification_receipts qr
         where qr.receipt_id = ep_primary.qualification_receipt_id
           and qr.expires_at > clock_timestamp()
      );
      if not found
         or not ep_primary.private_data_approved
         or (ep_primary.input_nano_usd_per_token = 0 and ep_primary.output_nano_usd_per_token = 0)
         or ep_primary.approval_status <> 'approved'
         or not ep_primary.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_primary.retention_policy)
         or ep_primary.allow_data_collection
         or ep_primary.expires_at <= clock_timestamp()
         or v_receipt_expired
         or ep_primary.modality <> 'text'
         or ep_primary.capability_class <> 'routine_tutor' then
        v_errors := v_errors || to_jsonb('primary endpoint is not currently approved, unexpired, ZDR routine_tutor text endpoint'::text);
      end if;
    end if;

    if v_backup is not null then
      select * into ep_backup from course_ai.endpoint_approvals where endpoint_id = v_backup;
      v_receipt_expired := found and ep_backup.qualification_receipt_id is not null and not exists (
        select 1 from course_ai.endpoint_qualification_receipts qr
         where qr.receipt_id = ep_backup.qualification_receipt_id
           and qr.expires_at > clock_timestamp()
      );
      if not found
         or not ep_backup.private_data_approved
         or (ep_backup.input_nano_usd_per_token = 0 and ep_backup.output_nano_usd_per_token = 0)
         or ep_backup.approval_status <> 'approved'
         or not ep_backup.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_backup.retention_policy)
         or ep_backup.allow_data_collection
         or ep_backup.expires_at <= clock_timestamp()
         or v_receipt_expired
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

    if v_esc_primary is not null then
      select * into ep_esc_primary from course_ai.endpoint_approvals where endpoint_id = v_esc_primary;
      v_receipt_expired := found and ep_esc_primary.qualification_receipt_id is not null and not exists (
        select 1 from course_ai.endpoint_qualification_receipts qr
         where qr.receipt_id = ep_esc_primary.qualification_receipt_id
           and qr.expires_at > clock_timestamp()
      );
      if not found
         or not ep_esc_primary.private_data_approved
         or (ep_esc_primary.input_nano_usd_per_token = 0 and ep_esc_primary.output_nano_usd_per_token = 0)
         or ep_esc_primary.approval_status <> 'approved'
         or not ep_esc_primary.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_esc_primary.retention_policy)
         or ep_esc_primary.allow_data_collection
         or ep_esc_primary.expires_at <= clock_timestamp()
         or v_receipt_expired
         or ep_esc_primary.modality <> 'text'
         or ep_esc_primary.capability_class not in ('routine_tutor', 'deep_tutor') then
        v_errors := v_errors || to_jsonb('escalation primary endpoint is not currently approved, unexpired, ZDR text endpoint'::text);
      end if;
    end if;

    if v_esc_backup is not null then
      select * into ep_esc_backup from course_ai.endpoint_approvals where endpoint_id = v_esc_backup;
      v_receipt_expired := found and ep_esc_backup.qualification_receipt_id is not null and not exists (
        select 1 from course_ai.endpoint_qualification_receipts qr
         where qr.receipt_id = ep_esc_backup.qualification_receipt_id
           and qr.expires_at > clock_timestamp()
      );
      if not found
         or not ep_esc_backup.private_data_approved
         or (ep_esc_backup.input_nano_usd_per_token = 0 and ep_esc_backup.output_nano_usd_per_token = 0)
         or ep_esc_backup.approval_status <> 'approved'
         or not ep_esc_backup.zdr_enforced
         or not course_ai.is_strict_zdr_retention_policy(ep_esc_backup.retention_policy)
         or ep_esc_backup.allow_data_collection
         or ep_esc_backup.expires_at <= clock_timestamp()
         or v_receipt_expired
         or ep_esc_backup.modality <> 'text'
         or ep_esc_backup.capability_class not in ('routine_tutor', 'deep_tutor') then
        v_errors := v_errors || to_jsonb('escalation backup endpoint is not currently approved, unexpired, ZDR text endpoint'::text);
      elsif ep_esc_primary.endpoint_id is not null and (
        ep_esc_backup.region <> ep_esc_primary.region
        or ep_esc_backup.retention_policy <> ep_esc_primary.retention_policy
        or ep_esc_backup.capability_class <> ep_esc_primary.capability_class
      ) then
        v_errors := v_errors || to_jsonb('escalation backup endpoint downgrades region, retention, or capability class'::text);
      end if;
    end if;
  end if;

  return jsonb_build_object('valid', jsonb_array_length(v_errors) = 0, 'errors', v_errors);
end $$;

revoke all on function course_ai.validate_studio_config_json(jsonb, boolean)
  from public, anon, authenticated, service_role;

-- Dual-tier atomic `admit_for_run`: enforces `lean` lock, receipt expiry, 4-slot locking,
-- strict per-tier backup failover, and zero post-dispatch downgrade (F03 / F14).
create or replace function course_ai.admit_for_run(
  who uuid,
  endpoint text,
  period text,
  pool text,
  capability_name text,
  n_in integer,
  n_out integer,
  claiming uuid default null,
  run_scope uuid default null
) returns jsonb
language plpgsql
set search_path = ''
set timezone = 'UTC'
as $$
declare
  ep course_ai.endpoint_approvals;
  pol course_ai.budget_policies;
  aq course_ai.account_quotas;
  has_aq boolean := false;
  cfg course_ai.active_configs;
  rev course_ai.config_revisions;
  v_posture text := 'NO_GO';
  v_canary_ok boolean := false;
  v_active_profile text := 'affordable';
  v_primary_id text;
  v_backup_id text;
  v_esc_primary_id text;
  v_esc_backup_id text;
  v_has_eligible_primary_fail boolean;
  v_has_prior_backup boolean;
  v_has_disqualifying_attempt boolean;
  v_has_prior_claimed_or_settled boolean;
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
     or ep.capability_class not in ('routine_tutor', 'deep_tutor')
     or capability_name <> 'tutor' or pool <> 'student_pool' then
    return jsonb_build_object('error','endpoint_not_approved');
  end if;
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    return jsonb_build_object('error','zdr_retention_policy_invalid');
  end if;
  if ep.qualification_receipt_id is not null and not exists (
    select 1 from course_ai.endpoint_qualification_receipts qr
     where qr.receipt_id = ep.qualification_receipt_id
       and qr.expires_at > clock_timestamp()
  ) then
    return jsonb_build_object('error','endpoint_qualification_expired');
  end if;

  select * into pol from course_ai.budget_policies where active and period_key=period for share;
  if not found then return jsonb_build_object('error','budget_policy_missing'); end if;

  amount := course_ai.compute_reserve_micro_usd(n_in,n_out,ep.input_nano_usd_per_token,ep.output_nano_usd_per_token);
  if amount <= 0 then return jsonb_build_object('error','invalid_reserve'); end if;
  extra := case when claiming is null then amount else 0 end;

  select * into aq from course_ai.account_quotas where user_id=who and period_key=period for share;
  has_aq := found;
  if has_aq and aq.ai_paused then
    return jsonb_build_object('error','account_ai_paused');
  end if;
  if has_aq and (aq.expires_at is null or aq.expires_at > clock_timestamp()) then
    cap := least(aq.cap_micro_usd, pol.student_pool_micro_usd, pol.global_cap_micro_usd);
  else
    cap := least(pol.default_account_cap_micro_usd, pol.student_pool_micro_usd, pol.global_cap_micro_usd);
  end if;

  if course_ai.current_exposure_micro_usd(period,who) + extra > cap then
    return jsonb_build_object('error','account_budget_exhausted');
  end if;
  if course_ai.current_exposure_micro_usd(period,null,pool) + extra > pol.student_pool_micro_usd then
    return jsonb_build_object('error','pool_budget_exhausted');
  end if;
  if course_ai.current_exposure_micro_usd(period) + extra > pol.global_cap_micro_usd then
    return jsonb_build_object('error','global_budget_exhausted');
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error','release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = who
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error','canary_account_not_eligible');
    end if;
  else
    v_canary_ok := true;
  end if;

  select * into cfg from course_ai.active_configs where environment=pol.runtime_environment for share;
  select * into rev from course_ai.config_revisions
    where revision_id=cfg.active_revision_id and environment=cfg.environment for share;

  v_active_profile := coalesce(rev.config_json #>> '{v83Policy,activeProfile}', 'affordable');
  if v_active_profile = 'lean' then
    return jsonb_build_object('error','lean_profile_local_only');
  end if;

  v_primary_id := rev.config_json #>> '{routing,routineTutorEndpointId}';
  v_backup_id := rev.config_json #>> '{routing,routineTutorBackupEndpointId}';
  v_esc_primary_id := rev.config_json #>> '{routing,escalationTutorEndpointId}';
  v_esc_backup_id := rev.config_json #>> '{routing,escalationTutorBackupEndpointId}';

  perform 1
    from course_ai.endpoint_approvals
   where endpoint_id in (v_primary_id, v_backup_id, v_esc_primary_id, v_esc_backup_id)
   order by endpoint_id
     for share;

  if rev.status is distinct from 'published' or not rev.validation_passed
     or course_ai.review_current(rev) is not true
     or (course_ai.validate_studio_config_json(rev.config_json,true)->>'valid')::boolean is not true then
    return jsonb_build_object('error','inactive_route');
  end if;

  if v_primary_id is not distinct from endpoint then
    if ep.capability_class <> 'routine_tutor' then
      return jsonb_build_object('error','endpoint_not_approved');
    end if;
    -- F03: Allow pre-dispatch fallback to affordable if premium was never claimed,
    -- but strictly forbid downgrading after ANY dispatch has been claimed/settled/uncertain
    -- or after another tier's endpoint was already dispatched (even if failed_unbilled).
    if run_scope is not null then
      select coalesce(bool_or(
        (claiming is null or a.attempt_id <> claiming)
        and a.endpoint_id <> endpoint
        and (
          a.dispatch_state in ('sending', 'uncertain_quarantined', 'settled')
          or a.dispatched_at is not null
        )
      ), false)
        into v_has_prior_claimed_or_settled
        from course_ai.ledger_attempts a
       where a.user_id = who
         and a.run_id = run_scope;
      if v_has_prior_claimed_or_settled then
        return jsonb_build_object('error','downgrade_after_dispatch_forbidden');
      end if;
    end if;

  elsif v_backup_id is not null and v_backup_id = endpoint and v_backup_id is distinct from v_primary_id then
    if ep.capability_class <> 'routine_tutor' then
      return jsonb_build_object('error','endpoint_not_approved');
    end if;
    if run_scope is null then
      return jsonb_build_object('error','backup_not_authorized');
    end if;

    select
      coalesce(bool_or(
        a.endpoint_id = v_primary_id
        and a.dispatch_state = 'failed_unbilled'
        and a.dispatched_at is not null
        and a.http_status in (404, 502, 503)
        and a.retry_after_sec is null
      ), false),
      coalesce(bool_or(
        a.endpoint_id <> v_primary_id
        and a.dispatch_state <> 'released'
        and (claiming is null or a.attempt_id <> claiming)
      ), false),
      coalesce(bool_or(
        (claiming is null or a.attempt_id <> claiming)
        and (
          a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined', 'settled')
          or a.http_status = 429
          or a.retry_after_sec is not null
        )
      ), false)
    into v_has_eligible_primary_fail, v_has_prior_backup, v_has_disqualifying_attempt
    from course_ai.ledger_attempts a
    where a.user_id = who
      and a.run_id = run_scope;

    if not v_has_eligible_primary_fail or v_has_prior_backup or v_has_disqualifying_attempt then
      return jsonb_build_object('error','backup_not_authorized');
    end if;

  elsif v_esc_primary_id is not null and v_esc_primary_id = endpoint
        and v_active_profile in ('adaptive', 'premium', 'custom') then
    if run_scope is not null then
      select coalesce(bool_or(
        (claiming is null or a.attempt_id <> claiming)
        and a.endpoint_id <> endpoint
        and (
          a.dispatch_state in ('sending', 'uncertain_quarantined', 'settled')
          or a.dispatched_at is not null
        )
      ), false)
        into v_has_prior_claimed_or_settled
        from course_ai.ledger_attempts a
       where a.user_id = who
         and a.run_id = run_scope;
      if v_has_prior_claimed_or_settled then
        return jsonb_build_object('error','escalation_after_dispatch_forbidden');
      end if;
    end if;

  elsif v_esc_backup_id is not null and v_esc_backup_id = endpoint
        and v_esc_backup_id is distinct from v_esc_primary_id
        and v_active_profile in ('adaptive', 'premium', 'custom') then
    if run_scope is null then
      return jsonb_build_object('error','backup_not_authorized');
    end if;

    select
      coalesce(bool_or(
        a.endpoint_id = v_esc_primary_id
        and a.dispatch_state = 'failed_unbilled'
        and a.dispatched_at is not null
        and a.http_status in (404, 502, 503)
        and a.retry_after_sec is null
      ), false),
      coalesce(bool_or(
        a.endpoint_id <> v_esc_primary_id
        and a.dispatch_state <> 'released'
        and (claiming is null or a.attempt_id <> claiming)
      ), false),
      coalesce(bool_or(
        (claiming is null or a.attempt_id <> claiming)
        and (
          a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined', 'settled')
          or a.http_status = 429
          or a.retry_after_sec is not null
        )
      ), false)
    into v_has_eligible_primary_fail, v_has_prior_backup, v_has_disqualifying_attempt
    from course_ai.ledger_attempts a
    where a.user_id = who
      and a.run_id = run_scope;

    if not v_has_eligible_primary_fail or v_has_prior_backup or v_has_disqualifying_attempt then
      return jsonb_build_object('error','backup_not_authorized');
    end if;
  else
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
    cfg.generation, rev.evaluated_binding, rev.passing_report_sha256, to_jsonb(pol), cap,
    (has_aq and aq.ai_paused), endpoint, v_posture, v_canary_ok, ep.qualification_receipt_id
  )::text,'UTF8')),'hex');
  return jsonb_build_object('binding',binding,'reservedMicroUsd',amount);
end $$;

revoke all on function course_ai.admit_for_run(uuid, text, text, text, text, integer, integer, uuid, uuid)
  from public, anon, authenticated, service_role;

-- P2 #7: Enforce qualification_receipt_id expiry and lean profile lock parity on workflow envelope RPCs.
create or replace function course_ai.is_environment_lean_profile(p_environment text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
      from course_ai.active_configs ac
      join course_ai.config_revisions cr on cr.revision_id = ac.active_revision_id
     where ac.environment = p_environment
       and coalesce(cr.config_json #>> '{v83Policy,activeProfile}', 'affordable') = 'lean'
  );
$$;
revoke all on function course_ai.is_environment_lean_profile(text) from public, anon, authenticated, service_role;

create or replace function course_ai.is_endpoint_qualification_valid(p_receipt_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_receipt_id is null or exists (
    select 1
      from course_ai.endpoint_qualification_receipts qr
     where qr.receipt_id = p_receipt_id
       and qr.expires_at > clock_timestamp()
  );
$$;
revoke all on function course_ai.is_endpoint_qualification_valid(uuid) from public, anon, authenticated, service_role;

create or replace function course_ai.reserve_workflow_envelope(
  p_user_id uuid,
  p_run_id uuid,
  p_workflow_kind text,
  p_quota_group text,
  p_period_key text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_stages jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing course_ai.workflow_envelopes;
  pol course_ai.budget_policies;
  aq course_ai.account_quotas;
  v_has_aq boolean;
  ep course_ai.endpoint_approvals;
  v_posture text;
  v_canary_ok boolean := false;
  v_stage jsonb;
  v_stage_name text;
  v_endpoint_id text;
  v_capability text;
  v_est_in integer;
  v_est_out integer;
  v_stage_reserve bigint;
  v_total_reserve bigint := 0;
  v_planned jsonb := '[]'::jsonb;
  v_ep_id text;
  v_account_cap bigint;
  v_pool_cap bigint;
  v_account_exp bigint;
  v_pool_exp bigint;
  v_global_exp bigint;
  v_active_slots integer;
  v_recent_rpm integer;
  v_recent_tpm bigint;
  v_stage_count_for_ep integer;
  v_stage_tokens_for_ep bigint;
  v_envelope_id uuid;
  v_idx integer := 0;
begin
  if p_user_id is null
     or p_workflow_kind is null or length(btrim(p_workflow_kind)) not between 1 and 64 or p_workflow_kind <> btrim(p_workflow_kind)
     or p_quota_group is null or p_quota_group not in ('student_pool', 'shared_pool')
     or p_period_key is null or p_period_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_stages is null or jsonb_typeof(p_stages) <> 'array'
     or jsonb_array_length(p_stages) not between 1 and 16 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  for v_stage in select value from jsonb_array_elements(p_stages) loop
    if jsonb_typeof(v_stage) <> 'object' then
      return jsonb_build_object('error', 'invalid_request');
    end if;
    v_stage_name := v_stage->>'stageName';
    v_endpoint_id := v_stage->>'endpointId';
    v_capability := v_stage->>'capability';
    if v_stage_name is null or length(btrim(v_stage_name)) not between 1 and 64 or v_stage_name <> btrim(v_stage_name)
       or v_endpoint_id is null or length(btrim(v_endpoint_id)) not between 1 and 128 or v_endpoint_id <> btrim(v_endpoint_id)
       or v_capability is null or length(btrim(v_capability)) not between 1 and 64 or v_capability <> btrim(v_capability)
       or (v_stage->>'estInputTokens') is null or (v_stage->>'estInputTokens') !~ '^\d+$'
       or (v_stage->>'estOutputTokens') is null or (v_stage->>'estOutputTokens') !~ '^\d+$' then
      return jsonb_build_object('error', 'invalid_request');
    end if;
    begin
      v_est_in := (v_stage->>'estInputTokens')::integer;
      v_est_out := (v_stage->>'estOutputTokens')::integer;
    exception when numeric_value_out_of_range then
      return jsonb_build_object('error', 'invalid_request');
    end;
    if v_est_in < 0 or v_est_out < 0 then
      return jsonb_build_object('error', 'invalid_request');
    end if;
  end loop;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  for v_ep_id in
    select distinct (elem->>'endpointId') as ep_id
      from jsonb_array_elements(p_stages) as elem
     order by ep_id asc
  loop
    perform pg_advisory_xact_lock(2, hashtext(v_ep_id));
  end loop;
  perform pg_advisory_xact_lock(3, hashtext(p_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.workflow_envelopes
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.payload_sha256 = p_payload_sha256
       and existing.period_key = p_period_key
       and existing.quota_group = p_quota_group
       and existing.workflow_kind = p_workflow_kind
       and existing.run_id is not distinct from p_run_id then
      return jsonb_build_object(
        'envelopeId', existing.envelope_id,
        'state', existing.envelope_state,
        'initialReservedMicroUsd', existing.initial_reserved_micro_usd,
        'unclaimedMicroUsd', existing.unclaimed_micro_usd,
        'plannedStages', existing.planned_stages_json,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  if p_period_key <> to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') then
    return jsonb_build_object('error', 'invalid_period');
  end if;

  select * into pol from course_ai.budget_policies where period_key = p_period_key and active;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;

  if course_ai.is_environment_lean_profile(pol.runtime_environment) then
    return jsonb_build_object('error', 'lean_profile_local_only');
  end if;

  for v_ep_id in
    select distinct (elem->>'endpointId') as ep_id
      from jsonb_array_elements(p_stages) as elem
     order by ep_id asc
  loop
    select * into ep from course_ai.endpoint_approvals where endpoint_id = v_ep_id;
    if not found then
      return jsonb_build_object('error', 'endpoint_not_approved', 'endpointId', v_ep_id);
    end if;
    if ep.approval_status = 'quarantined' then
      return jsonb_build_object('error', 'endpoint_quarantined', 'endpointId', v_ep_id);
    end if;
    if ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection or not ep.private_data_approved then
      return jsonb_build_object('error', 'endpoint_not_approved', 'endpointId', v_ep_id);
    end if;
    if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
      return jsonb_build_object('error', 'zdr_retention_policy_invalid', 'endpointId', v_ep_id);
    end if;
    if ep.expires_at <= clock_timestamp() then
      return jsonb_build_object('error', 'endpoint_expired', 'endpointId', v_ep_id);
    end if;
    if not course_ai.is_endpoint_qualification_valid(ep.qualification_receipt_id) then
      return jsonb_build_object('error', 'endpoint_qualification_expired', 'endpointId', v_ep_id);
    end if;

    select count(*)::int,
           coalesce(sum((elem->>'estInputTokens')::bigint + (elem->>'estOutputTokens')::bigint), 0::bigint)
      into v_stage_count_for_ep, v_stage_tokens_for_ep
      from jsonb_array_elements(p_stages) as elem
     where elem->>'endpointId' = v_ep_id;

    select count(*)::int into v_active_slots
      from course_ai.ledger_attempts
     where endpoint_id = v_ep_id
       and dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');
    if v_active_slots >= ep.max_concurrency then
      return jsonb_build_object('error', 'concurrency_limit_reached', 'endpointId', v_ep_id);
    end if;

    select count(*)::int,
           coalesce(sum(est_input_tokens::bigint + est_output_tokens::bigint), 0::bigint)
      into v_recent_rpm, v_recent_tpm
      from course_ai.ledger_attempts
     where endpoint_id = v_ep_id
       and created_at > clock_timestamp() - interval '60 seconds'
       and dispatch_state <> 'released';
    if v_recent_rpm + v_stage_count_for_ep > ep.max_rpm then
      return jsonb_build_object('error', 'rpm_limit_reached', 'endpointId', v_ep_id);
    end if;
    if v_recent_tpm + v_stage_tokens_for_ep > ep.max_tpm::bigint then
      return jsonb_build_object('error', 'tpm_limit_reached', 'endpointId', v_ep_id);
    end if;
  end loop;

  v_idx := 0;
  for v_stage in select value from jsonb_array_elements(p_stages) loop
    v_stage_name := v_stage->>'stageName';
    v_endpoint_id := v_stage->>'endpointId';
    v_capability := v_stage->>'capability';
    v_est_in := (v_stage->>'estInputTokens')::integer;
    v_est_out := (v_stage->>'estOutputTokens')::integer;

    select * into ep from course_ai.endpoint_approvals where endpoint_id = v_endpoint_id;
    v_stage_reserve := course_ai.compute_reserve_micro_usd(
      v_est_in, v_est_out, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
    );
    if v_stage_reserve <= 0 then
      return jsonb_build_object('error', 'invalid_reserve', 'endpointId', v_endpoint_id);
    end if;
    v_total_reserve := v_total_reserve + v_stage_reserve;
    v_planned := v_planned || jsonb_build_array(jsonb_build_object(
      'stageIndex', v_idx,
      'stageName', v_stage_name,
      'endpointId', v_endpoint_id,
      'capability', v_capability,
      'estInputTokens', v_est_in,
      'estOutputTokens', v_est_out,
      'inputNanoUsdPerToken', ep.input_nano_usd_per_token,
      'outputNanoUsdPerToken', ep.output_nano_usd_per_token,
      'reservedMicroUsd', v_stage_reserve
    ));
    v_idx := v_idx + 1;
  end loop;

  v_pool_cap := case when p_quota_group = 'student_pool' then pol.student_pool_micro_usd else pol.shared_pool_micro_usd end;

  select * into aq
    from course_ai.account_quotas
   where period_key = p_period_key and user_id = p_user_id
     for share;
  v_has_aq := found;
  if v_has_aq and aq.ai_paused then
    return jsonb_build_object('error', 'account_ai_paused');
  end if;
  if v_has_aq and (aq.expires_at is null or aq.expires_at > clock_timestamp()) then
    v_account_cap := least(aq.cap_micro_usd, v_pool_cap, pol.global_cap_micro_usd);
  else
    v_account_cap := least(pol.default_account_cap_micro_usd, v_pool_cap, pol.global_cap_micro_usd);
  end if;

  v_account_exp := course_ai.current_exposure_micro_usd(p_period_key, p_user_id, null);
  if v_account_exp + v_total_reserve > v_account_cap then
    return jsonb_build_object('error', 'account_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  v_pool_exp := course_ai.current_exposure_micro_usd(p_period_key, null, p_quota_group);
  if v_pool_exp + v_total_reserve > v_pool_cap then
    return jsonb_build_object('error', 'pool_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  v_global_exp := course_ai.current_exposure_micro_usd(p_period_key, null, null);
  if v_global_exp + v_total_reserve > pol.global_cap_micro_usd then
    return jsonb_build_object('error', 'global_budget_exhausted', 'requiredMicroUsd', v_total_reserve);
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
  end if;

  begin
    insert into course_ai.workflow_envelopes (
      user_id, run_id, quota_group, period_key, workflow_kind,
      payload_sha256, idempotency_key,
      initial_reserved_micro_usd, unclaimed_micro_usd,
      planned_stages_json, envelope_state, over_reserve_halted
    ) values (
      p_user_id, p_run_id, p_quota_group, p_period_key, p_workflow_kind,
      p_payload_sha256, p_idempotency_key,
      v_total_reserve, v_total_reserve,
      v_planned, 'open', false
    ) returning envelope_id into v_envelope_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'idempotency_conflict');
  end;

  return jsonb_build_object(
    'envelopeId', v_envelope_id,
    'state', 'open',
    'initialReservedMicroUsd', v_total_reserve,
    'unclaimedMicroUsd', v_total_reserve,
    'plannedStages', v_planned,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function course_ai.reserve_workflow_envelope(uuid, uuid, text, text, text, text, text, jsonb) to service_role;

create or replace function course_ai.convert_envelope_to_leaf_attempt(
  p_envelope_id uuid,
  p_user_id uuid,
  p_stage_index integer,
  p_stage_name text,
  p_endpoint_id text,
  p_capability text,
  p_payload_sha256 text,
  p_idempotency_key text,
  p_est_input_tokens integer,
  p_est_output_tokens integer,
  p_job_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  env course_ai.workflow_envelopes;
  pol course_ai.budget_policies;
  ep course_ai.endpoint_approvals;
  existing_attempt course_ai.ledger_attempts;
  existing_leaf course_ai.workflow_envelope_leaves;
  v_posture text;
  v_canary_ok boolean := false;
  v_period text;
  v_owner uuid;
  v_leaf_reserve bigint;
  v_active_slots integer;
  v_recent_rpm integer;
  v_recent_tpm bigint;
  v_attempt_id uuid;
  v_leaf_id uuid;
  v_new_unclaimed bigint;
begin
  if p_envelope_id is null or p_user_id is null
     or p_stage_index is null or p_stage_index < 0
     or p_stage_name is null or length(btrim(p_stage_name)) not between 1 and 64 or p_stage_name <> btrim(p_stage_name)
     or p_endpoint_id is null or length(btrim(p_endpoint_id)) not between 1 and 128 or p_endpoint_id <> btrim(p_endpoint_id)
     or p_capability is null or length(btrim(p_capability)) not between 1 and 64 or p_capability <> btrim(p_capability)
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 1 and 128 or p_idempotency_key <> btrim(p_idempotency_key)
     or p_est_input_tokens is null or p_est_output_tokens is null
     or p_est_input_tokens < 0 or p_est_output_tokens < 0 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, user_id into v_period, v_owner
    from course_ai.workflow_envelopes
   where envelope_id = p_envelope_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into env from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  if not found or env.user_id <> p_user_id then
    return jsonb_build_object('error', 'envelope_not_found');
  end if;

  select * into existing_attempt
    from course_ai.ledger_attempts
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    select * into existing_leaf
      from course_ai.workflow_envelope_leaves
     where attempt_id = existing_attempt.attempt_id and envelope_id = p_envelope_id;
    if found
       and existing_leaf.stage_index = p_stage_index
       and existing_leaf.stage_name = p_stage_name
       and existing_attempt.payload_sha256 = p_payload_sha256
       and existing_attempt.endpoint_id = p_endpoint_id
       and existing_attempt.capability = p_capability
       and existing_attempt.est_input_tokens = p_est_input_tokens
       and existing_attempt.est_output_tokens = p_est_output_tokens then
      return jsonb_build_object(
        'leafId', existing_leaf.leaf_id,
        'attemptId', existing_attempt.attempt_id,
        'envelopeId', env.envelope_id,
        'state', existing_attempt.dispatch_state,
        'reservedMicroUsd', existing_attempt.reserved_micro_usd,
        'remainingUnclaimedMicroUsd', env.unclaimed_micro_usd,
        'idempotent', true
      );
    end if;
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  if env.over_reserve_halted or env.envelope_state = 'halted_over_reserve' then
    return jsonb_build_object('error', 'envelope_halted_over_reserve');
  end if;
  if env.envelope_state <> 'open' then
    return jsonb_build_object('error', 'envelope_closed');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  select * into pol from course_ai.budget_policies where period_key = env.period_key and active for share;
  if not found then
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;
  if course_ai.is_environment_lean_profile(pol.runtime_environment) then
    return jsonb_build_object('error', 'lean_profile_local_only');
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
  end if;

  if exists (
    select 1 from course_ai.account_quotas
     where period_key = env.period_key and user_id = p_user_id and ai_paused
  ) then
    return jsonb_build_object('error', 'account_ai_paused');
  end if;

  if exists (
    select 1 from course_ai.workflow_envelope_leaves
     where envelope_id = p_envelope_id and stage_index = p_stage_index
  ) then
    return jsonb_build_object('error', 'stage_already_converted');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = p_endpoint_id;
  if not found then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if ep.approval_status = 'quarantined' then
    return jsonb_build_object('error', 'endpoint_quarantined');
  end if;
  if ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection or not ep.private_data_approved then
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    return jsonb_build_object('error', 'zdr_retention_policy_invalid');
  end if;
  if ep.expires_at <= clock_timestamp() then
    return jsonb_build_object('error', 'endpoint_expired');
  end if;
  if not course_ai.is_endpoint_qualification_valid(ep.qualification_receipt_id) then
    return jsonb_build_object('error', 'endpoint_qualification_expired');
  end if;

  v_leaf_reserve := course_ai.compute_reserve_micro_usd(
    p_est_input_tokens, p_est_output_tokens, ep.input_nano_usd_per_token, ep.output_nano_usd_per_token
  );
  if v_leaf_reserve <= 0 then
    return jsonb_build_object('error', 'invalid_reserve');
  end if;
  if v_leaf_reserve > env.unclaimed_micro_usd then
    return jsonb_build_object(
      'error', 'envelope_insufficient_unclaimed',
      'requiredMicroUsd', v_leaf_reserve,
      'unclaimedMicroUsd', env.unclaimed_micro_usd
    );
  end if;

  select count(*)::int into v_active_slots
    from course_ai.ledger_attempts
   where endpoint_id = p_endpoint_id
     and dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');
  if v_active_slots >= ep.max_concurrency then
    return jsonb_build_object('error', 'concurrency_limit_reached');
  end if;

  select count(*)::int,
         coalesce(sum(est_input_tokens::bigint + est_output_tokens::bigint), 0::bigint)
    into v_recent_rpm, v_recent_tpm
    from course_ai.ledger_attempts
   where endpoint_id = p_endpoint_id
     and created_at > clock_timestamp() - interval '60 seconds'
     and dispatch_state <> 'released';
  if v_recent_rpm >= ep.max_rpm then
    return jsonb_build_object('error', 'rpm_limit_reached');
  end if;
  if v_recent_tpm + p_est_input_tokens::bigint + p_est_output_tokens::bigint > ep.max_tpm::bigint then
    return jsonb_build_object('error', 'tpm_limit_reached');
  end if;

  v_new_unclaimed := env.unclaimed_micro_usd - v_leaf_reserve;
  update course_ai.workflow_envelopes
     set unclaimed_micro_usd = v_new_unclaimed,
         updated_at = clock_timestamp()
   where envelope_id = p_envelope_id;

  insert into course_ai.ledger_attempts (
    user_id, run_id, job_id, endpoint_id, capability, quota_group, period_key,
    payload_sha256, idempotency_key,
    est_input_tokens, est_output_tokens,
    input_nano_usd_per_token, output_nano_usd_per_token,
    reserved_micro_usd, dispatch_state, remote_occupied, provider_at_reserve, accounting_scope
  ) values (
    p_user_id, env.run_id, p_job_id, p_endpoint_id, p_capability, env.quota_group, env.period_key,
    p_payload_sha256, p_idempotency_key,
    p_est_input_tokens, p_est_output_tokens,
    ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
    v_leaf_reserve, 'reserved', false, ep.provider, 'student'
  ) returning attempt_id into v_attempt_id;

  insert into course_ai.workflow_envelope_leaves (
    envelope_id, attempt_id, stage_name, stage_index, allocated_micro_usd
  ) values (
    p_envelope_id, v_attempt_id, p_stage_name, p_stage_index, v_leaf_reserve
  ) returning leaf_id into v_leaf_id;

  return jsonb_build_object(
    'leafId', v_leaf_id,
    'attemptId', v_attempt_id,
    'envelopeId', p_envelope_id,
    'state', 'reserved',
    'reservedMicroUsd', v_leaf_reserve,
    'remainingUnclaimedMicroUsd', v_new_unclaimed,
    'idempotent', false
  );
end $$;
revoke all on function course_ai.convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) from public, anon, authenticated;
grant execute on function course_ai.convert_envelope_to_leaf_attempt(uuid, uuid, integer, text, text, text, text, text, integer, integer, uuid) to service_role;

create or replace function course_ai.claim_envelope_leaf_dispatch(
  p_envelope_id uuid,
  p_attempt_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  env course_ai.workflow_envelopes;
  pol course_ai.budget_policies;
  att course_ai.ledger_attempts;
  ep course_ai.endpoint_approvals;
  v_posture text;
  v_canary_ok boolean := false;
begin
  if p_envelope_id is null or p_attempt_id is null or p_user_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select a.period_key, a.endpoint_id, a.user_id into v_period, v_endpoint, v_owner
    from course_ai.workflow_envelope_leaves l
    join course_ai.ledger_attempts a on a.attempt_id = l.attempt_id
   where l.envelope_id = p_envelope_id and l.attempt_id = p_attempt_id;
  if not found or v_owner <> p_user_id then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;

  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into env from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found or att.user_id <> p_user_id then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;
  if att.dispatch_state <> 'reserved' then
    return jsonb_build_object('error', 'already_dispatched', 'state', att.dispatch_state);
  end if;

  if env.over_reserve_halted or env.envelope_state = 'halted_over_reserve' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'envelope_halted_over_reserve');
  end if;

  if env.envelope_state <> 'open' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'envelope_closed');
  end if;

  if (select count(*) from course_ai.emergency_controls where not disabled
       and control_key in ('global_ai_disabled', 'external_inference_disabled')) <> 2 then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'inference_disabled');
  end if;

  select * into pol from course_ai.budget_policies where period_key = env.period_key and active for share;
  if not found then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'budget_policy_missing');
  end if;
  if course_ai.is_environment_lean_profile(pol.runtime_environment) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'lean_profile_local_only');
  end if;

  select rp.posture into v_posture
    from course_ai.release_posture rp
   where rp.environment = pol.runtime_environment
   for share;
  if not found or v_posture is null or v_posture = 'NO_GO' then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'release_posture_no_go');
  end if;
  if v_posture = 'CANARY' then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = pol.runtime_environment
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
    if not v_canary_ok then
      update course_ai.ledger_attempts
         set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
       where attempt_id = att.attempt_id;
      return jsonb_build_object('error', 'canary_account_not_eligible');
    end if;
  end if;

  if exists (
    select 1 from course_ai.account_quotas
     where period_key = env.period_key and user_id = p_user_id and ai_paused
  ) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'account_ai_paused');
  end if;

  select * into ep from course_ai.endpoint_approvals where endpoint_id = att.endpoint_id;
  if not found or ep.approval_status <> 'approved' or not ep.zdr_enforced or ep.allow_data_collection
     or not ep.private_data_approved or ep.expires_at <= clock_timestamp() then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'endpoint_not_approved');
  end if;
  if not course_ai.is_strict_zdr_retention_policy(ep.retention_policy) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'zdr_retention_policy_invalid');
  end if;
  if not course_ai.is_endpoint_qualification_valid(ep.qualification_receipt_id) then
    update course_ai.ledger_attempts
       set dispatch_state = 'released', remote_occupied = false, updated_at = clock_timestamp(), settled_at = clock_timestamp()
     where attempt_id = att.attempt_id;
    return jsonb_build_object('error', 'endpoint_qualification_expired');
  end if;

  update course_ai.ledger_attempts
     set dispatch_state = 'sending',
         remote_occupied = true,
         dispatched_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where attempt_id = att.attempt_id;

  return jsonb_build_object(
    'envelopeId', p_envelope_id,
    'attemptId', att.attempt_id,
    'state', 'sending',
    'remoteOccupied', true
  );
end $$;
revoke all on function course_ai.claim_envelope_leaf_dispatch(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function course_ai.claim_envelope_leaf_dispatch(uuid, uuid, uuid) to service_role;

-- ============================================================================
-- 7. GET_ACTIVE_ROUTING_STATE & ADMIN_OVERVIEW PROJECTIONS (A07 / A08 / F11)
-- ============================================================================

create or replace function course_ai.endpoint_runtime_projection(p_endpoint_id text)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'endpointId', e.endpoint_id,
    'provider', e.provider,
    'exactEndpointSlug', e.exact_endpoint_slug,
    'safetyRetention', e.safety_retention,
    'modelRevision', e.model_revision,
    'modality', e.modality,
    'capabilityClass', e.capability_class,
    'region', e.region,
    'retentionPolicy', e.retention_policy,
    'zdrEnforced', e.zdr_enforced,
    'allowDataCollection', e.allow_data_collection,
    'privateDataApproved', e.private_data_approved,
    'inputNanoUsdPerToken', e.input_nano_usd_per_token,
    'outputNanoUsdPerToken', e.output_nano_usd_per_token,
    'maxRpm', e.max_rpm,
    'maxTpm', e.max_tpm,
    'maxConcurrency', e.max_concurrency,
    'capabilityProfile', e.capability_profile,
    'qualificationReceiptId', e.qualification_receipt_id,
    'qualificationExpiresAt', case
      when qr.expires_at is not null then to_char(qr.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      else null
    end,
    'approvalStatus', e.approval_status,
    'expiresAt', to_char(e.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  )
  from course_ai.endpoint_approvals e
  left join course_ai.endpoint_qualification_receipts qr on qr.receipt_id = e.qualification_receipt_id
  where e.endpoint_id = p_endpoint_id
$$;

revoke all on function course_ai.endpoint_runtime_projection(text)
  from public, anon, authenticated, service_role;

create or replace function course_ai.get_active_routing_state(
  p_environment text default 'local',
  p_user_id uuid default null,
  p_period_key text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '1500ms'
as $$
declare
  v_env text := coalesce(nullif(btrim(p_environment), ''), 'local');
  v_period text := coalesce(nullif(btrim(p_period_key), ''), to_char(clock_timestamp(), 'YYYY-MM'));
  v_cfg course_ai.active_configs;
  v_rev course_ai.config_revisions;
  v_has_rev boolean := false;
  v_posture text := 'NO_GO';
  v_canary_ok boolean := false;
  v_primary_id text;
  v_backup_id text;
  v_esc_primary_id text;
  v_esc_backup_id text;
  v_primary_json jsonb := null;
  v_backup_json jsonb := null;
  v_esc_primary_json jsonb := null;
  v_esc_backup_json jsonb := null;
  v_global_disabled boolean := true;
  v_ext_disabled boolean := true;
  v_ingest_disabled boolean := true;
  v_pol course_ai.budget_policies;
  v_has_pol boolean := false;
  v_aq course_ai.account_quotas;
  v_has_aq boolean := false;
  v_account_paused boolean := false;
  v_cap bigint := 0;
  v_remaining bigint := 0;
  v_pool_rem bigint := 0;
  v_global_rem bigint := 0;
  v_acct_rem bigint := 0;
  v_review_current boolean := false;
  v_config_valid boolean := false;
begin
  if v_env not in ('local', 'staging', 'production')
     or v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select coalesce(rp.posture, 'NO_GO') into v_posture
    from course_ai.release_posture rp
   where rp.environment = v_env;
  if not found or v_posture is null then
    v_posture := 'NO_GO';
  end if;

  if v_posture = 'GO' then
    v_canary_ok := true;
  elsif v_posture = 'CANARY' and p_user_id is not null then
    select exists (
      select 1
        from course_ai.canary_allowlist ca
       where ca.environment = v_env
         and ca.user_id = p_user_id
         and (ca.expires_at is null or ca.expires_at > clock_timestamp())
    ) into v_canary_ok;
  else
    v_canary_ok := false;
  end if;

  select coalesce(bool_or(disabled) filter (where control_key = 'global_ai_disabled'), true),
         coalesce(bool_or(disabled) filter (where control_key = 'external_inference_disabled'), true),
         coalesce(bool_or(disabled) filter (where control_key = 'ingestion_disabled'), true)
    into v_global_disabled, v_ext_disabled, v_ingest_disabled
    from course_ai.emergency_controls;

  select * into v_cfg from course_ai.active_configs where environment = v_env;
  if found and v_cfg.active_revision_id is not null then
    select * into v_rev
      from course_ai.config_revisions
     where revision_id = v_cfg.active_revision_id
       and environment = v_cfg.environment;
    v_has_rev := found;
  end if;

  if v_has_rev then
    v_review_current := coalesce(course_ai.review_current(v_rev), false);
    v_config_valid := v_rev.status = 'published'
      and v_rev.validation_passed
      and coalesce((course_ai.validate_studio_config_json(v_rev.config_json, true)->>'valid')::boolean, false);
    v_primary_id := v_rev.config_json #>> '{routing,routineTutorEndpointId}';
    v_backup_id := v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}';
    v_esc_primary_id := v_rev.config_json #>> '{routing,escalationTutorEndpointId}';
    v_esc_backup_id := v_rev.config_json #>> '{routing,escalationTutorBackupEndpointId}';

    if v_primary_id is not null then
      v_primary_json := course_ai.endpoint_runtime_projection(v_primary_id);
    end if;
    if v_backup_id is not null then
      v_backup_json := course_ai.endpoint_runtime_projection(v_backup_id);
    end if;
    if v_esc_primary_id is not null then
      v_esc_primary_json := course_ai.endpoint_runtime_projection(v_esc_primary_id);
    end if;
    if v_esc_backup_id is not null then
      v_esc_backup_json := course_ai.endpoint_runtime_projection(v_esc_backup_id);
    end if;
  end if;

  select * into v_pol
    from course_ai.budget_policies
   where active and period_key = v_period and runtime_environment = v_env;
  v_has_pol := found;

  if v_has_pol then
    v_pool_rem := greatest(0::bigint, v_pol.student_pool_micro_usd - course_ai.current_exposure_micro_usd(v_period, null, 'student_pool'));
    v_global_rem := greatest(0::bigint, v_pol.global_cap_micro_usd - course_ai.current_exposure_micro_usd(v_period));
    if p_user_id is not null then
      select * into v_aq
        from course_ai.account_quotas
       where user_id = p_user_id and period_key = v_period;
      v_has_aq := found;
      v_account_paused := v_has_aq and v_aq.ai_paused;
      if v_has_aq and (v_aq.expires_at is null or v_aq.expires_at > clock_timestamp()) then
        v_cap := least(v_aq.cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
      else
        v_cap := least(v_pol.default_account_cap_micro_usd, v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd);
      end if;
      v_acct_rem := greatest(0::bigint, v_cap - course_ai.current_exposure_micro_usd(v_period, p_user_id));
      v_remaining := case when v_account_paused then 0::bigint else least(v_acct_rem, v_pool_rem, v_global_rem) end;
    else
      v_remaining := least(v_pool_rem, v_global_rem);
    end if;
  end if;

  return jsonb_build_object(
    'environment', v_env,
    'generation', coalesce(v_cfg.generation, 0),
    'activeRevisionId', case when v_has_rev then v_rev.revision_id else null end,
    'configSha256', case when v_has_rev then v_rev.config_sha256 else null end,
    'configJson', case when v_has_rev then v_rev.config_json else null end,
    'activeProfile', case when v_has_rev then coalesce(v_rev.config_json #>> '{v83Policy,activeProfile}', 'affordable') else null end,
    'reviewCurrent', v_review_current,
    'configValid', v_config_valid,
    'releasePosture', v_posture,
    'canaryEligible', v_canary_ok,
    'emergencyControls', jsonb_build_object(
      'globalAiDisabled', v_global_disabled,
      'externalInferenceDisabled', v_ext_disabled,
      'ingestionDisabled', v_ingest_disabled
    ),
    'primaryEndpoint', v_primary_json,
    'backupEndpoint', v_backup_json,
    'escalationEndpoint', v_esc_primary_json,
    'escalationBackupEndpoint', v_esc_backup_json,
    'budget', jsonb_build_object(
      'periodKey', v_period,
      'policyConfigured', v_has_pol,
      'accountPaused', v_account_paused,
      'remainingBudgetMicroUsd', v_remaining,
      'dailyProbeCapMicroUsd', case when v_has_pol then v_pol.daily_probe_cap_micro_usd else 0 end
    )
  );
end $$;

revoke all on function course_ai.get_active_routing_state(text, uuid, text) from public, anon, authenticated;
grant execute on function course_ai.get_active_routing_state(text, uuid, text) to service_role;

-- Upgrade admin_overview with full endpoint capability/limit hydration, releasePosture,
-- owner-gated canaryAllowlist, and daily probe spend visibility.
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
    'updatedAt', rp.updated_at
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

-- ============================================================================
-- 8. A11: RUN_STAGE_METRICS V2 (ZERO-PII ATTRIBUTION) & EXECUTIVE SUMMARY RPC
-- ============================================================================

alter table course_ai.run_stage_metrics
  add column if not exists intent_kind text
    check (intent_kind is null or intent_kind in ('explain', 'solve', 'correct', 'summarize', 'revise', 'discuss', 'greeting', 'workspace', 'profile', 'other')),
  add column if not exists route_tier text
    check (route_tier is null or route_tier in ('local', 'affordable', 'premium')),
  add column if not exists endpoint_id text
    check (endpoint_id is null or char_length(endpoint_id) <= 128),
  add column if not exists is_retry boolean not null default false,
  add column if not exists escalated boolean not null default false,
  add column if not exists escalation_reason text
    check (escalation_reason is null or char_length(escalation_reason) <= 64),
  add column if not exists validated_answer boolean not null default false,
  add column if not exists billed_micro_usd bigint not null default 0 check (billed_micro_usd >= 0);

alter table course_ai.run_stage_metrics
  drop constraint if exists run_stage_metrics_outcome_check;
alter table course_ai.run_stage_metrics
  add constraint run_stage_metrics_outcome_check
  check (outcome in ('verified', 'repaired', 'failed', 'validated', 'fallback_excerpts', 'provider_error', 'budget_blocked'));

create index if not exists run_stage_metrics_created_profile_idx
  on course_ai.run_stage_metrics (created_at desc, profile_id, outcome);

-- Additive service_role-only v2 telemetry writer (preserves 9-arg v1 untouched — A11).
create or replace function security_internal.record_ai_run_stage_metric_v2(
  p_owner_id uuid,
  p_profile_id text,
  p_ttft_ms integer,
  p_total_ms integer,
  p_tokens_per_sec integer,
  p_outcome text,
  p_failure_code text default null,
  p_total_micro_usd bigint default 0,
  p_stages jsonb default '[]'::jsonb,
  p_intent_kind text default null,
  p_route_tier text default null,
  p_endpoint_id text default null,
  p_is_retry boolean default false,
  p_escalated boolean default false,
  p_escalation_reason text default null,
  p_validated_answer boolean default false,
  p_billed_micro_usd bigint default 0
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_owner_id is null
     or p_profile_id is null
     or p_profile_id not in ('lean', 'affordable', 'premium', 'adaptive', 'custom')
     or p_outcome is null
     or p_outcome not in ('verified', 'repaired', 'failed', 'validated', 'fallback_excerpts', 'provider_error', 'budget_blocked')
     or (p_intent_kind is not null and p_intent_kind not in ('explain', 'solve', 'correct', 'summarize', 'revise', 'discuss', 'greeting', 'workspace', 'profile', 'other'))
     or (p_route_tier is not null and p_route_tier not in ('local', 'affordable', 'premium'))
     or jsonb_typeof(coalesce(p_stages, '[]'::jsonb)) <> 'array'
     or octet_length(coalesce(p_stages, '[]'::jsonb)::text) > 4096 then
    return;
  end if;

  insert into course_ai.run_stage_metrics (
    owner_id, profile_id, ttft_ms, total_ms, tokens_per_sec,
    outcome, failure_code, total_micro_usd, stages,
    intent_kind, route_tier, endpoint_id, is_retry, escalated,
    escalation_reason, validated_answer, billed_micro_usd
  ) values (
    p_owner_id,
    p_profile_id,
    greatest(0, coalesce(p_ttft_ms, 0)),
    greatest(0, coalesce(p_total_ms, 0)),
    greatest(0, coalesce(p_tokens_per_sec, 0)),
    p_outcome,
    left(nullif(btrim(coalesce(p_failure_code, '')), ''), 64),
    greatest(0, coalesce(p_total_micro_usd, 0)),
    coalesce(p_stages, '[]'::jsonb),
    p_intent_kind,
    p_route_tier,
    left(nullif(btrim(coalesce(p_endpoint_id, '')), ''), 128),
    coalesce(p_is_retry, false),
    coalesce(p_escalated, false),
    left(nullif(btrim(coalesce(p_escalation_reason, '')), ''), 64),
    coalesce(p_validated_answer, p_outcome in ('verified', 'validated')),
    greatest(0, coalesce(p_billed_micro_usd, p_total_micro_usd, 0))
  );
end $$;

revoke all on function security_internal.record_ai_run_stage_metric_v2(
  uuid, text, integer, integer, integer, text, text, bigint, jsonb, text, text, text, boolean, boolean, text, boolean, bigint
) from public, anon, authenticated, service_role;
grant execute on function security_internal.record_ai_run_stage_metric_v2(
  uuid, text, integer, integer, integer, text, text, bigint, jsonb, text, text, text, boolean, boolean, text, boolean, bigint
) to service_role;

create or replace function public.record_ai_run_stage_metric_v2(
  p_owner_id uuid,
  p_profile_id text,
  p_ttft_ms integer,
  p_total_ms integer,
  p_tokens_per_sec integer,
  p_outcome text,
  p_failure_code text default null,
  p_total_micro_usd bigint default 0,
  p_stages jsonb default '[]'::jsonb,
  p_intent_kind text default null,
  p_route_tier text default null,
  p_endpoint_id text default null,
  p_is_retry boolean default false,
  p_escalated boolean default false,
  p_escalation_reason text default null,
  p_validated_answer boolean default false,
  p_billed_micro_usd bigint default 0
) returns void
language sql
volatile
security invoker
set search_path = ''
as $$
  select security_internal.record_ai_run_stage_metric_v2(
    p_owner_id, p_profile_id, p_ttft_ms, p_total_ms, p_tokens_per_sec,
    p_outcome, p_failure_code, p_total_micro_usd, p_stages,
    p_intent_kind, p_route_tier, p_endpoint_id, p_is_retry, p_escalated,
    p_escalation_reason, p_validated_answer, p_billed_micro_usd
  );
$$;

revoke all on function public.record_ai_run_stage_metric_v2(
  uuid, text, integer, integer, integer, text, text, bigint, jsonb, text, text, text, boolean, boolean, text, boolean, bigint
) from public, anon, authenticated, service_role;
grant execute on function public.record_ai_run_stage_metric_v2(
  uuid, text, integer, integer, integer, text, text, bigint, jsonb, text, text, text, boolean, boolean, text, boolean, bigint
) to service_role;

-- Content-free executive telemetry summary (ai.usage.aggregate.read; zero PII,
-- explicitly separates Technical Success from optional explicit student feedback).
create or replace function course_ai.admin_stage_metrics_summary(
  p_window_days integer default 30
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_read_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_days integer := coalesce(p_window_days, 30);
  v_since timestamptz;
  v_total bigint := 0;
  v_validated bigint := 0;
  v_failed_or_fallback bigint := 0;
  v_retried bigint := 0;
  v_escalated bigint := 0;
  v_total_billed bigint := 0;
  v_p50_ms integer := 0;
  v_p95_ms integer := 0;
  v_avg_ttft_ms integer := 0;
  v_by_tier jsonb := '[]'::jsonb;
  v_by_profile jsonb := '[]'::jsonb;
  v_by_intent jsonb := '[]'::jsonb;
  v_feedback jsonb := '{}'::jsonb;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.aggregate.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if v_days not between 1 and 90 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_since := clock_timestamp() - make_interval(days => v_days);

  select
    count(*)::bigint,
    count(*) filter (where validated_answer or outcome in ('verified', 'validated'))::bigint,
    count(*) filter (where outcome in ('failed', 'fallback_excerpts', 'provider_error', 'budget_blocked'))::bigint,
    count(*) filter (where is_retry)::bigint,
    count(*) filter (where escalated)::bigint,
    coalesce(sum(greatest(billed_micro_usd, total_micro_usd)), 0)::bigint,
    coalesce(round(percentile_cont(0.50) within group (order by total_ms))::integer, 0),
    coalesce(round(percentile_cont(0.95) within group (order by total_ms))::integer, 0),
    coalesce(round(avg(ttft_ms))::integer, 0)
  into
    v_total, v_validated, v_failed_or_fallback, v_retried, v_escalated,
    v_total_billed, v_p50_ms, v_p95_ms, v_avg_ttft_ms
  from course_ai.run_stage_metrics
  where created_at >= v_since;

  select coalesce(jsonb_agg(jsonb_build_object(
    'routeTier', coalesce(route_tier, 'unknown'),
    'turns', cnt,
    'validatedAnswers', val_cnt,
    'billedMicroUsd', billed_m
  ) order by billed_m desc, cnt desc), '[]'::jsonb)
  into v_by_tier
  from (
    select
      route_tier,
      count(*)::bigint as cnt,
      count(*) filter (where validated_answer or outcome in ('verified', 'validated'))::bigint as val_cnt,
      coalesce(sum(greatest(billed_micro_usd, total_micro_usd)), 0)::bigint as billed_m
    from course_ai.run_stage_metrics
    where created_at >= v_since
    group by route_tier
  ) t;

  select coalesce(jsonb_agg(jsonb_build_object(
    'profileId', profile_id,
    'turns', cnt,
    'validatedAnswers', val_cnt,
    'billedMicroUsd', billed_m
  ) order by cnt desc, profile_id asc), '[]'::jsonb)
  into v_by_profile
  from (
    select
      profile_id,
      count(*)::bigint as cnt,
      count(*) filter (where validated_answer or outcome in ('verified', 'validated'))::bigint as val_cnt,
      coalesce(sum(greatest(billed_micro_usd, total_micro_usd)), 0)::bigint as billed_m
    from course_ai.run_stage_metrics
    where created_at >= v_since
    group by profile_id
  ) p;

  select coalesce(jsonb_agg(jsonb_build_object(
    'intentKind', coalesce(intent_kind, 'other'),
    'turns', cnt,
    'validatedAnswers', val_cnt,
    'billedMicroUsd', billed_m
  ) order by billed_m desc, cnt desc), '[]'::jsonb)
  into v_by_intent
  from (
    select
      intent_kind,
      count(*)::bigint as cnt,
      count(*) filter (where validated_answer or outcome in ('verified', 'validated'))::bigint as val_cnt,
      coalesce(sum(greatest(billed_micro_usd, total_micro_usd)), 0)::bigint as billed_m
    from course_ai.run_stage_metrics
    where created_at >= v_since
    group by intent_kind
  ) i;

  select jsonb_build_object(
    'totalReports', count(*)::bigint,
    'thumbsDown', count(*) filter (where kind = 'thumbs_down')::bigint,
    'corrections', count(*) filter (where kind = 'correction')::bigint
  ) into v_feedback
  from public.student_feedback
  where created_at >= v_since;

  return jsonb_build_object(
    'windowDays', v_days,
    'asOfUtc', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'technicalMetrics', jsonb_build_object(
      'totalTurns', v_total,
      'validatedAnswers', v_validated,
      'failedOrFallbackTurns', v_failed_or_fallback,
      'retriedTurns', v_retried,
      'escalatedTurns', v_escalated,
      'technicalSuccessRate', case when v_total > 0 then round(v_validated::numeric / v_total::numeric, 4) else null end,
      'p50LatencyMs', v_p50_ms,
      'p95LatencyMs', v_p95_ms,
      'avgTtftMs', v_avg_ttft_ms
    ),
    'unitEconomics', jsonb_build_object(
      'totalBilledMicroUsd', v_total_billed,
      'costPerTurnMicroUsd', case when v_total > 0 then round(v_total_billed::numeric / v_total::numeric, 2) else null end,
      'costPerValidatedAnswerMicroUsd', case when v_validated > 0 then round(v_total_billed::numeric / v_validated::numeric, 2) else null end
    ),
    'explicitFeedback', v_feedback,
    'byTier', v_by_tier,
    'byProfile', v_by_profile,
    'byIntent', v_by_intent
  );
end $$;

revoke all on function course_ai.admin_stage_metrics_summary(integer) from public, anon, service_role;
grant execute on function course_ai.admin_stage_metrics_summary(integer) to authenticated;

create or replace function public.course_ai_admin_stage_metrics_summary(
  p_window_days integer default 30
) returns jsonb
language sql
stable
security invoker
set search_path = ''
set statement_timeout = '4000ms'
as $$
  select course_ai.admin_stage_metrics_summary(p_window_days);
$$;

revoke all on function public.course_ai_admin_stage_metrics_summary(integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_stage_metrics_summary(integer) to authenticated;
