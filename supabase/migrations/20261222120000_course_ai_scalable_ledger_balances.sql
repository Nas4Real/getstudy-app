-- Stage 2.1: O(1) Trigger-Maintained Ledger Balances, Disjoint Indexed rate_denial,
-- and Canonical Lock Ordering in settle_envelope_leaf.
-- Invariants preserved 100%:
--   1. Cross-month rollover exposure: active holds ('reserved','sending','uncertain_quarantined' attempts
--      and 'open' workflow_envelopes) ALWAYS count regardless of p_period_key (e.g., '2099-01').
--   2. Zero drift across all RPCs, over-reserve halts, reconciliations, and direct test DELETEs via AFTER triggers.
--   3. All FOR SHARE DB reads remain strictly inside pg_advisory_xact_lock(7151221, 1) (zero TOCTOU / deadlock).
--   4. Canonical trigger lock order: account_period_settled -> account_active_holds -> pool_period_settled -> pool_active_holds.

create table if not exists course_ai.account_period_settled (
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  user_id uuid not null,
  quota_group text not null check (quota_group in ('student_pool', 'shared_pool')),
  settled_micro_usd bigint not null default 0 check (settled_micro_usd >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (period_key, user_id, quota_group)
);
alter table course_ai.account_period_settled enable row level security;
alter table course_ai.account_period_settled force row level security;
revoke all on course_ai.account_period_settled from public, anon, authenticated, service_role;

create table if not exists course_ai.account_active_holds (
  user_id uuid not null,
  quota_group text not null check (quota_group in ('student_pool', 'shared_pool')),
  reserved_attempts_micro_usd bigint not null default 0 check (reserved_attempts_micro_usd >= 0),
  unclaimed_envelopes_micro_usd bigint not null default 0 check (unclaimed_envelopes_micro_usd >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (user_id, quota_group)
);
alter table course_ai.account_active_holds enable row level security;
alter table course_ai.account_active_holds force row level security;
revoke all on course_ai.account_active_holds from public, anon, authenticated, service_role;

create table if not exists course_ai.pool_period_settled (
  period_key text not null check (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  quota_group text not null check (quota_group in ('student_pool', 'shared_pool')),
  settled_micro_usd bigint not null default 0 check (settled_micro_usd >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (period_key, quota_group)
);
alter table course_ai.pool_period_settled enable row level security;
alter table course_ai.pool_period_settled force row level security;
revoke all on course_ai.pool_period_settled from public, anon, authenticated, service_role;

create table if not exists course_ai.pool_active_holds (
  quota_group text primary key check (quota_group in ('student_pool', 'shared_pool')),
  reserved_attempts_micro_usd bigint not null default 0 check (reserved_attempts_micro_usd >= 0),
  unclaimed_envelopes_micro_usd bigint not null default 0 check (unclaimed_envelopes_micro_usd >= 0),
  updated_at timestamptz not null default clock_timestamp()
);
alter table course_ai.pool_active_holds enable row level security;
alter table course_ai.pool_active_holds force row level security;
revoke all on course_ai.pool_active_holds from public, anon, authenticated, service_role;

insert into course_ai.pool_active_holds (quota_group)
values ('student_pool'), ('shared_pool')
on conflict (quota_group) do nothing;

-- Atomic backfill from existing ledger_attempts and workflow_envelopes
insert into course_ai.account_period_settled (period_key, user_id, quota_group, settled_micro_usd)
select period_key, user_id, quota_group, coalesce(sum(settled_micro_usd), 0)::bigint
  from course_ai.ledger_attempts
 where dispatch_state = 'settled'
 group by period_key, user_id, quota_group
on conflict (period_key, user_id, quota_group) do update
  set settled_micro_usd = excluded.settled_micro_usd,
      updated_at = clock_timestamp();

insert into course_ai.pool_period_settled (period_key, quota_group, settled_micro_usd)
select period_key, quota_group, coalesce(sum(settled_micro_usd), 0)::bigint
  from course_ai.ledger_attempts
 where dispatch_state = 'settled'
 group by period_key, quota_group
on conflict (period_key, quota_group) do update
  set settled_micro_usd = excluded.settled_micro_usd,
      updated_at = clock_timestamp();

with att_holds as (
  select user_id, quota_group, coalesce(sum(reserved_micro_usd), 0)::bigint as amt
    from course_ai.ledger_attempts
   where dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
   group by user_id, quota_group
),
env_holds as (
  select user_id, quota_group, coalesce(sum(unclaimed_micro_usd), 0)::bigint as amt
    from course_ai.workflow_envelopes
   where envelope_state = 'open'
   group by user_id, quota_group
)
insert into course_ai.account_active_holds (user_id, quota_group, reserved_attempts_micro_usd, unclaimed_envelopes_micro_usd)
select
  coalesce(a.user_id, e.user_id),
  coalesce(a.quota_group, e.quota_group),
  coalesce(a.amt, 0),
  coalesce(e.amt, 0)
  from att_holds a
  full outer join env_holds e on e.user_id = a.user_id and e.quota_group = a.quota_group
on conflict (user_id, quota_group) do update
  set reserved_attempts_micro_usd = excluded.reserved_attempts_micro_usd,
      unclaimed_envelopes_micro_usd = excluded.unclaimed_envelopes_micro_usd,
      updated_at = clock_timestamp();

update course_ai.pool_active_holds p
   set reserved_attempts_micro_usd = coalesce((
         select sum(reserved_micro_usd)::bigint
           from course_ai.ledger_attempts a
          where a.quota_group = p.quota_group
            and a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined')
       ), 0),
       unclaimed_envelopes_micro_usd = coalesce((
         select sum(unclaimed_micro_usd)::bigint
           from course_ai.workflow_envelopes w
          where w.quota_group = p.quota_group
            and w.envelope_state = 'open'
       ), 0),
       updated_at = clock_timestamp();

-- Canonical balance delta helper (strict table order: account_period_settled -> account_active_holds -> pool_period_settled -> pool_active_holds)
create or replace function course_ai.apply_balance_delta(
  p_period_key text,
  p_user_id uuid,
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
    insert into course_ai.account_period_settled (period_key, user_id, quota_group, settled_micro_usd)
    values (p_period_key, p_user_id, p_quota_group, 0)
    on conflict (period_key, user_id, quota_group) do nothing;

    update course_ai.account_period_settled
       set settled_micro_usd = settled_micro_usd + p_settled_delta,
           updated_at = clock_timestamp()
     where period_key = p_period_key
       and user_id = p_user_id
       and quota_group = p_quota_group;
  end if;

  if p_attempt_hold_delta <> 0 or p_envelope_hold_delta <> 0 then
    insert into course_ai.account_active_holds (
      user_id, quota_group, reserved_attempts_micro_usd, unclaimed_envelopes_micro_usd
    ) values (
      p_user_id, p_quota_group, 0, 0
    )
    on conflict (user_id, quota_group) do nothing;

    update course_ai.account_active_holds
       set reserved_attempts_micro_usd = reserved_attempts_micro_usd + p_attempt_hold_delta,
           unclaimed_envelopes_micro_usd = unclaimed_envelopes_micro_usd + p_envelope_hold_delta,
           updated_at = clock_timestamp()
     where user_id = p_user_id
       and quota_group = p_quota_group;
  end if;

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
revoke all on function course_ai.apply_balance_delta(text, uuid, text, bigint, bigint, bigint)
  from public, anon, authenticated, service_role;

-- Row trigger on course_ai.ledger_attempts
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
      perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, v_new_settled, v_new_hold, 0);
    end if;
    return null;
  end if;

  if tg_op = 'DELETE' then
    if v_old_settled <> 0 or v_old_hold <> 0 then
      perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, -v_old_settled, -v_old_hold, 0);
    end if;
    return null;
  end if;

  -- UPDATE: fast-path no-op (e.g., telemetry-only second UPDATE in 11-arg settle_attempt)
  if old.period_key = new.period_key
     and old.user_id = new.user_id
     and old.quota_group = new.quota_group then
    if v_new_settled = v_old_settled and v_new_hold = v_old_hold then
      return null;
    end if;
    perform course_ai.apply_balance_delta(
      new.period_key, new.user_id, new.quota_group,
      v_new_settled - v_old_settled,
      v_new_hold - v_old_hold,
      0
    );
    return null;
  end if;

  -- Key columns changed: subtract OLD from old key, add NEW to new key
  if v_old_settled <> 0 or v_old_hold <> 0 then
    perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, -v_old_settled, -v_old_hold, 0);
  end if;
  if v_new_settled <> 0 or v_new_hold <> 0 then
    perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, v_new_settled, v_new_hold, 0);
  end if;
  return null;
end $$;
revoke all on function course_ai.sync_ledger_attempt_balances() from public, anon, authenticated, service_role;

drop trigger if exists course_ai_sync_ledger_attempt_balances on course_ai.ledger_attempts;
create trigger course_ai_sync_ledger_attempt_balances
  after insert or update or delete on course_ai.ledger_attempts
  for each row execute function course_ai.sync_ledger_attempt_balances();

-- Row trigger on course_ai.workflow_envelopes
create or replace function course_ai.sync_workflow_envelope_balances()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old_hold bigint := 0;
  v_new_hold bigint := 0;
begin
  if tg_op in ('UPDATE', 'DELETE') and old.envelope_state = 'open' then
    v_old_hold := old.unclaimed_micro_usd;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.envelope_state = 'open' then
    v_new_hold := new.unclaimed_micro_usd;
  end if;

  if tg_op = 'INSERT' then
    if v_new_hold <> 0 then
      perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, 0, 0, v_new_hold);
    end if;
    return null;
  end if;

  if tg_op = 'DELETE' then
    if v_old_hold <> 0 then
      perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, 0, 0, -v_old_hold);
    end if;
    return null;
  end if;

  if old.user_id = new.user_id and old.quota_group = new.quota_group then
    if v_new_hold = v_old_hold then
      return null;
    end if;
    perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, 0, 0, v_new_hold - v_old_hold);
    return null;
  end if;

  if v_old_hold <> 0 then
    perform course_ai.apply_balance_delta(old.period_key, old.user_id, old.quota_group, 0, 0, -v_old_hold);
  end if;
  if v_new_hold <> 0 then
    perform course_ai.apply_balance_delta(new.period_key, new.user_id, new.quota_group, 0, 0, v_new_hold);
  end if;
  return null;
end $$;
revoke all on function course_ai.sync_workflow_envelope_balances() from public, anon, authenticated, service_role;

drop trigger if exists course_ai_sync_workflow_envelope_balances on course_ai.workflow_envelopes;
create trigger course_ai_sync_workflow_envelope_balances
  after insert or update or delete on course_ai.workflow_envelopes
  for each row execute function course_ai.sync_workflow_envelope_balances();

-- O(1) current_exposure_micro_usd preserving 100% cross-month rollover parity across all 4 filter combinations
create or replace function course_ai.current_exposure_micro_usd(
  p_period_key text,
  p_user_id uuid default null,
  p_quota_group text default null
) returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_user_id is not null then (
      coalesce((
        select sum(settled_micro_usd)::bigint
          from course_ai.account_period_settled
         where period_key = p_period_key
           and user_id = p_user_id
           and (p_quota_group is null or quota_group = p_quota_group)
      ), 0::bigint)
      +
      coalesce((
        select sum(reserved_attempts_micro_usd + unclaimed_envelopes_micro_usd)::bigint
          from course_ai.account_active_holds
         where user_id = p_user_id
           and (p_quota_group is null or quota_group = p_quota_group)
      ), 0::bigint)
    )::bigint
    else (
      coalesce((
        select sum(settled_micro_usd)::bigint
          from course_ai.pool_period_settled
         where period_key = p_period_key
           and (p_quota_group is null or quota_group = p_quota_group)
      ), 0::bigint)
      +
      coalesce((
        select sum(reserved_attempts_micro_usd + unclaimed_envelopes_micro_usd)::bigint
          from course_ai.pool_active_holds
         where (p_quota_group is null or quota_group = p_quota_group)
      ), 0::bigint)
    )::bigint
  end
$$;
revoke all on function course_ai.current_exposure_micro_usd(text, uuid, text) from public, anon, authenticated;
grant execute on function course_ai.current_exposure_micro_usd(text, uuid, text) to service_role;

-- Disjoint UNION ALL indexed rate_denial (uses course_ai_recent_sends + course_ai_ledger_endpoint_active_idx cleanly)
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
    -- Branch 1: recent 60s window (uses course_ai_recent_sends)
    select
      a.endpoint_id,
      a.user_id,
      a.provider_at_reserve,
      a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined') as occupied,
      true as recent,
      greatest(a.est_input_tokens::bigint + a.est_output_tokens, a.input_tokens::bigint + a.output_tokens) as cost
    from course_ai.ledger_attempts a
    where greatest(a.created_at, a.dispatched_at) > statement_timestamp() - interval '60 seconds'
      and a.dispatch_state <> 'released'
      and a.attempt_id is distinct from claiming
    union all
    -- Branch 2: older active/uncertain holds (disjoint <= 60s; uses course_ai_ledger_endpoint_active_idx)
    select
      a.endpoint_id,
      a.user_id,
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
      (2, user_id = who),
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

-- Canonical lock order in settle_envelope_leaf:
-- unlocked metadata lookup -> advisory locks (7151221,1) -> (1,period) -> (2,endpoint) -> (3,user:period)
-- -> workflow_envelopes FOR UPDATE -> settle_attempt (re-entrant advisory locks -> ledger_attempts FOR UPDATE).
create or replace function course_ai.settle_envelope_leaf(
  p_envelope_id uuid,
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
  p_reasoning_output_tokens integer default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_leaf course_ai.workflow_envelope_leaves;
  v_period text;
  v_endpoint text;
  v_user uuid;
  v_res jsonb;
  v_over bigint := 0;
  v_halted boolean := false;
begin
  if p_envelope_id is null or p_attempt_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_leaf
    from course_ai.workflow_envelope_leaves
   where envelope_id = p_envelope_id and attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'envelope_leaf_not_found');
  end if;

  select period_key, endpoint_id, user_id
    into v_period, v_endpoint, v_user
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;

  if found then
    perform pg_advisory_xact_lock(7151221, 1);
    perform pg_advisory_xact_lock(1, hashtext(v_period));
    perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
    perform pg_advisory_xact_lock(3, hashtext(v_user::text || ':' || v_period));
    perform 1 from course_ai.workflow_envelopes where envelope_id = p_envelope_id for update;
  end if;

  v_res := course_ai.settle_attempt(
    p_attempt_id, p_receipt_id, p_input_tokens, p_output_tokens,
    p_outcome, p_http_status, p_retry_after_sec,
    p_reported_micro_usd, p_served_model_revision,
    p_cached_input_tokens, p_reasoning_output_tokens
  );
  if v_res ? 'error' then
    return v_res;
  end if;

  v_over := coalesce((v_res->>'overReserveMicroUsd')::bigint, 0::bigint);
  if v_over > 0 then
    update course_ai.workflow_envelopes
       set over_reserve_halted = true,
           envelope_state = 'halted_over_reserve',
           unclaimed_micro_usd = 0,
           closed_at = coalesce(closed_at, clock_timestamp()),
           updated_at = clock_timestamp()
     where envelope_id = p_envelope_id;
    v_halted := true;
  end if;

  return v_res || jsonb_build_object(
    'envelopeId', p_envelope_id,
    'stageName', v_leaf.stage_name,
    'stageIndex', v_leaf.stage_index,
    'envelopeHaltedOverReserve', v_halted
  );
end $$;
revoke all on function course_ai.settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.settle_envelope_leaf(uuid, uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer)
  to service_role;
