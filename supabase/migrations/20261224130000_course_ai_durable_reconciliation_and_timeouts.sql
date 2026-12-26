-- Stage 2 (Slice 2.1a + 2.1b):
-- 1. Complete 6-state ledger reconciliation contract (C01, C41, C42, H22):
--    - Adds quarantine_reason, reconciliation_attempts, reconciliation_deadline_at, released_at.
--    - Keeps 'released', 'settled', 'failed_unbilled' strictly terminal.
--    - Adds bounded course_ai.sweep_stale_ledger_attempts (reserved -> released; sending -> uncertain_quarantined
--      WITHOUT quarantining the shared endpoint_approvals row!).
--    - Permits authoritative late settlement (uncertain_quarantined [stale_sweep] -> settled) under canonical lock order
--      while preserving 'requires_reconciliation' for explicit provider_uncertain corrupt/ambiguous receipts.
-- 2. Real PostgREST-hoisted function-level statement_timeout / lock_timeout on hot runtime RPCs (C43).
-- 3. Complete immutable input-manifest authorization fence RPC public.verify_assistant_input_manifest (C07, C44).

alter table course_ai.ledger_attempts
  add column if not exists quarantine_reason text
    check (quarantine_reason is null or quarantine_reason in ('provider_uncertain', 'stale_sweep', 'reconcile_escalated')),
  add column if not exists reconciliation_attempts integer not null default 0
    check (reconciliation_attempts >= 0),
  add column if not exists reconciliation_deadline_at timestamptz,
  add column if not exists released_at timestamptz;

update course_ai.ledger_attempts
   set quarantine_reason = 'provider_uncertain'
 where dispatch_state = 'uncertain_quarantined'
   and quarantine_reason is null;

create index if not exists course_ai_ledger_stale_sweep_idx
  on course_ai.ledger_attempts (dispatch_state, updated_at)
  where dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');

-- Update settle_attempt (7-arg core) to enforce terminal 'released' and support
-- race-safe late settlement of 'stale_sweep' uncertain_quarantined attempts (H22 / Fault #6).
create or replace function course_ai.settle_attempt(
  p_attempt_id uuid,
  p_receipt_id text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_outcome text,
  p_http_status integer,
  p_retry_after_sec integer
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period text;
  v_endpoint text;
  v_owner uuid;
  att course_ai.ledger_attempts;
  v_clean_receipt text;
  v_actual bigint;
  v_over bigint;
  v_backup boolean;
  v_late_settlement boolean := false;
begin
  if p_attempt_id is null
     or p_outcome is null or p_outcome not in ('settled', 'failed_unbilled', 'uncertain')
     or p_input_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_output_tokens < 0
     or (p_retry_after_sec is not null and p_retry_after_sec < 0)
     or (p_http_status is not null and (p_http_status < 100 or p_http_status > 599)) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  v_clean_receipt := nullif(btrim(coalesce(p_receipt_id, '')), '');
  if v_clean_receipt is not null and length(v_clean_receipt) > 160 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select period_key, endpoint_id, user_id into v_period, v_endpoint, v_owner
    from course_ai.ledger_attempts
   where attempt_id = p_attempt_id;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  -- Canonical lock order before FOR UPDATE to serialize exposure, late settlement, and sweep.
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(v_period));
  perform pg_advisory_xact_lock(2, hashtext(v_endpoint));
  perform pg_advisory_xact_lock(3, hashtext(v_owner::text || ':' || v_period));

  select * into att from course_ai.ledger_attempts where attempt_id = p_attempt_id for update;
  if not found then
    return jsonb_build_object('error', 'attempt_not_found');
  end if;

  if att.dispatch_state = 'released' then
    return jsonb_build_object('error', 'already_released', 'state', 'released');
  end if;

  if att.dispatch_state in ('settled', 'failed_unbilled') then
    if v_clean_receipt is not null and att.receipt_id = v_clean_receipt then
      if att.dispatch_state = p_outcome
         and att.http_status is not distinct from p_http_status
         and att.retry_after_sec is not distinct from p_retry_after_sec
         and (p_outcome <> 'settled' or (att.input_tokens = p_input_tokens and att.output_tokens = p_output_tokens)) then
        return jsonb_build_object(
          'attemptId', att.attempt_id,
          'state', att.dispatch_state,
          'settledMicroUsd', att.settled_micro_usd,
          'overReserveMicroUsd', att.actual_over_reserve_micro_usd,
          'idempotent', true
        );
      end if;
      return jsonb_build_object('error', 'settlement_conflict', 'state', att.dispatch_state);
    end if;
    return jsonb_build_object('error', 'already_settled', 'state', att.dispatch_state);
  end if;

  if att.dispatch_state = 'uncertain_quarantined' then
    -- Permit authoritative late provider receipt settlement ONLY when quarantined by stale_sweep (H22).
    -- Explicit provider_uncertain (corrupt/ambiguous receipt) continues to require explicit reconciliation.
    if att.quarantine_reason = 'stale_sweep' and p_outcome = 'settled' and v_clean_receipt is not null then
      v_late_settlement := true;
    else
      return jsonb_build_object('error', 'requires_reconciliation');
    end if;
  end if;

  if v_clean_receipt is not null and exists (
    select 1 from course_ai.ledger_attempts where receipt_id = v_clean_receipt and attempt_id <> att.attempt_id
  ) then
    return jsonb_build_object('error', 'receipt_conflict');
  end if;

  if p_outcome = 'settled' then
    if (not v_late_settlement and att.dispatch_state <> 'sending') or v_clean_receipt is null then
      return jsonb_build_object('error', 'invalid_settlement_state');
    end if;
    -- Use pricing snapshotted at reservation time so in-place rate edits never reprice in-flight attempts.
    v_actual := course_ai.compute_reserve_micro_usd(
      p_input_tokens, p_output_tokens, att.input_nano_usd_per_token, att.output_nano_usd_per_token
    );
    v_over := greatest(0::bigint, v_actual - att.reserved_micro_usd);
    begin
      update course_ai.ledger_attempts
         set dispatch_state = 'settled',
             remote_occupied = false,
             receipt_id = v_clean_receipt,
             input_tokens = p_input_tokens,
             output_tokens = p_output_tokens,
             settled_micro_usd = v_actual,
             actual_over_reserve_micro_usd = v_over,
             http_status = p_http_status,
             retry_after_sec = p_retry_after_sec,
             reconciled_by = case when v_late_settlement then 'late_provider_receipt' else reconciled_by end,
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = att.attempt_id;
    exception when unique_violation then
      return jsonb_build_object('error', 'receipt_conflict');
    end;
    return jsonb_build_object(
      'attemptId', att.attempt_id,
      'state', 'settled',
      'settledMicroUsd', v_actual,
      'overReserveMicroUsd', v_over,
      'lateSettlement', v_late_settlement,
      'idempotent', false
    );
  end if;

  if p_outcome = 'failed_unbilled' then
    if att.dispatch_state not in ('reserved', 'sending') then
      return jsonb_build_object('error', 'invalid_settlement_state');
    end if;
    -- Only a dispatched ('sending') attempt with a designated 404/502/503 and no Retry-After can qualify for backup.
    v_backup := (att.dispatch_state = 'sending')
      and coalesce(p_http_status in (404, 502, 503), false)
      and p_retry_after_sec is null;
    begin
      update course_ai.ledger_attempts
         set dispatch_state = 'failed_unbilled',
             remote_occupied = false,
             receipt_id = v_clean_receipt,
             settled_micro_usd = 0,
             actual_over_reserve_micro_usd = 0,
             http_status = p_http_status,
             retry_after_sec = p_retry_after_sec,
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
       where attempt_id = att.attempt_id;
    exception when unique_violation then
      return jsonb_build_object('error', 'receipt_conflict');
    end;
    return jsonb_build_object(
      'attemptId', att.attempt_id,
      'state', 'failed_unbilled',
      'settledMicroUsd', 0,
      'backupAuthorized', v_backup,
      'idempotent', false
    );
  end if;

  -- p_outcome = 'uncertain': keep reservation in exposure, keep slot occupied, quarantine endpoint.
  if p_outcome <> 'uncertain' then
    return jsonb_build_object('error', 'invalid_request');
  end if;
  if att.dispatch_state <> 'sending' then
    return jsonb_build_object('error', 'invalid_settlement_state');
  end if;
  update course_ai.ledger_attempts
     set dispatch_state = 'uncertain_quarantined',
         remote_occupied = true,
         quarantine_reason = 'provider_uncertain',
         reconciliation_deadline_at = coalesce(reconciliation_deadline_at, clock_timestamp() + interval '15 minutes'),
         http_status = p_http_status,
         retry_after_sec = p_retry_after_sec,
         updated_at = clock_timestamp()
   where attempt_id = att.attempt_id;
  update course_ai.endpoint_approvals
     set approval_status = 'quarantined',
         updated_at = clock_timestamp()
   where endpoint_id = att.endpoint_id;
  return jsonb_build_object(
    'attemptId', att.attempt_id,
    'state', 'uncertain_quarantined',
    'reservedMicroUsd', att.reserved_micro_usd,
    'remoteOccupied', true,
    'backupAuthorized', false
  );
end $$;

revoke all on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  to service_role;

-- Durable stale-attempt sweeper (C41, C42, H22 / Faults #5, #6, #7):
-- - Releases abandoned 'reserved' attempts (never dispatched -> safe release of budget hold).
-- - Quarantines stale 'sending' attempts as 'uncertain_quarantined' (quarantine_reason = 'stale_sweep'),
--   preserving budget holds WITHOUT disabling shared endpoint_approvals.
create or replace function course_ai.sweep_stale_ledger_attempts(
  p_stale_sending_seconds integer default 45,
  p_stale_reserved_seconds integer default 90,
  p_batch_limit integer default 50
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sending_sec integer := least(greatest(coalesce(p_stale_sending_seconds, 45), 30), 3600);
  v_reserved_sec integer := least(greatest(coalesce(p_stale_reserved_seconds, 90), 30), 3600);
  v_limit integer := least(greatest(coalesce(p_batch_limit, 50), 1), 200);
  v_now timestamptz := clock_timestamp();
  v_released_count integer := 0;
  v_quarantined_count integer := 0;
  v_has_more boolean := false;
  v_uncertain_count bigint := 0;
  v_overdue_uncertain_count bigint := 0;
  v_oldest_uncertain_age_sec numeric := 0;
  v_oldest_sending_age_sec numeric := 0;
  v_oldest_reserved_age_sec numeric := 0;
begin
  -- Non-blocking overlap guard strictly before canonical ledger lock (zero AB-BA deadlock).
  if not pg_try_advisory_xact_lock(7151221, 2) then
    return jsonb_build_object(
      'skipped', 'busy',
      'releasedReservedCount', 0,
      'quarantinedSendingCount', 0,
      'hasMore', false
    );
  end if;

  -- Canonical ledger lock serializes state transitions with reserve/claim/settle/reconcile.
  perform pg_advisory_xact_lock(7151221, 1);

  -- Phase A: Release abandoned 'reserved' attempts (proves dispatch never occurred).
  with eligible_reserved as (
    select a.attempt_id
      from course_ai.ledger_attempts a
     where a.dispatch_state = 'reserved'
       and a.remote_occupied = false
       and a.updated_at <= v_now - make_interval(secs => v_reserved_sec)
     order by a.updated_at asc
     limit v_limit
     for update
  ),
  released as (
    update course_ai.ledger_attempts a
       set dispatch_state = 'released',
           remote_occupied = false,
           released_at = v_now,
           settled_at = v_now,
           updated_at = v_now
      from eligible_reserved e
     where a.attempt_id = e.attempt_id
    returning a.attempt_id
  )
  select count(*)::integer into v_released_count from released;

  -- Phase B: Quarantine stale 'sending' attempts while preserving holds and keeping shared endpoints healthy.
  with eligible_sending as (
    select a.attempt_id
      from course_ai.ledger_attempts a
     where a.dispatch_state = 'sending'
       and a.updated_at <= v_now - make_interval(secs => v_sending_sec)
     order by a.updated_at asc
     limit v_limit
     for update
  ),
  quarantined as (
    update course_ai.ledger_attempts a
       set dispatch_state = 'uncertain_quarantined',
           remote_occupied = true,
           quarantine_reason = 'stale_sweep',
           reconciliation_attempts = a.reconciliation_attempts + 1,
           reconciliation_deadline_at = coalesce(a.reconciliation_deadline_at, v_now + interval '15 minutes'),
           updated_at = v_now
      from eligible_sending e
     where a.attempt_id = e.attempt_id
    returning a.attempt_id
  )
  select count(*)::integer into v_quarantined_count from quarantined;

  -- Check if additional stale rows remain for bounded batch continuation.
  v_has_more := exists (
    select 1
      from course_ai.ledger_attempts a
     where (
       a.dispatch_state = 'reserved'
       and a.remote_occupied = false
       and a.updated_at <= v_now - make_interval(secs => v_reserved_sec)
     ) or (
       a.dispatch_state = 'sending'
       and a.updated_at <= v_now - make_interval(secs => v_sending_sec)
     )
  );

  select
    count(*) filter (where dispatch_state = 'uncertain_quarantined'),
    count(*) filter (
      where dispatch_state = 'uncertain_quarantined'
        and reconciliation_deadline_at is not null
        and reconciliation_deadline_at <= v_now
    ),
    coalesce(round(extract(epoch from (v_now - min(updated_at) filter (where dispatch_state = 'uncertain_quarantined')))::numeric, 1), 0),
    coalesce(round(extract(epoch from (v_now - min(updated_at) filter (where dispatch_state = 'sending')))::numeric, 1), 0),
    coalesce(round(extract(epoch from (v_now - min(updated_at) filter (where dispatch_state = 'reserved')))::numeric, 1), 0)
  into
    v_uncertain_count,
    v_overdue_uncertain_count,
    v_oldest_uncertain_age_sec,
    v_oldest_sending_age_sec,
    v_oldest_reserved_age_sec
  from course_ai.ledger_attempts
  where dispatch_state in ('reserved', 'sending', 'uncertain_quarantined');

  return jsonb_build_object(
    'releasedReservedCount', v_released_count,
    'quarantinedSendingCount', v_quarantined_count,
    'hasMore', v_has_more,
    'staleSendingSeconds', v_sending_sec,
    'staleReservedSeconds', v_reserved_sec,
    'uncertainCount', v_uncertain_count,
    'overdueUncertainCount', v_overdue_uncertain_count,
    'oldestUncertainAgeSeconds', v_oldest_uncertain_age_sec,
    'oldestSendingAgeSeconds', v_oldest_sending_age_sec,
    'oldestReservedAgeSeconds', v_oldest_reserved_age_sec
  );
end $$;

revoke all on function course_ai.sweep_stale_ledger_attempts(integer, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.sweep_stale_ledger_attempts(integer, integer, integer)
  to service_role;

create or replace function public.course_ai_sweep_stale_ledger_attempts(
  p_stale_sending_seconds integer default 45,
  p_stale_reserved_seconds integer default 90,
  p_batch_limit integer default 50
) returns jsonb
language sql volatile security invoker
set search_path = ''
set statement_timeout = '5000ms'
set lock_timeout = '2000ms'
as $$
  select course_ai.sweep_stale_ledger_attempts(
    p_stale_sending_seconds,
    p_stale_reserved_seconds,
    p_batch_limit
  );
$$;

revoke all on function public.course_ai_sweep_stale_ledger_attempts(integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.course_ai_sweep_stale_ledger_attempts(integer, integer, integer)
  to service_role;

-- PostgREST-hoisted function-level statement & lock timeouts on hot runtime RPCs (C43 / Fault #8).
-- PostgREST hoists function proconfig settings before query execution, and Postgres enforces them natively.
alter function public.course_ai_get_active_routing_state(text, uuid, text)
  set statement_timeout = '2500ms'
  set lock_timeout = '1500ms';

alter function course_ai.get_active_routing_state(text, uuid, text)
  set lock_timeout = '1500ms';

alter function public.course_ai_reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  set statement_timeout = '3500ms'
  set lock_timeout = '2000ms';

alter function course_ai.reserve_attempt(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer)
  set lock_timeout = '2000ms';

alter function public.course_ai_claim_dispatch(uuid, uuid)
  set statement_timeout = '3000ms'
  set lock_timeout = '2000ms';

alter function course_ai.claim_dispatch(uuid, uuid)
  set lock_timeout = '2000ms';

alter function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer)
  set statement_timeout = '4000ms'
  set lock_timeout = '2500ms';

alter function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  set lock_timeout = '2500ms';

alter function public.course_ai_settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer)
  set statement_timeout = '4000ms'
  set lock_timeout = '2500ms';

alter function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer, bigint, text, integer, integer)
  set lock_timeout = '2500ms';

alter function course_ai.sweep_stale_ledger_attempts(integer, integer, integer)
  set lock_timeout = '2000ms';

alter function public.consume_assistant_query()
  set statement_timeout = '2000ms'
  set lock_timeout = '1500ms';

alter function public.search_assistant_passages_scored(text, uuid, uuid, uuid[], text, integer)
  set statement_timeout = '3500ms'
  set lock_timeout = '1500ms';

alter function public.get_assistant_document_provenance(uuid[])
  set statement_timeout = '2500ms'
  set lock_timeout = '1500ms';

-- Complete immutable input-manifest authorization fence (C07, C44 / Fault #14).
-- Verifies live session + non-anonymous user + privacy epoch + memory state + logical document visibility
-- + storage object version + page_evidence sha256 for EVERY evidence document supplied to the model
-- (not only documents eventually cited by the model).
create or replace function public.verify_assistant_input_manifest(
  p_document_ids uuid[],
  p_expected_versions text[],
  p_expected_sha256s text[],
  p_expected_privacy_epoch bigint default null,
  p_require_memory_enabled boolean default false
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2500ms'
set lock_timeout = '1500ms'
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_live_epoch bigint;
  v_doc_count integer := coalesce(cardinality(p_document_ids), 0);
  v_idx integer;
  v_doc_id uuid;
  v_expected_ver text;
  v_expected_sha text;
  v_ok boolean;
begin
  if v_uid is null then
    return jsonb_build_object('authorized', false, 'reason', 'session_revoked');
  end if;

  if v_doc_count > 20
     or coalesce(cardinality(p_expected_versions), 0) <> v_doc_count
     or coalesce(cardinality(p_expected_sha256s), 0) <> v_doc_count then
    return jsonb_build_object('authorized', false, 'reason', 'invalid_manifest');
  end if;

  v_live_epoch := course_ai.get_live_owner_privacy_epoch();
  if p_expected_privacy_epoch is not null and v_live_epoch is distinct from p_expected_privacy_epoch then
    return jsonb_build_object(
      'authorized', false,
      'reason', 'privacy_epoch_changed',
      'livePrivacyEpoch', v_live_epoch
    );
  end if;

  if coalesce(p_require_memory_enabled, false) and not course_ai.get_owner_memory_enabled() then
    return jsonb_build_object(
      'authorized', false,
      'reason', 'memory_disabled',
      'livePrivacyEpoch', v_live_epoch
    );
  end if;

  for v_idx in 1..v_doc_count loop
    v_doc_id := p_document_ids[v_idx];
    v_expected_ver := nullif(btrim(coalesce(p_expected_versions[v_idx], '')), '');
    v_expected_sha := nullif(btrim(coalesce(p_expected_sha256s[v_idx], '')), '');

    if v_doc_id is null then
      return jsonb_build_object('authorized', false, 'reason', 'invalid_manifest');
    end if;

    if v_expected_sha is not null then
      select exists (
        select 1
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
          join document_internal.page_evidence e
            on e.document_id = d.id
           and e.owner_id = v_uid
           and e.storage_object_id = o.id
           and e.storage_version is not distinct from o.version
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
           and e.source_sha256 = v_expected_sha
      ) into v_ok;
    else
      select exists (
        select 1
          from public.documents d
          join storage.objects o
            on o.bucket_id = 'study-documents'
           and o.name = d.storage_path
         where d.id = v_doc_id
           and d.owner_id = v_uid
           and course_ai.workspace_visible(d.storage_path)
           and (v_expected_ver is null or o.version is not distinct from v_expected_ver)
      ) into v_ok;
    end if;

    if not coalesce(v_ok, false) then
      return jsonb_build_object(
        'authorized', false,
        'reason', 'evidence_revoked',
        'livePrivacyEpoch', v_live_epoch
      );
    end if;
  end loop;

  return jsonb_build_object(
    'authorized', true,
    'livePrivacyEpoch', v_live_epoch,
    'checkedDocuments', v_doc_count
  );
end $$;

revoke all on function public.verify_assistant_input_manifest(uuid[], text[], text[], bigint, boolean)
  from public, anon, service_role;
grant execute on function public.verify_assistant_input_manifest(uuid[], text[], text[], bigint, boolean)
  to authenticated;
