-- Security Remediation v2.0 — Stage 1:
-- 1. Overload-safe multi-tenant AI billing isolation (#1, #2, X-efb7c63f06):
--    - Replaces 7-arg course_ai.settle_attempt IN PLACE (ZERO new overloads; verified by pg_proc count).
--    - Removes global endpoint_approvals quarantine on single-request 'uncertain' outcomes so one student
--      can never DoS shared AI endpoints for all tenants; preserves attempt-level 'uncertain_quarantined'
--      and reserved budget holds for durable reconciliation.
--    - Replaces 11-arg course_ai.reserve_attempt IN PLACE adding per-account concurrent uncertain-attempt
--      cap (<= 2) and bounded global uncertain-exposure ceiling.
-- 2. Universal database-layer MFA (aal2) & non-anonymous enforcement (#3, #21, #36, Q06):
--    - Creates public.session_assurance_valid() and attaches AS RESTRICTIVE RLS policies across all
--      sensitive public.* workspace tables and storage.objects (study-documents).
--    - Hardens course_ai.live_account_actor() to deny aal1 sessions when a verified MFA factor exists.
--    - Hardens course_ai.step_up_verified(boolean) to require BOTH aal2 JWT AND a live verified
--      auth.mfa_factors row (blocking stale pre-unenrollment aal2 JWTs).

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

  -- p_outcome = 'uncertain':
  -- Multi-tenant isolation (#1, #2): preserve attempt-level 'uncertain_quarantined' state,
  -- budget hold, and remote_occupied=true for durable reconciliation WITHOUT poisoning the
  -- shared endpoint_approvals row for unrelated tenants. Shared endpoint quarantine is
  -- strictly an explicit admin action (admin_set_endpoint_status).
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

  return jsonb_build_object(
    'attemptId', att.attempt_id,
    'state', 'uncertain_quarantined',
    'reservedMicroUsd', att.reserved_micro_usd,
    'remoteOccupied', true,
    'backupAuthorized', false,
    'endpointQuarantined', false
  );
end $$;

alter function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  set lock_timeout = '2500ms';
revoke all on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  from public, anon, authenticated;
grant execute on function course_ai.settle_attempt(uuid, text, integer, integer, text, integer, integer)
  to service_role;

-- Replace 11-arg course_ai.reserve_attempt IN PLACE (ZERO new overloads) with
-- per-account concurrent uncertain-attempt cap (<= 2) and global uncertain-exposure ceiling.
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

  -- Canonical lock order across ALL ledger RPCs: global writer -> (1, period) -> (2, endpoint) -> (3, user:period).
  perform pg_advisory_xact_lock(7151221, 1);
  perform pg_advisory_xact_lock(1, hashtext(p_period_key));
  perform pg_advisory_xact_lock(2, hashtext(p_endpoint_id));
  perform pg_advisory_xact_lock(3, hashtext(p_user_id::text || ':' || p_period_key));

  select * into existing
    from course_ai.ledger_attempts
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.payload_sha256 = p_payload_sha256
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

  -- Layer 1 tenant circuit breaker: block only the specific account if it holds >= 2 unresolved uncertain attempts.
  select count(*)::integer into v_account_uncertain_count
    from course_ai.ledger_attempts
   where user_id = p_user_id
     and dispatch_state = 'uncertain_quarantined';
  if v_account_uncertain_count >= 2 then
    return jsonb_build_object('error', 'account_uncertain_cap_reached');
  end if;

  -- Layer 2 bounded global uncertain-spending circuit breaker (F-402f707724: active policy + cross-month rollover holds).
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
      reserved_micro_usd, dispatch_state, remote_occupied, dispatch_binding, provider_at_reserve
    ) values (
      p_user_id, p_run_id, p_job_id, p_endpoint_id, p_capability, p_quota_group, p_period_key,
      p_payload_sha256, p_idempotency_key,
      p_est_input_tokens, p_est_output_tokens,
      ep.input_nano_usd_per_token, ep.output_nano_usd_per_token,
      v_reserve, 'reserved', false, decision->>'binding', ep.provider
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

-- Universal database-layer session assurance helper (#3, #36, Q06):
-- Enforces non-anonymous user, active non-deleted/non-banned account, live session_id
-- (when present in JWT), and aal2 whenever any verified auth.mfa_factors row exists.
create or replace function public.session_assurance_valid() returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_jwt jsonb := coalesce(auth.jwt(), '{}'::jsonb);
  v_anon_text text := v_jwt->>'is_anonymous';
  v_sid_text text := v_jwt->>'session_id';
  v_aal text := coalesce(v_jwt->>'aal', '');
  v_sid uuid;
  v_user_ok boolean := false;
  v_has_verified_mfa boolean := false;
begin
  if v_uid is null then
    return false;
  end if;
  -- Fail closed on any non-'false' is_anonymous claim.
  if v_anon_text is not null and v_anon_text <> 'false' then
    return false;
  end if;

  select exists (
    select 1
      from auth.users u
     where u.id = v_uid
       and u.is_anonymous is false
       and u.deleted_at is null
       and (u.banned_until is null or u.banned_until <= statement_timestamp())
  ) into v_user_ok;
  if not v_user_ok then
    return false;
  end if;

  if v_sid_text is not null and v_sid_text <> '' then
    if v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return false;
    end if;
    v_sid := v_sid_text::uuid;
    if not exists (
      select 1
        from auth.sessions s
       where s.id = v_sid
         and s.user_id = v_uid
         and (s.not_after is null or s.not_after > statement_timestamp())
    ) then
      return false;
    end if;
  end if;

  select exists (
    select 1
      from auth.mfa_factors f
     where f.user_id = v_uid
       and f.status::text = 'verified'
  ) into v_has_verified_mfa;

  if v_has_verified_mfa and v_aal <> 'aal2' then
    return false;
  end if;

  return true;
end $$;

revoke all on function public.session_assurance_valid() from public, anon, service_role;
grant execute on function public.session_assurance_valid() to authenticated;

-- Harden course_ai.live_account_actor() with the same verified-MFA -> aal2 invariant (#3).
create or replace function course_ai.live_account_actor() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_jwt jsonb := coalesce(auth.jwt(), '{}'::jsonb);
  v_sid_text text := v_jwt->>'session_id';
  v_anon_text text := v_jwt->>'is_anonymous';
  v_aal text := coalesce(v_jwt->>'aal', '');
  v_sid uuid;
  v_actor uuid;
begin
  if v_uid is null
     or v_sid_text is null
     or v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  if v_anon_text is not null and v_anon_text <> 'false' then
    return null;
  end if;
  v_sid := v_sid_text::uuid;

  select s.user_id into v_actor
    from auth.sessions s
    join auth.users u on u.id = s.user_id
   where s.id = v_sid
     and s.user_id = v_uid
     and (s.not_after is null or s.not_after > statement_timestamp())
     and u.is_anonymous is false
     and u.deleted_at is null
     and (u.banned_until is null or u.banned_until <= statement_timestamp());

  if v_actor is null then
    return null;
  end if;

  if v_aal <> 'aal2' and exists (
    select 1
      from auth.mfa_factors f
     where f.user_id = v_actor
       and f.status::text = 'verified'
  ) then
    return null;
  end if;

  return v_actor;
end $$;

revoke all on function course_ai.live_account_actor() from public, anon, service_role;
grant execute on function course_ai.live_account_actor() to authenticated;

-- Harden course_ai.step_up_verified(boolean) so stale pre-unenrollment aal2 JWTs
-- cannot execute step-up mutations after the admin unenrolls their MFA factor (Q06).
create or replace function course_ai.step_up_verified(p_confirmed boolean) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(p_confirmed, false)
     and coalesce(auth.jwt()->>'aal', '') = 'aal2'
     and auth.uid() is not null
     and exists (
       select 1
         from auth.mfa_factors f
        where f.user_id = auth.uid()
          and f.status::text = 'verified'
     )
$$;
revoke all on function course_ai.step_up_verified(boolean) from public, anon, authenticated, service_role;

-- Attach AS RESTRICTIVE RLS policies across ALL sensitive public.* workspace tables
-- and storage.objects (study-documents) so direct PostgREST/Storage requests enforce
-- non-anonymous and MFA aal2 assurance identically to Next.js routes (#3, #36).
do $$
declare
  v_tbl text;
  v_tables text[] := array[
    'profiles',
    'subjects',
    'chapters',
    'tasks',
    'subtasks',
    'calendar_events',
    'exam_chapters',
    'flashcards',
    'document_folders',
    'documents',
    'chapter_documents',
    'event_documents',
    'document_pdf_passages',
    'notification_preferences',
    'notifications',
    'ai_tutor_preferences',
    'ai_action_proposals',
    'announcement_reads',
    'student_feedback'
  ];
begin
  foreach v_tbl in array v_tables loop
    execute format('drop policy if exists session_assurance_restrictive on public.%I', v_tbl);
    execute format(
      'create policy session_assurance_restrictive on public.%I as restrictive for all to authenticated using ((select public.session_assurance_valid())) with check ((select public.session_assurance_valid()))',
      v_tbl
    );
  end loop;
end $$;

drop policy if exists study_documents_session_assurance_restrictive on storage.objects;
create policy study_documents_session_assurance_restrictive
  on storage.objects
  as restrictive
  for all
  to authenticated
  using (bucket_id <> 'study-documents' or (select public.session_assurance_valid()))
  with check (bucket_id <> 'study-documents' or (select public.session_assurance_valid()));
