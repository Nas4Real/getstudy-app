-- Phase 1: Hardened Admin Platform Collectors & Bounded RPCs over Existing Tables
-- Additive-only migration (safe expand; zero breaking edits to existing tables/RPCs).
-- Security invariants:
--   1. Private `admin_internal` schema with REVOKE ALL + explicit USAGE only for authenticated wrappers; zero table grants.
--   2. Every RPC enforces ADM-01 zero-oracle check (`ai.config.read` -> NULL / 404) before owner permission (`forbidden` / 403).
--   3. Sensitive mutations enforce `course_ai.step_up_verified(p_step_up_confirmed)` (aal2) + `course_ai.append_admin_audit(...)`.
--   4. Soft-revocation of roles (`active = false`) + deterministic `ORDER BY user_id FOR UPDATE` guard against revoking/demoting last active owner.
--   5. Thin `SECURITY INVOKER` wrappers in `public` with `REVOKE ALL FROM PUBLIC, anon, service_role`.

create schema if not exists admin_internal;
revoke all on schema admin_internal from public, anon, authenticated, service_role;
grant usage on schema admin_internal to authenticated;

-- Performance indexes for per-user audit history and cross-tenant exam forecast
create index if not exists course_ai_admin_audit_target_created_idx
  on course_ai.admin_audit_events (target_id, created_at desc);

create index if not exists calendar_events_exam_starts_idx
  on public.calendar_events (starts_at)
  where kind = 'exam';

-- ============================================================================
-- 1. Paginated Users Directory (joins auth.users + profiles + roles + aggregates)
-- ============================================================================
create or replace function admin_internal.list_users(
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_any_admin jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_search_escaped text;
  v_period text := to_char(now() at time zone 'UTC', 'YYYY-MM');
  v_items jsonb;
  v_total bigint;
begin
  if v_any_admin is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.account.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 or p_offset is null or p_offset < 0 or p_offset > 10000 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if v_search is not null then
    v_search_escaped := '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  select count(*) into v_total
    from auth.users u
   where coalesce(u.is_anonymous, false) = false
     and (
       v_search_escaped is null
       or coalesce(u.email, '') ilike v_search_escaped escape '\'
       or coalesce(u.raw_user_meta_data->>'full_name', '') ilike v_search_escaped escape '\'
     );

  select coalesce(jsonb_agg(row_obj order by created_at desc), '[]'::jsonb)
    into v_items
    from (
      select
        u.created_at,
        jsonb_build_object(
          'id', u.id,
          'email', coalesce(u.email, ''),
          'name', coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), split_part(coalesce(u.email, 'user'), '@', 1)),
          'role', coalesce(ar.role, 'student'),
          'emailConfirmed', u.email_confirmed_at is not null,
          'bannedUntil', u.banned_until,
          'joinedAt', u.created_at,
          'lastSignInAt', u.last_sign_in_at,
          'timeZone', coalesce(pr.time_zone, 'UTC'),
          'mfaEnabled', exists (
            select 1 from auth.mfa_factors mf
             where mf.user_id = u.id and mf.status = 'verified'
          ),
          'subjectsCount', coalesce(subj.cnt, 0),
          'subjects', coalesce(subj.names, '[]'::jsonb),
          'docsCount', coalesce(docs.cnt, 0),
          'flashcardsCount', coalesce(fc.cnt, 0),
          'aiPaused', coalesce(aq.ai_paused, false),
          'capMicroUsd', case
            when aq.user_id is not null and (aq.expires_at is null or aq.expires_at > now())
              then aq.cap_micro_usd
            else null
          end,
          'queries', coalesce(la.attempt_count, 0),
          'spendMicroUsd', course_ai.current_exposure_micro_usd(v_period, u.id, null)
        ) as row_obj
      from auth.users u
      left join public.profiles pr on pr.id = u.id
      left join lateral (
        select r.role
          from course_ai.admin_roles r
         where r.user_id = u.id
           and r.active is true
           and r.revoked_at is null
         order by r.granted_at desc
         limit 1
      ) ar on true
      left join course_ai.account_quotas aq on aq.user_id = u.id and aq.period_key = v_period
      left join lateral (
        select count(*)::int as cnt, coalesce(jsonb_agg(s.name order by s.name), '[]'::jsonb) as names
          from public.subjects s
         where s.owner_id = u.id
      ) subj on true
      left join lateral (
        select count(*)::int as cnt from public.documents d where d.owner_id = u.id
      ) docs on true
      left join lateral (
        select count(*)::int as cnt from public.flashcards f where f.owner_id = u.id
      ) fc on true
      left join lateral (
        select count(*)::int as attempt_count
          from course_ai.ledger_attempts a
         where a.user_id = u.id
           and (a.period_key = v_period or a.dispatch_state in ('reserved', 'sending', 'uncertain_quarantined'))
      ) la on true
      where coalesce(u.is_anonymous, false) = false
        and (
          v_search_escaped is null
          or coalesce(u.email, '') ilike v_search_escaped escape '\'
          or coalesce(u.raw_user_meta_data->>'full_name', '') ilike v_search_escaped escape '\'
        )
      order by u.created_at desc
      limit p_limit
      offset p_offset
    ) sub;

  return jsonb_build_object(
    'total', v_total,
    'limit', p_limit,
    'offset', p_offset,
    'periodKey', v_period,
    'items', v_items
  );
end $$;

revoke all on function admin_internal.list_users(text, integer, integer) from public, anon, authenticated, service_role;
grant execute on function admin_internal.list_users(text, integer, integer) to authenticated;

create or replace function public.admin_list_users(
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
) returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select admin_internal.list_users(p_search, p_limit, p_offset);
$$;
revoke all on function public.admin_list_users(text, integer, integer) from public, anon, service_role;
grant execute on function public.admin_list_users(text, integer, integer) to authenticated;

-- ============================================================================
-- 2. Detailed Single User Read (VOLATILE — writes privileged read audit event)
-- ============================================================================
create or replace function admin_internal.get_user_detail(
  p_user_id uuid
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_any_admin jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_sessions jsonb;
  v_mfa jsonb;
  v_prefs jsonb;
  v_scoped jsonb;
  v_privacy jsonb;
  v_audit jsonb;
begin
  if v_any_admin is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.usage.account.read');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_user_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'userAgent', coalesce(s.user_agent, ''),
    'ip', coalesce(s.ip::text, ''),
    'createdAt', s.created_at,
    'updatedAt', s.updated_at,
    'notAfter', s.not_after
  ) order by s.updated_at desc), '[]'::jsonb)
    into v_sessions
    from (
      select id, user_agent, ip, created_at, updated_at, not_after
        from auth.sessions
       where user_id = p_user_id
         and (not_after is null or not_after > now())
       order by updated_at desc
       limit 50
    ) s;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'factorType', f.factor_type,
    'status', f.status,
    'createdAt', f.created_at,
    'updatedAt', f.updated_at
  ) order by f.created_at desc), '[]'::jsonb)
    into v_mfa
    from (
      select id, factor_type, status, created_at, updated_at
        from auth.mfa_factors
       where user_id = p_user_id
       order by created_at desc
       limit 50
    ) f;

  select jsonb_build_object(
    'language', p.language,
    'depth', p.depth,
    'courseFirst', p.course_first,
    'studyGoal', p.study_goal,
    'studyNotes', p.study_notes,
    'updatedAt', p.updated_at
  )
    into v_prefs
    from public.ai_tutor_preferences p
   where p.owner_id = p_user_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', sp.id,
    'key', sp.pref_key,
    'value', sp.pref_value,
    'createdAt', sp.created_at
  ) order by sp.created_at desc), '[]'::jsonb)
    into v_scoped
    from (
      select id, pref_key, pref_value, created_at
        from course_ai.scoped_preferences
       where owner_id = p_user_id
       order by created_at desc
       limit 50
    ) sp;

  select jsonb_build_object(
    'memoryEnabled', ops.memory_enabled,
    'privacyEpoch', ops.privacy_epoch,
    'updatedAt', ops.updated_at
  )
    into v_privacy
    from course_ai.owner_privacy_state ops
   where ops.owner_id = p_user_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.event_id,
    'action', e.action,
    'actorRole', e.actor_role,
    'reason', e.reason,
    'createdAt', e.created_at
  ) order by e.created_at desc), '[]'::jsonb)
    into v_audit
    from (
      select event_id, action, actor_role, reason, created_at
        from course_ai.admin_audit_events
       where target_id = p_user_id::text
       order by created_at desc
       limit 30
    ) e;

  perform course_ai.append_admin_audit(
    (v_actor->>'userId')::uuid,
    v_actor->>'role',
    'admin.user.detail.read',
    'user',
    p_user_id::text,
    null,
    'Privileged user detail read',
    jsonb_build_object('userId', p_user_id)
  );

  return jsonb_build_object(
    'userId', p_user_id,
    'sessions', v_sessions,
    'mfaFactors', v_mfa,
    'preferences', coalesce(v_prefs, '{}'::jsonb),
    'scopedPreferences', v_scoped,
    'privacyState', coalesce(v_privacy, jsonb_build_object('memoryEnabled', true, 'privacyEpoch', 0)),
    'auditHistory', v_audit
  );
end $$;

revoke all on function admin_internal.get_user_detail(uuid) from public, anon, authenticated, service_role;
grant execute on function admin_internal.get_user_detail(uuid) to authenticated;

create or replace function public.admin_get_user_detail(p_user_id uuid)
returns jsonb
language sql
volatile
security invoker
set search_path = ''
as $$
  select admin_internal.get_user_detail(p_user_id);
$$;
revoke all on function public.admin_get_user_detail(uuid) from public, anon, service_role;
grant execute on function public.admin_get_user_detail(uuid) to authenticated;

-- ============================================================================
-- 3. Owner + aal2 Session Revocation (works without target user's JWT)
-- ============================================================================
create or replace function admin_internal.revoke_user_sessions(
  p_user_id uuid,
  p_session_id uuid default null,
  p_step_up_confirmed boolean default false,
  p_reason text default ''
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_any_admin jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_revoked integer := 0;
  v_clean_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_any_admin is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.budget.manage');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;
  if p_user_id is null or char_length(v_clean_reason) < 3 or char_length(v_clean_reason) > 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if p_session_id is not null then
    update auth.refresh_tokens set revoked = true
     where session_id = p_session_id and user_id = p_user_id::text;
    delete from auth.sessions where id = p_session_id and user_id = p_user_id;
    get diagnostics v_revoked = row_count;
  else
    update auth.refresh_tokens set revoked = true
     where user_id = p_user_id::text;
    delete from auth.sessions where user_id = p_user_id;
    get diagnostics v_revoked = row_count;
  end if;

  if to_regclass('security_internal.session_metadata') is not null then
    execute 'delete from security_internal.session_metadata where user_id = $1 and ($2::uuid is null or session_id = $2)'
      using p_user_id, p_session_id;
  end if;

  perform course_ai.append_admin_audit(
    (v_actor->>'userId')::uuid,
    v_actor->>'role',
    'admin.sessions.revoke',
    'user',
    p_user_id::text,
    null,
    v_clean_reason,
    jsonb_build_object('revokedCount', v_revoked, 'singleSession', p_session_id is not null)
  );

  return jsonb_build_object('ok', true, 'revokedCount', v_revoked);
end $$;

revoke all on function admin_internal.revoke_user_sessions(uuid, uuid, boolean, text) from public, anon, authenticated, service_role;
grant execute on function admin_internal.revoke_user_sessions(uuid, uuid, boolean, text) to authenticated;

create or replace function public.admin_revoke_user_sessions(
  p_user_id uuid,
  p_session_id uuid default null,
  p_step_up_confirmed boolean default false,
  p_reason text default ''
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select admin_internal.revoke_user_sessions(p_user_id, p_session_id, p_step_up_confirmed, p_reason);
$$;
revoke all on function public.admin_revoke_user_sessions(uuid, uuid, boolean, text) from public, anon, service_role;
grant execute on function public.admin_revoke_user_sessions(uuid, uuid, boolean, text) to authenticated;

-- ============================================================================
-- 4. Owner + aal2 Role Assignment with Soft-Revocation & Last-Owner Guard
-- ============================================================================
create or replace function admin_internal.set_admin_role(
  p_target_user_id uuid,
  p_role text,
  p_active boolean,
  p_step_up_confirmed boolean default false,
  p_reason text default ''
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_any_admin jsonb := course_ai.admin_actor_role('ai.config.read');
  v_actor jsonb;
  v_clean_reason text := btrim(coalesce(p_reason, ''));
  v_active_owners integer;
  v_updated integer := 0;
begin
  if v_any_admin is null then
    return null;
  end if;
  v_actor := course_ai.admin_actor_role('ai.budget.manage');
  if v_actor is null then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;
  if p_target_user_id is null
     or p_role is null
     or p_active is null
     or p_role not in ('owner', 'config_editor', 'evaluator', 'observer')
     or char_length(v_clean_reason) < 3
     or char_length(v_clean_reason) > 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Lock all active owners in deterministic order whenever revoking OR demoting an owner
  if (not p_active) or (p_role <> 'owner') then
    select count(*) into v_active_owners
      from (
        select user_id
          from course_ai.admin_roles
         where role = 'owner'
           and active is true
           and revoked_at is null
         order by user_id
         for update
      ) locked;

    if v_active_owners <= 1 and exists (
      select 1
        from course_ai.admin_roles
       where user_id = p_target_user_id
         and role = 'owner'
         and active is true
         and revoked_at is null
    ) then
      return jsonb_build_object('error', 'cannot_revoke_last_owner');
    end if;
  end if;

  if p_active then
    insert into course_ai.admin_roles (user_id, role, active, granted_by, granted_at, revoked_at)
    values (p_target_user_id, p_role, true, v_actor->>'userId', statement_timestamp(), null)
    on conflict (user_id) do update
      set role = excluded.role,
          active = true,
          granted_by = excluded.granted_by,
          granted_at = statement_timestamp(),
          revoked_at = null;
  else
    update course_ai.admin_roles
       set active = false,
           revoked_at = statement_timestamp()
     where user_id = p_target_user_id
       and role = p_role
       and active is true
       and revoked_at is null;
    get diagnostics v_updated = row_count;
    if v_updated = 0 then
      return jsonb_build_object('error', 'not_found');
    end if;
  end if;

  perform course_ai.append_admin_audit(
    (v_actor->>'userId')::uuid,
    v_actor->>'role',
    case when p_active then 'admin.role.grant' else 'admin.role.revoke' end,
    'user',
    p_target_user_id::text,
    null,
    v_clean_reason,
    jsonb_build_object('role', p_role, 'active', p_active)
  );

  return jsonb_build_object('ok', true, 'role', p_role, 'active', p_active);
end $$;

revoke all on function admin_internal.set_admin_role(uuid, text, boolean, boolean, text) from public, anon, authenticated, service_role;
grant execute on function admin_internal.set_admin_role(uuid, text, boolean, boolean, text) to authenticated;

create or replace function public.admin_set_role(
  p_target_user_id uuid,
  p_role text,
  p_active boolean,
  p_step_up_confirmed boolean default false,
  p_reason text default ''
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select admin_internal.set_admin_role(p_target_user_id, p_role, p_active, p_step_up_confirmed, p_reason);
$$;
revoke all on function public.admin_set_role(uuid, text, boolean, boolean, text) from public, anon, service_role;
grant execute on function public.admin_set_role(uuid, text, boolean, boolean, text) to authenticated;

-- ============================================================================
-- 5. Workers & Backend Snapshot (Real Heartbeats, Job Metrics, Restore Gate)
-- ============================================================================
create or replace function admin_internal.get_workers_snapshot()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_workers jsonb;
  v_jobs jsonb;
  v_retirements bigint;
  v_tombstones bigint;
begin
  if v_actor is null then
    return null;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', w.worker_id,
    'status', case when extract(epoch from (now() - w.last_heartbeat_at)) > 60 then 'stale' else w.status end,
    'pid', coalesce(w.pid, 0),
    'heartbeatAgeSec', greatest(0, floor(extract(epoch from (now() - w.last_heartbeat_at)))::int),
    'semanticE5', w.semantic_enabled,
    'processed', w.processed_count,
    'failed', w.failed_count,
    'lastError', w.last_error_code,
    'startedAt', w.started_at
  ) order by w.last_heartbeat_at desc), '[]'::jsonb)
    into v_workers
    from (
      select * from document_internal.worker_heartbeats
       order by last_heartbeat_at desc
       limit 50
    ) w;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id,
    'jobId', m.job_id,
    'documentId', m.document_id,
    'attempt', m.attempt,
    'outcome', m.outcome,
    'waitMs', coalesce(m.queue_wait_ms, 0),
    'processMs', coalesce(m.process_ms, 0),
    'passageCount', coalesce(m.passage_count, 0),
    'errorCode', m.error_code,
    'workerId', m.worker_id,
    'createdAt', m.created_at
  ) order by m.created_at desc), '[]'::jsonb)
    into v_jobs
    from (
      select * from document_internal.index_job_metrics
       order by created_at desc
       limit 40
    ) m;

  select count(*) into v_retirements from course_ai.retirements;
  select count(*) into v_tombstones from course_ai.revoked_memory_events;

  return jsonb_build_object(
    'checkedAtUtc', now(),
    'workers', v_workers,
    'recentJobs', v_jobs,
    'restoreGate', jsonb_build_object(
      'retiredDocumentsCount', v_retirements,
      'privacyTombstonesCount', v_tombstones
    )
  );
end $$;

revoke all on function admin_internal.get_workers_snapshot() from public, anon, authenticated, service_role;
grant execute on function admin_internal.get_workers_snapshot() to authenticated;

create or replace function public.admin_get_workers_snapshot()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select admin_internal.get_workers_snapshot();
$$;
revoke all on function public.admin_get_workers_snapshot() from public, anon, service_role;
grant execute on function public.admin_get_workers_snapshot() to authenticated;

-- ============================================================================
-- 6. Real Analytics Snapshot (Growth, Learning, Proposal Rates, Exam Forecast)
-- ============================================================================
create or replace function admin_internal.get_analytics_snapshot(
  p_days integer default 30
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.usage.aggregate.read');
  v_since timestamptz := now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)));
  v_total_users bigint;
  v_new_signups bigint;
  v_docs_total bigint;
  v_flashcards_total bigint;
  v_reviews_period bigint;
  v_tasks_done bigint;
  v_proposals_confirmed bigint;
  v_proposals_cancelled bigint;
  v_exams_7d bigint;
  v_exams_8_14d bigint;
  v_exams_15_30d bigint;
begin
  if v_actor is null then
    return null;
  end if;

  select count(*) into v_total_users from auth.users where coalesce(is_anonymous, false) = false;
  select count(*) into v_new_signups from auth.users where coalesce(is_anonymous, false) = false and created_at >= v_since;
  select count(*) into v_docs_total from public.documents;
  select count(*) into v_flashcards_total from public.flashcards;
  select count(*) into v_reviews_period
    from flashcard_internal.review_receipts
   where reviewed_on >= (v_since at time zone 'UTC')::date;
  select count(*) into v_tasks_done from public.tasks where completed = true;
  select count(*) into v_proposals_confirmed from public.ai_action_proposals where status = 'confirmed';
  select count(*) into v_proposals_cancelled from public.ai_action_proposals where status = 'cancelled';

  select
    count(*) filter (where starts_at >= now() and starts_at < now() + interval '7 days'),
    count(*) filter (where starts_at >= now() + interval '7 days' and starts_at < now() + interval '14 days'),
    count(*) filter (where starts_at >= now() + interval '14 days' and starts_at < now() + interval '30 days')
    into v_exams_7d, v_exams_8_14d, v_exams_15_30d
    from public.calendar_events
   where kind = 'exam'
     and starts_at >= now()
     and starts_at < now() + interval '30 days';

  return jsonb_build_object(
    'checkedAtUtc', now(),
    'windowDays', greatest(1, least(coalesce(p_days, 30), 365)),
    'growth', jsonb_build_object(
      'totalUsers', v_total_users,
      'newSignups', v_new_signups
    ),
    'learning', jsonb_build_object(
      'documentsTotal', v_docs_total,
      'flashcardsTotal', v_flashcards_total,
      'reviewsInWindow', v_reviews_period,
      'tasksCompleted', v_tasks_done,
      'proposalsConfirmed', v_proposals_confirmed,
      'proposalsCancelled', v_proposals_cancelled
    ),
    'examForecast', jsonb_build_object(
      'next7Days', v_exams_7d,
      'days8To14', v_exams_8_14d,
      'days15To30', v_exams_15_30d,
      'totalNext30Days', v_exams_7d + v_exams_8_14d + v_exams_15_30d
    )
  );
end $$;

revoke all on function admin_internal.get_analytics_snapshot(integer) from public, anon, authenticated, service_role;
grant execute on function admin_internal.get_analytics_snapshot(integer) to authenticated;

create or replace function public.admin_get_analytics_snapshot(p_days integer default 30)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select admin_internal.get_analytics_snapshot(p_days);
$$;
revoke all on function public.admin_get_analytics_snapshot(integer) from public, anon, service_role;
grant execute on function public.admin_get_analytics_snapshot(integer) to authenticated;
