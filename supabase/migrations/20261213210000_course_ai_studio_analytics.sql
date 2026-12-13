-- Phase L3 Slice 9 (AI Studio Contract Section 9.1 / 9.4 — Operations Analytics & Per-Account Cost Control)
-- + E8 polish on course_ai.sheet_identifier(text).
-- Reuses authoritative course_ai.ledger_attempts, course_ai.budget_policies, course_ai.account_quotas,
-- course_ai.runs, course_ai.endpoint_approvals, and course_ai.admin_audit_events (zero duplicate financial truth).
-- Zero live spend, zero external egress, zero raw prompts/PDF titles/emails in analytics payloads.

-- 1. E8 polish: reject combined-number or malformed sheet headers (e.g. 'TD 1 et 2', 'TD 1, TD 2-3').
create or replace function course_ai.sheet_identifier(body text) returns text
language sql stable strict set search_path = '' as $$
  with hdr as (
    select left(lower(extensions.unaccent(body)), 260) as txt
  ),
  raw_matches as (
    select m[1] as kind, m[2] as plural, rtrim(m[3], '.,:;!?') as token
    from hdr,
      regexp_matches(
        hdr.txt,
        '\m(td|tp)(s?)(?:(?:\s+n[°o]|\s*n°)\s*|\s*)([0-9][^[:space:])\]]*)',
        'g'
      ) m
  ),
  agg as (
    select
      count(distinct kind || ' ' || token) filter (where plural = '' and token ~ '^[0-9]+(\.[0-9]+)*[a-z]?$') as valid_distinct,
      min(kind || ' ' || token) filter (where plural = '' and token ~ '^[0-9]+(\.[0-9]+)*[a-z]?$') as sheet_val,
      coalesce(bool_or(plural <> '' or token !~ '^[0-9]+(\.[0-9]+)*[a-z]?$'), false) as any_bad,
      (select txt ~ '\m(td|tp)s?(?:(?:\s+n[°o]|\s*n°)\s*|\s*)[0-9]+(\.[0-9]+)*[a-z]?([,;]?\s+(et\s+|ou\s+)?[0-9]|\s+[a-z]\M)' from hdr) as multi_sheet
    from raw_matches
  )
  select case
    when valid_distinct = 1 and not any_bad and not multi_sheet then sheet_val
    else null
  end
  from agg
$$;

revoke all on function course_ai.sheet_identifier(text) from public, anon, authenticated;
grant execute on function course_ai.sheet_identifier(text) to service_role;

-- 2. Extend authoritative course_ai.account_quotas with scoped AI-only pause and override expiry/audit metadata.
alter table course_ai.account_quotas
  add column if not exists ai_paused boolean not null default false,
  add column if not exists expires_at timestamptz,
  add column if not exists reason text,
  add column if not exists updated_by uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'course_ai.account_quotas'::regclass
      and conname = 'account_quotas_reason_check'
  ) then
    alter table course_ai.account_quotas
      add constraint account_quotas_reason_check
      check (reason is null or (length(btrim(reason)) between 1 and 500));
  end if;
end $$;

-- 3. Enforce per-account ai_paused, override expiry, and global/pool ceiling inside course_ai.admit.
create or replace function course_ai.admit(
  who uuid,
  endpoint text,
  period text,
  pool text,
  capability_name text,
  n_in integer,
  n_out integer,
  claiming uuid default null::uuid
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
    cfg.generation,rev.evaluated_binding,rev.passing_report_sha256,to_jsonb(pol),cap,
    (has_aq and aq.ai_paused)
  )::text,'UTF8')),'hex');
  return jsonb_build_object('binding',binding,'reservedMicroUsd',amount);
end $$;

revoke all on function course_ai.admit(uuid, text, text, text, text, integer, integer, uuid) from public, anon, authenticated, service_role;

-- 4. Aggregate operations analytics summary (ai.usage.aggregate.read — zero per-account IDs, zero raw content).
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
     where period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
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

-- 5. Per-account usage & quota list (owner-only ai.usage.account.read, audited, bounded pagination, zero PII/content).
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
       where period_key = v_period or dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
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
    where user_id in (select uid from limited)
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

-- 6. Single-account usage & cost ledger detail (owner-only ai.usage.account.read, audited, zero raw content).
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
  where user_id = p_account_id;

  -- Derived from the exact same MVCC snapshot as v_spent/v_reserved/v_uncertain.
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

-- 7. Scoped per-account quota override and AI-only pause (owner-only ai.budget.manage + MFA aal2, audited).
create or replace function course_ai.admin_set_account_quota(
  p_account_id uuid,
  p_period_key text,
  p_cap_micro_usd bigint,
  p_ai_paused boolean,
  p_expires_at timestamptz,
  p_step_up_confirmed boolean,
  p_reason text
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
  v_period text := btrim(coalesce(p_period_key, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_pol course_ai.budget_policies;
  v_has_policy boolean := false;
begin
  if v_read_actor is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.budget.manage');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_account_id is null
     or v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' or v_period <> p_period_key
     or p_cap_micro_usd is null or p_cap_micro_usd < 0
     or p_ai_paused is null
     or length(v_reason) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  if p_expires_at is not null and p_expires_at <= statement_timestamp() then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('override_expiry_must_be_future'));
  end if;

  -- Canonical lock order: (1, period) -> (3, user:period).
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(3, hashtext(p_account_id::text || ':' || v_period));

  select * into v_pol from course_ai.budget_policies where active and period_key = v_period for share;
  v_has_policy := found;
  if v_has_policy and p_cap_micro_usd > least(v_pol.student_pool_micro_usd, v_pol.global_cap_micro_usd) then
    return jsonb_build_object('error', 'validation_failed', 'errors', jsonb_build_array('account_cap_exceeds_pool_or_global_cap'));
  end if;

  v_uid := (v_actor->>'userId')::uuid;
  v_role := v_actor->>'role';

  insert into course_ai.account_quotas (
    period_key, user_id, cap_micro_usd, ai_paused, expires_at, reason, updated_by, updated_at
  ) values (
    v_period, p_account_id, p_cap_micro_usd, p_ai_paused, p_expires_at, v_reason, v_uid, statement_timestamp()
  )
  on conflict (period_key, user_id) do update
    set cap_micro_usd = excluded.cap_micro_usd,
        ai_paused = excluded.ai_paused,
        expires_at = excluded.expires_at,
        reason = excluded.reason,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at;

  perform course_ai.append_admin_audit(
    v_uid, v_role, 'account.quota.updated', 'account_quota', p_account_id::text || ':' || v_period,
    case when v_has_policy then v_pol.runtime_environment else null end,
    v_reason,
    jsonb_build_object(
      'accountId', p_account_id,
      'periodKey', v_period,
      'capMicroUsd', p_cap_micro_usd,
      'aiPaused', p_ai_paused,
      'expiresAt', p_expires_at
    )
  );

  return jsonb_build_object(
    'accountId', p_account_id,
    'periodKey', v_period,
    'capMicroUsd', p_cap_micro_usd,
    'aiPaused', p_ai_paused,
    'expiresAt', p_expires_at,
    'reason', v_reason
  );
end $$;

revoke all on function course_ai.admin_set_account_quota(uuid, text, bigint, boolean, timestamptz, boolean, text) from public, anon, service_role;
grant execute on function course_ai.admin_set_account_quota(uuid, text, bigint, boolean, timestamptz, boolean, text) to authenticated;

-- 8. Public PostgREST RPC wrappers (security invoker, authenticated-only, mirroring Slice 6/7 wrappers).
create or replace function public.course_ai_admin_get_analytics_summary(
  p_period_key text default null
) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_get_analytics_summary(p_period_key)
$$;
revoke all on function public.course_ai_admin_get_analytics_summary(text) from public, anon, service_role;
grant execute on function public.course_ai_admin_get_analytics_summary(text) to authenticated;

create or replace function public.course_ai_admin_list_account_usage(
  p_period_key text default null,
  p_limit integer default 25,
  p_after uuid default null
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_list_account_usage(p_period_key, p_limit, p_after)
$$;
revoke all on function public.course_ai_admin_list_account_usage(text, integer, uuid) from public, anon, service_role;
grant execute on function public.course_ai_admin_list_account_usage(text, integer, uuid) to authenticated;

create or replace function public.course_ai_admin_get_account_usage_detail(
  p_account_id uuid,
  p_period_key text default null,
  p_attempt_limit integer default 50
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_get_account_usage_detail(p_account_id, p_period_key, p_attempt_limit)
$$;
revoke all on function public.course_ai_admin_get_account_usage_detail(uuid, text, integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_get_account_usage_detail(uuid, text, integer) to authenticated;

create or replace function public.course_ai_admin_set_account_quota(
  p_account_id uuid,
  p_period_key text,
  p_cap_micro_usd bigint,
  p_ai_paused boolean,
  p_expires_at timestamptz,
  p_step_up_confirmed boolean,
  p_reason text
) returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select course_ai.admin_set_account_quota(
    p_account_id, p_period_key, p_cap_micro_usd, p_ai_paused, p_expires_at, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_set_account_quota(uuid, text, bigint, boolean, timestamptz, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_set_account_quota(uuid, text, bigint, boolean, timestamptz, boolean, text) to authenticated;
