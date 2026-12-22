-- Phases 2-4: Hardened Admin CRM, Session Telemetry, Student 2FA Recovery,
-- Platform Site Config, Invite Codes, Announcements, Feedback, Health Ping, and AI Telemetry.
-- Security & Privacy Invariants:
--   1. FORCE ROW LEVEL SECURITY + REVOKE ALL on all internal schemas (`admin_internal`, `security_internal`).
--   2. Every user-scoped table has ON DELETE CASCADE / SET NULL for GDPR right-to-erasure.
--   3. Zero raw student prompts/PII stored in `course_ai.run_stage_metrics` or `course_ai.safety_events`.
--   4. No hard cross-schema FK to `auth.sessions`; telemetry & pruning writes are restricted strictly to `service_role` via thin `public` SECURITY INVOKER wrappers.
--   5. `public.student_feedback` separates student rows from `admin_internal.feedback_triage` (zero note leakage or self-approval).

create schema if not exists security_internal;
revoke all on schema security_internal from public, anon, authenticated, service_role;
grant usage on schema security_internal to service_role;

-- ============================================================================
-- PHASE 2: CRM Metadata, Onboarding Timestamp, AI Memory Upgrades, Session Telemetry & 2FA Recovery
-- ============================================================================

create table if not exists admin_internal.user_crm (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tags text[] not null default '{}',
  admin_note text not null default '',
  beta_access boolean not null default false,
  daily_query_limit integer check (daily_query_limit is null or daily_query_limit between 0 and 100000),
  assigned_ai_profile text not null default 'affordable'
    check (assigned_ai_profile in ('lean', 'affordable', 'premium', 'adaptive', 'custom')),
  credit_bonus_micro_usd bigint not null default 0 check (credit_bonus_micro_usd >= 0),
  trial_ends_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint user_crm_tags_valid check (cardinality(tags) <= 10),
  constraint user_crm_note_valid check (char_length(admin_note) <= 500)
);
alter table admin_internal.user_crm enable row level security;
alter table admin_internal.user_crm force row level security;
revoke all on admin_internal.user_crm from public, anon, authenticated, service_role;

-- Onboarding completion timestamp (stamped via idempotent RPC; lock down direct INSERT to time_zone only)
alter table public.profiles
  add column if not exists onboarding_completed_at timestamptz;

revoke insert on public.profiles from authenticated;
grant insert (time_zone) on public.profiles to authenticated;

create or replace function public.complete_onboarding()
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_at timestamptz;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'Authentication required';
  end if;
  insert into public.profiles (id, onboarding_completed_at)
  values (v_uid, now())
  on conflict (id) do update
    set onboarding_completed_at = coalesce(public.profiles.onboarding_completed_at, now())
  returning onboarding_completed_at into v_at;
  return v_at;
end $$;
revoke all on function public.complete_onboarding() from public, anon, service_role;
grant execute on function public.complete_onboarding() to authenticated;

-- Expand AI Tutor Preferences to allow 'auto' language & depth while preserving DB kill-switch exception handling
alter table public.ai_tutor_preferences
  drop constraint if exists ai_tutor_preferences_language_valid,
  drop constraint if exists ai_tutor_preferences_depth_valid;
alter table public.ai_tutor_preferences
  add constraint ai_tutor_preferences_language_valid check (language in ('auto', 'fr', 'en', 'ar')),
  add constraint ai_tutor_preferences_depth_valid check (depth in ('auto', 'concise', 'standard', 'detailed'));

create or replace function public.save_ai_tutor_preferences(
  p_language text,
  p_depth text,
  p_course_first boolean,
  p_study_goal text default '',
  p_study_notes text default ''
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_goal text := btrim(coalesce(p_study_goal, ''));
  v_notes text := btrim(coalesce(p_study_notes, ''));
  v_row public.ai_tutor_preferences;
begin
  if v_uid is null then
    return null;
  end if;

  if p_language is null or p_language not in ('auto', 'fr', 'en', 'ar') then
    return jsonb_build_object('error', 'invalid_language');
  end if;
  if p_depth is null or p_depth not in ('auto', 'concise', 'standard', 'detailed') then
    return jsonb_build_object('error', 'invalid_depth');
  end if;
  if p_course_first is null then
    return jsonb_build_object('error', 'invalid_course_first');
  end if;
  if char_length(v_goal) > 400 then
    return jsonb_build_object('error', 'invalid_study_goal');
  end if;
  if char_length(v_notes) > 1200 then
    return jsonb_build_object('error', 'invalid_study_notes');
  end if;

  begin
    insert into public.ai_tutor_preferences (
      language, depth, course_first, study_goal, study_notes
    )
    values (
      p_language, p_depth, p_course_first, v_goal, v_notes
    )
    on conflict (owner_id) do update set
      language = excluded.language,
      depth = excluded.depth,
      course_first = excluded.course_first,
      study_goal = excluded.study_goal,
      study_notes = excluded.study_notes
    returning * into v_row;
  exception
    when insufficient_privilege then
      if sqlerrm in ('global_ai_disabled', 'account_ai_paused') then
        return jsonb_build_object('error', sqlerrm);
      end if;
      raise;
  end;

  return jsonb_build_object(
    'language', v_row.language,
    'depth', v_row.depth,
    'courseFirst', v_row.course_first,
    'studyGoal', v_row.study_goal,
    'studyNotes', v_row.study_notes,
    'hasCustomMemory', (
      v_row.language <> 'fr'
      or v_row.depth <> 'standard'
      or v_row.course_first is not true
      or char_length(btrim(v_row.study_goal)) > 0
      or char_length(btrim(v_row.study_notes)) > 0
    ),
    'updatedAt', to_char(v_row.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end;
$$;
revoke all on function public.save_ai_tutor_preferences(text, text, boolean, text, text) from public, anon, service_role;
grant execute on function public.save_ai_tutor_preferences(text, text, boolean, text, text) to authenticated;

-- Expand scoped_preferences with tenant-safe composite subject FK + supporting partial index
alter table course_ai.scoped_preferences
  add column if not exists subject_id uuid,
  add column if not exists subject_label text check (subject_label is null or char_length(btrim(subject_label)) between 1 and 120);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'scoped_preferences_subject_owner_fkey'
  ) then
    alter table course_ai.scoped_preferences
      add constraint scoped_preferences_subject_owner_fkey
      foreign key (owner_id, subject_id)
      references public.subjects (owner_id, id)
      on delete set null (subject_id);
  end if;
end $$;

create index if not exists scoped_preferences_owner_subject_idx
  on course_ai.scoped_preferences (owner_id, subject_id)
  where subject_id is not null;

-- Advisory session diagnostics (30-day TTL, zero cross-schema FK to auth.sessions)
create table if not exists security_internal.session_metadata (
  session_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  fingerprint_hmac text not null check (char_length(fingerprint_hmac) between 16 and 128),
  recognized_device boolean not null default false,
  browser text not null default '' check (char_length(browser) <= 80),
  os text not null default '' check (char_length(os) <= 80),
  device_type text not null default 'Desktop' check (device_type in ('Desktop', 'Mobile', 'Tablet')),
  ip_address inet,
  location_label text not null default '' check (char_length(location_label) <= 120),
  asn text not null default '' check (char_length(asn) <= 40),
  auth_method text not null default 'Password' check (char_length(auth_method) <= 64),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists session_metadata_user_seen_idx
  on security_internal.session_metadata (user_id, last_seen_at desc);
create index if not exists session_metadata_last_seen_idx
  on security_internal.session_metadata (last_seen_at);
alter table security_internal.session_metadata enable row level security;
alter table security_internal.session_metadata force row level security;
revoke all on security_internal.session_metadata from public, anon, authenticated, service_role;

-- Salted/HMAC one-time 2FA recovery codes (claimed atomically via UPDATE ... WHERE used_at IS NULL)
create table if not exists security_internal.mfa_recovery_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  code_hmac bytea not null check (octet_length(code_hmac) = 32),
  used_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, code_hmac)
);
alter table security_internal.mfa_recovery_codes enable row level security;
alter table security_internal.mfa_recovery_codes force row level security;
revoke all on security_internal.mfa_recovery_codes from public, anon, authenticated, service_role;

-- ============================================================================
-- PHASE 3: Platform Config, Invite Codes, Announcements, Changelog & Feedback
-- ============================================================================

create table if not exists admin_internal.site_config (
  id smallint primary key default 1 check (id = 1),
  version integer not null default 1 check (version >= 1),
  registration_mode text not null default 'open'
    check (registration_mode in ('open', 'invite_only', 'waitlist', 'closed')),
  google_oauth_enabled boolean not null default false,
  require_email_confirm boolean not null default true,
  staff_mfa_required boolean not null default true,
  allowed_domains text[] not null default array['*.edu', '*.tn', 'getstudy.app']::text[],
  blocked_domains text[] not null default array['tempmail.com', 'guerrillamail.com']::text[],
  module_access jsonb not null default '{}'::jsonb,
  experimental_engines jsonb not null default '{}'::jsonb,
  student_defaults jsonb not null default '{}'::jsonb,
  promo_banner jsonb not null default '{"enabled":false}'::jsonb,
  pricing_toggles jsonb not null default '{}'::jsonb,
  maintenance_mode jsonb not null default '{"enabled":false,"message":""}'::jsonb,
  terms_version text not null default '2026-12',
  upload_fairness_limits jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
insert into admin_internal.site_config (id) values (1) on conflict (id) do nothing;
alter table admin_internal.site_config enable row level security;
alter table admin_internal.site_config force row level security;
revoke all on admin_internal.site_config from public, anon, authenticated, service_role;

create table if not exists admin_internal.invite_codes (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9-]{4,32}$'),
  used_count integer not null default 0 check (used_count >= 0),
  max_uses integer check (max_uses is null or max_uses >= 1),
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint invite_codes_usage_bounds check (max_uses is null or used_count <= max_uses)
);
alter table admin_internal.invite_codes enable row level security;
alter table admin_internal.invite_codes force row level security;
revoke all on admin_internal.invite_codes from public, anon, authenticated, service_role;

create table if not exists admin_internal.announcements (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (char_length(idempotency_key) between 8 and 128),
  title text not null check (char_length(btrim(title)) between 1 and 180),
  body text not null default '' check (char_length(body) <= 2000),
  audience text not null default 'all' check (audience in ('all', 'starter', 'pro', 'at_risk')),
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table admin_internal.announcements enable row level security;
alter table admin_internal.announcements force row level security;
revoke all on admin_internal.announcements from public, anon, authenticated, service_role;

create table if not exists public.announcement_reads (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  announcement_id uuid not null references admin_internal.announcements(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (user_id, announcement_id)
);
alter table public.announcement_reads enable row level security;
alter table public.announcement_reads force row level security;
create policy announcement_reads_owner on public.announcement_reads
  for all to authenticated
  using (user_id = (select course_ai.live_account_actor()))
  with check (user_id = (select course_ai.live_account_actor()));
revoke all on public.announcement_reads from public, anon, authenticated;
grant select, insert (announcement_id) on public.announcement_reads to authenticated;

create table if not exists admin_internal.changelog_entries (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 1 and 200),
  body text not null default '' check (char_length(body) <= 2000),
  published_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null
);
alter table admin_internal.changelog_entries enable row level security;
alter table admin_internal.changelog_entries force row level security;
revoke all on admin_internal.changelog_entries from public, anon, authenticated, service_role;

-- Student Feedback (student select own only; insert via validated RPC) separated from Admin Triage
create table if not exists public.student_feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  run_id uuid references course_ai.runs(id) on delete set null,
  kind text not null check (kind in ('correction', 'thumbs_down', 'scholarship')),
  summary text not null check (char_length(btrim(summary)) between 1 and 240),
  detail text not null default '' check (char_length(detail) <= 2000),
  created_at timestamptz not null default now()
);
create index if not exists student_feedback_created_idx on public.student_feedback (created_at desc);
create index if not exists student_feedback_user_created_idx on public.student_feedback (user_id, created_at desc);
create index if not exists student_feedback_run_id_idx on public.student_feedback (run_id) where run_id is not null;
alter table public.student_feedback enable row level security;
alter table public.student_feedback force row level security;
create policy student_feedback_owner_select on public.student_feedback
  for select to authenticated
  using (user_id = (select course_ai.live_account_actor()));
revoke all on public.student_feedback from public, anon, authenticated;
grant select on public.student_feedback to authenticated;

create table if not exists admin_internal.feedback_triage (
  feedback_id uuid primary key references public.student_feedback(id) on delete cascade,
  status text not null default 'open' check (status in ('open', 'eval_proposed', 'granted', 'dismissed')),
  admin_note text not null default '' check (char_length(admin_note) <= 500),
  resolved_by uuid references auth.users(id) on delete set null,
  resolved_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table admin_internal.feedback_triage enable row level security;
alter table admin_internal.feedback_triage force row level security;
revoke all on admin_internal.feedback_triage from public, anon, authenticated, service_role;

-- Rate-limited student feedback submission RPC (serialized per user, NULL-safe, validates run ownership)
create or replace function public.submit_student_feedback(
  p_kind text,
  p_summary text,
  p_detail text default '',
  p_run_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_recent integer;
  v_id uuid;
begin
  if v_uid is null then
    return jsonb_build_object('error', 'sign_in_required');
  end if;
  if p_kind is null
     or p_kind not in ('correction', 'thumbs_down', 'scholarship')
     or char_length(btrim(coalesce(p_summary, ''))) not between 1 and 240
     or char_length(coalesce(p_detail, '')) > 2000 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if p_run_id is not null and not exists (
    select 1 from course_ai.runs r where r.id = p_run_id and r.owner_id = v_uid
  ) then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('student_feedback:' || v_uid::text, 0));

  select count(*) into v_recent
    from public.student_feedback
   where user_id = v_uid and created_at >= now() - interval '1 hour';
  if v_recent >= 10 then
    return jsonb_build_object('error', 'rate_limited');
  end if;

  insert into public.student_feedback (user_id, run_id, kind, summary, detail)
  values (v_uid, p_run_id, p_kind, btrim(p_summary), coalesce(p_detail, ''))
  returning id into v_id;

  insert into admin_internal.feedback_triage (feedback_id, status)
  values (v_id, 'open');

  return jsonb_build_object('ok', true, 'id', v_id);
end $$;
revoke all on function public.submit_student_feedback(text, text, text, uuid) from public, anon, service_role;
grant execute on function public.submit_student_feedback(text, text, text, uuid) to authenticated;

-- ============================================================================
-- PHASE 4: Live AI Stage Metrics, Safety Guardrails, Prompt Overrides & Ops Helpers
-- ============================================================================

create table if not exists course_ai.run_stage_metrics (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references course_ai.runs(id) on delete set null,
  owner_id uuid references auth.users(id) on delete set null,
  profile_id text not null check (profile_id in ('lean', 'affordable', 'premium', 'adaptive', 'custom')),
  ttft_ms integer not null default 0 check (ttft_ms >= 0),
  total_ms integer not null default 0 check (total_ms >= 0),
  tokens_per_sec integer not null default 0 check (tokens_per_sec >= 0),
  outcome text not null check (outcome in ('verified', 'repaired', 'failed')),
  failure_code text check (failure_code is null or char_length(failure_code) <= 64),
  total_micro_usd bigint not null default 0 check (total_micro_usd >= 0),
  stages jsonb not null default '[]'::jsonb check (jsonb_typeof(stages) = 'array' and octet_length(stages::text) <= 4096),
  created_at timestamptz not null default now()
);
create index if not exists run_stage_metrics_created_idx on course_ai.run_stage_metrics (created_at desc);
create index if not exists run_stage_metrics_run_id_idx on course_ai.run_stage_metrics (run_id) where run_id is not null;
create index if not exists run_stage_metrics_owner_id_idx on course_ai.run_stage_metrics (owner_id) where owner_id is not null;
alter table course_ai.run_stage_metrics enable row level security;
alter table course_ai.run_stage_metrics force row level security;
revoke all on course_ai.run_stage_metrics from public, anon, authenticated, service_role;

create table if not exists course_ai.safety_events (
  id bigint generated always as identity primary key,
  event_kind text not null check (event_kind in ('rate_limit_429', 'role_spoof_blocked', 'sensitive_topic_blocked')),
  route_template text not null check (char_length(route_template) between 1 and 80),
  created_at timestamptz not null default now()
);
create index if not exists safety_events_created_idx on course_ai.safety_events (created_at desc);
alter table course_ai.safety_events enable row level security;
alter table course_ai.safety_events force row level security;
revoke all on course_ai.safety_events from public, anon, authenticated, service_role;

create table if not exists course_ai.config_prompt_overrides (
  revision_id uuid not null references course_ai.config_revisions(revision_id) on delete cascade,
  profile_id text not null check (profile_id in ('lean', 'affordable', 'premium', 'adaptive', 'custom')),
  operation_id text not null check (char_length(btrim(operation_id)) between 1 and 64),
  enabled boolean not null default true,
  prompt_text text not null default '' check (char_length(prompt_text) <= 4000),
  primary_model text not null default '' check (char_length(primary_model) <= 160),
  fallback_models text[] not null default '{}' check (cardinality(fallback_models) <= 5),
  skills text[] not null default '{}' check (cardinality(skills) <= 10),
  max_output_tokens integer not null default 1200 check (max_output_tokens between 100 and 8000),
  primary key (revision_id, profile_id, operation_id)
);
alter table course_ai.config_prompt_overrides enable row level security;
alter table course_ai.config_prompt_overrides force row level security;
revoke all on course_ai.config_prompt_overrides from public, anon, authenticated, service_role;

-- Global index for daily pending AI action proposal expiry sweeps
create index if not exists ai_action_proposals_pending_expires_idx
  on public.ai_action_proposals (expires_at)
  where status = 'pending';

-- Lightweight zero-table health probe (safe for anon & authenticated uptime monitors)
create or replace function public.healthz_ping()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select true;
$$;
revoke all on function public.healthz_ping() from public, service_role;
grant execute on function public.healthz_ping() to anon, authenticated;

-- ============================================================================
-- SERVICE-ROLE ONLY TELEMETRY & RETENTION RPCS (thin public SECURITY INVOKER wrappers)
-- ============================================================================

create or replace function security_internal.record_session_telemetry(
  p_user_id uuid,
  p_session_id uuid,
  p_fingerprint_hmac text,
  p_browser text default '',
  p_os text default '',
  p_device_type text default 'Desktop',
  p_ip_address inet default null,
  p_location_label text default '',
  p_asn text default '',
  p_auth_method text default 'Password'
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_recognized boolean := false;
begin
  if p_user_id is null
     or p_session_id is null
     or p_fingerprint_hmac is null
     or char_length(p_fingerprint_hmac) not between 16 and 128
     or p_device_type is null
     or p_device_type not in ('Desktop', 'Mobile', 'Tablet') then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select exists (
    select 1 from security_internal.session_metadata sm
     where sm.user_id = p_user_id
       and sm.fingerprint_hmac = p_fingerprint_hmac
       and sm.session_id <> p_session_id
  ) into v_recognized;

  insert into security_internal.session_metadata (
    session_id, user_id, fingerprint_hmac, recognized_device, browser, os,
    device_type, ip_address, location_label, asn, auth_method, last_seen_at
  ) values (
    p_session_id, p_user_id, p_fingerprint_hmac, v_recognized,
    left(coalesce(p_browser, ''), 80),
    left(coalesce(p_os, ''), 80),
    p_device_type,
    p_ip_address,
    left(coalesce(p_location_label, ''), 120),
    left(coalesce(p_asn, ''), 40),
    left(coalesce(p_auth_method, 'Password'), 64),
    now()
  )
  on conflict (session_id) do update
    set last_seen_at = now(),
        browser = excluded.browser,
        os = excluded.os,
        ip_address = coalesce(excluded.ip_address, security_internal.session_metadata.ip_address),
        location_label = case when excluded.location_label <> '' then excluded.location_label else security_internal.session_metadata.location_label end,
        asn = case when excluded.asn <> '' then excluded.asn else security_internal.session_metadata.asn end
    where security_internal.session_metadata.user_id = p_user_id;

  return jsonb_build_object('ok', true, 'recognizedDevice', v_recognized);
end $$;
revoke all on function security_internal.record_session_telemetry(uuid, uuid, text, text, text, text, inet, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.record_session_telemetry(uuid, uuid, text, text, text, text, inet, text, text, text)
  to service_role;

create or replace function public.record_session_telemetry(
  p_user_id uuid,
  p_session_id uuid,
  p_fingerprint_hmac text,
  p_browser text default '',
  p_os text default '',
  p_device_type text default 'Desktop',
  p_ip_address inet default null,
  p_location_label text default '',
  p_asn text default '',
  p_auth_method text default 'Password'
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select security_internal.record_session_telemetry(
    p_user_id, p_session_id, p_fingerprint_hmac, p_browser, p_os,
    p_device_type, p_ip_address, p_location_label, p_asn, p_auth_method
  );
$$;
revoke all on function public.record_session_telemetry(uuid, uuid, text, text, text, text, inet, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_session_telemetry(uuid, uuid, text, text, text, text, inet, text, text, text)
  to service_role;

create or replace function security_internal.record_ai_run_stage_metric(
  p_owner_id uuid,
  p_profile_id text,
  p_ttft_ms integer,
  p_total_ms integer,
  p_tokens_per_sec integer,
  p_outcome text,
  p_failure_code text default null,
  p_total_micro_usd bigint default 0,
  p_stages jsonb default '[]'::jsonb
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
     or p_outcome not in ('verified', 'repaired', 'failed')
     or jsonb_typeof(coalesce(p_stages, '[]'::jsonb)) <> 'array'
     or octet_length(coalesce(p_stages, '[]'::jsonb)::text) > 4096 then
    return;
  end if;
  insert into course_ai.run_stage_metrics (
    owner_id, profile_id, ttft_ms, total_ms, tokens_per_sec,
    outcome, failure_code, total_micro_usd, stages
  ) values (
    p_owner_id,
    p_profile_id,
    greatest(0, coalesce(p_ttft_ms, 0)),
    greatest(0, coalesce(p_total_ms, 0)),
    greatest(0, coalesce(p_tokens_per_sec, 0)),
    p_outcome,
    left(nullif(btrim(coalesce(p_failure_code, '')), ''), 64),
    greatest(0, coalesce(p_total_micro_usd, 0)),
    coalesce(p_stages, '[]'::jsonb)
  );
end $$;
revoke all on function security_internal.record_ai_run_stage_metric(uuid, text, integer, integer, integer, text, text, bigint, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.record_ai_run_stage_metric(uuid, text, integer, integer, integer, text, text, bigint, jsonb)
  to service_role;

create or replace function public.record_ai_run_stage_metric(
  p_owner_id uuid,
  p_profile_id text,
  p_ttft_ms integer,
  p_total_ms integer,
  p_tokens_per_sec integer,
  p_outcome text,
  p_failure_code text default null,
  p_total_micro_usd bigint default 0,
  p_stages jsonb default '[]'::jsonb
) returns void
language sql
security invoker
set search_path = ''
as $$
  select security_internal.record_ai_run_stage_metric(
    p_owner_id, p_profile_id, p_ttft_ms, p_total_ms, p_tokens_per_sec,
    p_outcome, p_failure_code, p_total_micro_usd, p_stages
  );
$$;
revoke all on function public.record_ai_run_stage_metric(uuid, text, integer, integer, integer, text, text, bigint, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_ai_run_stage_metric(uuid, text, integer, integer, integer, text, text, bigint, jsonb)
  to service_role;

create or replace function security_internal.record_ai_safety_event(
  p_event_kind text,
  p_route_template text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_route text := btrim(coalesce(p_route_template, ''));
begin
  if p_event_kind is null
     or p_event_kind not in ('rate_limit_429', 'role_spoof_blocked', 'sensitive_topic_blocked') then
    return;
  end if;
  if v_route not in (
    '/api/assistant/ask',
    '/api/assistant/preferences',
    '/api/assistant/proposals',
    '/api/feedback',
    '/api/auth/session-telemetry'
  ) then
    return;
  end if;
  insert into course_ai.safety_events (event_kind, route_template)
  values (p_event_kind, v_route);
end $$;
revoke all on function security_internal.record_ai_safety_event(text, text)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.record_ai_safety_event(text, text)
  to service_role;

create or replace function public.record_ai_safety_event(
  p_event_kind text,
  p_route_template text
) returns void
language sql
security invoker
set search_path = ''
as $$
  select security_internal.record_ai_safety_event(p_event_kind, p_route_template);
$$;
revoke all on function public.record_ai_safety_event(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_ai_safety_event(text, text)
  to service_role;

-- Bounded batched retention pruning (invoked by daily Vercel Cron via service_role wrapper)
create or replace function security_internal.prune_expired_telemetry(
  p_batch_size integer default 5000,
  p_max_batches integer default 20
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(100, least(coalesce(p_batch_size, 5000), 10000));
  v_max_batches integer := greatest(1, least(coalesce(p_max_batches, 20), 50));
  v_batch integer;
  v_rows integer;
  v_sessions integer := 0;
  v_metrics integer := 0;
  v_safety integer := 0;
  v_heartbeats integer := 0;
  v_job_metrics integer := 0;
  v_staged integer := 0;
  v_proposals integer := 0;
  v_has_more boolean := false;
begin
  -- 1. Session metadata (> 30 days)
  for v_batch in 1..v_max_batches loop
    with doomed as (
      select ctid from security_internal.session_metadata
       where last_seen_at < now() - interval '30 days'
       limit v_limit
    )
    delete from security_internal.session_metadata t
     using doomed d
     where t.ctid = d.ctid;
    get diagnostics v_rows = row_count;
    v_sessions := v_sessions + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  -- 2. AI run stage metrics (> 30 days)
  for v_batch in 1..v_max_batches loop
    with doomed as (
      select ctid from course_ai.run_stage_metrics
       where created_at < now() - interval '30 days'
       limit v_limit
    )
    delete from course_ai.run_stage_metrics t
     using doomed d
     where t.ctid = d.ctid;
    get diagnostics v_rows = row_count;
    v_metrics := v_metrics + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  -- 3. Safety events (> 30 days)
  for v_batch in 1..v_max_batches loop
    with doomed as (
      select ctid from course_ai.safety_events
       where created_at < now() - interval '30 days'
       limit v_limit
    )
    delete from course_ai.safety_events t
     using doomed d
     where t.ctid = d.ctid;
    get diagnostics v_rows = row_count;
    v_safety := v_safety + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  -- 4. Stale worker heartbeats (> 7 days)
  for v_batch in 1..v_max_batches loop
    with doomed as (
      select ctid from document_internal.worker_heartbeats
       where last_heartbeat_at < now() - interval '7 days'
       limit v_limit
    )
    delete from document_internal.worker_heartbeats t
     using doomed d
     where t.ctid = d.ctid;
    get diagnostics v_rows = row_count;
    v_heartbeats := v_heartbeats + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  -- 5. Historical index job metrics (> 30 days)
  for v_batch in 1..v_max_batches loop
    with doomed as (
      select ctid from document_internal.index_job_metrics
       where created_at < now() - interval '30 days'
       limit v_limit
    )
    delete from document_internal.index_job_metrics t
     using doomed d
     where t.ctid = d.ctid;
    get diagnostics v_rows = row_count;
    v_job_metrics := v_job_metrics + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  -- 6. Orphaned staged PDF batches (> 24 hours, dynamic EXECUTE for forward table safety)
  if to_regclass('document_internal.staged_pdf_batches') is not null then
    for v_batch in 1..v_max_batches loop
      execute
        'with doomed as (select ctid from document_internal.staged_pdf_batches where created_at < now() - interval ''24 hours'' limit $1)
         delete from document_internal.staged_pdf_batches t using doomed d where t.ctid = d.ctid'
        using v_limit;
      get diagnostics v_rows = row_count;
      v_staged := v_staged + v_rows;
      exit when v_rows < v_limit;
      if v_batch = v_max_batches then v_has_more := true; end if;
    end loop;
  end if;

  -- 7. Expire overdue pending AI action proposals without racing confirm_ai_action_proposal
  for v_batch in 1..v_max_batches loop
    with batch as (
      select id from public.ai_action_proposals
       where status = 'pending' and expires_at < now()
       order by expires_at
       limit v_limit
       for update skip locked
    )
    update public.ai_action_proposals p
       set status = 'expired'
      from batch b
     where p.id = b.id
       and p.status = 'pending';
    get diagnostics v_rows = row_count;
    v_proposals := v_proposals + v_rows;
    exit when v_rows < v_limit;
    if v_batch = v_max_batches then v_has_more := true; end if;
  end loop;

  return jsonb_build_object(
    'prunedSessions', v_sessions,
    'prunedRunMetrics', v_metrics,
    'prunedSafetyEvents', v_safety,
    'prunedHeartbeats', v_heartbeats,
    'prunedJobMetrics', v_job_metrics,
    'prunedStagedBatches', v_staged,
    'expiredProposals', v_proposals,
    'hasMore', v_has_more
  );
end $$;
revoke all on function security_internal.prune_expired_telemetry(integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.prune_expired_telemetry(integer, integer)
  to service_role;

create or replace function public.prune_expired_telemetry(
  p_batch_size integer default 5000,
  p_max_batches integer default 20
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select security_internal.prune_expired_telemetry(p_batch_size, p_max_batches);
$$;
revoke all on function public.prune_expired_telemetry(integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.prune_expired_telemetry(integer, integer)
  to service_role;
