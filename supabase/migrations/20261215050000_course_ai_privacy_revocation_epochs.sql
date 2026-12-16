-- Sprint 5 (T5.5 / F42, F62, F63): Privacy Revocation Epochs, Opaque Deletion
-- Tombstones, Authorization-Before-Idempotency Scoped Preferences, and Restore Replay.
--
-- Additive migration preserving all prior Sprint 1–4 tables, FORCE RLS, and kill switches.
-- Security invariants:
--   1. `owner_privacy_epoch` bumps synchronously on revoke, disable, or preference clear.
--   2. Authorization, `memory_enabled`, `privacy_epoch`, and `revoked_memory_events` are
--      evaluated BEFORE any idempotency/dedup lookup (zero existence oracles!).
--   3. Revoking a key physically deletes raw preference values and records only opaque
--      SHA-256 event tombstones + blocked source lineage (re-consent never re-extracts
--      previously revoked sources).
--   4. Pending async jobs / publications are fenced by `course_ai.can_publish_for_privacy_epoch`.
--   5. `disable_ai_memory_privacy()` and `revoke_ai_preference_key()` remain available even
--      under global/account AI kill switches so student privacy deletion is never blocked.

create table if not exists course_ai.owner_privacy_state (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  privacy_epoch bigint not null default 0 check (privacy_epoch >= 0),
  memory_enabled boolean not null default true,
  updated_at timestamptz not null default clock_timestamp()
);

create table if not exists course_ai.revoked_preference_keys (
  owner_id uuid not null references auth.users(id) on delete cascade,
  pref_key text not null check (char_length(btrim(pref_key)) between 1 and 64),
  revoked_at_epoch bigint not null check (revoked_at_epoch >= 1),
  revoked_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, pref_key)
);

create table if not exists course_ai.revoked_memory_sources (
  owner_id uuid not null references auth.users(id) on delete cascade,
  source_key_hash bytea not null check (octet_length(source_key_hash) = 32),
  revoked_at_epoch bigint not null check (revoked_at_epoch >= 1),
  revoked_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, source_key_hash)
);

-- Opaque event tombstones (SHA-256 of event key only; zero raw deleted preference values!)
create table if not exists course_ai.revoked_memory_events (
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_key_hash bytea not null check (octet_length(event_key_hash) = 32),
  revoked_at_epoch bigint not null check (revoked_at_epoch >= 1),
  revoked_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, event_key_hash)
);

create table if not exists course_ai.scoped_preferences (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_key_hash bytea not null check (octet_length(event_key_hash) = 32),
  payload_digest bytea not null check (octet_length(payload_digest) = 32),
  pref_key text not null check (char_length(btrim(pref_key)) between 1 and 64),
  pref_value text not null check (char_length(pref_value) between 1 and 500),
  source_key_hash bytea not null check (octet_length(source_key_hash) = 32),
  seq bigint not null check (seq >= 1),
  privacy_epoch bigint not null check (privacy_epoch >= 0),
  explicit_consent boolean not null default true,
  created_at timestamptz not null default clock_timestamp(),
  unique (owner_id, event_key_hash)
);

create index if not exists course_ai_scoped_prefs_owner_key_seq_idx
  on course_ai.scoped_preferences (owner_id, pref_key, seq desc);

create table if not exists course_ai.preference_key_watermarks (
  owner_id uuid not null references auth.users(id) on delete cascade,
  pref_key text not null check (char_length(btrim(pref_key)) between 1 and 64),
  max_seq bigint not null default 0 check (max_seq >= 0),
  primary key (owner_id, pref_key)
);

-- Strict FORCE ROW LEVEL SECURITY + zero direct access from any API role
alter table course_ai.owner_privacy_state enable row level security;
alter table course_ai.owner_privacy_state force row level security;
alter table course_ai.revoked_preference_keys enable row level security;
alter table course_ai.revoked_preference_keys force row level security;
alter table course_ai.revoked_memory_sources enable row level security;
alter table course_ai.revoked_memory_sources force row level security;
alter table course_ai.revoked_memory_events enable row level security;
alter table course_ai.revoked_memory_events force row level security;
alter table course_ai.scoped_preferences enable row level security;
alter table course_ai.scoped_preferences force row level security;
alter table course_ai.preference_key_watermarks enable row level security;
alter table course_ai.preference_key_watermarks force row level security;

revoke all on course_ai.owner_privacy_state,
  course_ai.revoked_preference_keys,
  course_ai.revoked_memory_sources,
  course_ai.revoked_memory_events,
  course_ai.scoped_preferences,
  course_ai.preference_key_watermarks
  from public, anon, authenticated, service_role;

-- Internal deterministic digest helpers
create or replace function course_ai.privacy_key_hash(p_raw text)
returns bytea
language sql
immutable
strict
set search_path = ''
as $$
  select sha256(convert_to(p_raw, 'UTF8'))
$$;

create or replace function course_ai.get_owner_privacy_epoch(p_owner uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_epoch bigint;
begin
  if p_owner is null then
    return null;
  end if;
  select privacy_epoch into v_epoch
    from course_ai.owner_privacy_state
   where owner_id = p_owner;
  return coalesce(v_epoch, 0);
end;
$$;

-- Publication & async job fence: returns true ONLY when memory/privacy is enabled and epoch matches!
create or replace function course_ai.can_publish_for_privacy_epoch(
  p_owner uuid,
  p_captured_epoch bigint
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state course_ai.owner_privacy_state;
begin
  if p_owner is null or p_captured_epoch is null or p_captured_epoch < 0 then
    return false;
  end if;
  select * into v_state
    from course_ai.owner_privacy_state
   where owner_id = p_owner;
  if not found then
    return p_captured_epoch = 0;
  end if;
  return v_state.memory_enabled and v_state.privacy_epoch = p_captured_epoch;
end;
$$;

-- Synchronous epoch bump when student clears `public.ai_tutor_preferences`
-- (keeps `clear_ai_tutor_preferences()` SECURITY INVOKER while enforcing epoch monotonicity!)
create or replace function course_ai.bump_privacy_epoch_on_pref_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_setting('course_ai.suppress_pref_delete_epoch_bump', true) = '1' then
    return null;
  end if;
  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (old.owner_id, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp();
  return null;
end;
$$;

drop trigger if exists trg_ai_tutor_preferences_bump_privacy_epoch on public.ai_tutor_preferences;
create trigger trg_ai_tutor_preferences_bump_privacy_epoch
  after delete on public.ai_tutor_preferences
  for each row execute function course_ai.bump_privacy_epoch_on_pref_delete();

-- Restore reconciliation guard for privacy tombstones (offline operator drill only):
-- Purges any resurrected `scoped_preferences` rows whose event, source, or revoked key
-- contradicts recorded privacy tombstones or owner privacy_epoch.
create or replace function course_ai.reconcile_privacy_tombstones()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- 1. Purge any resurrected scoped preference referencing a revoked event tombstone
  delete from course_ai.scoped_preferences sp
   where exists (
     select 1 from course_ai.revoked_memory_events rme
      where rme.owner_id = sp.owner_id
        and rme.event_key_hash = sp.event_key_hash
   );

  -- 2. Purge any resurrected scoped preference originating from a revoked source lineage
  delete from course_ai.scoped_preferences sp
   where exists (
     select 1 from course_ai.revoked_memory_sources rms
      where rms.owner_id = sp.owner_id
        and rms.source_key_hash = sp.source_key_hash
   );

  -- 3. Purge any resurrected scoped preference for disabled accounts or older revoked epochs
  delete from course_ai.scoped_preferences sp
   where exists (
     select 1 from course_ai.owner_privacy_state ops
      where ops.owner_id = sp.owner_id
        and not ops.memory_enabled
   );

  delete from course_ai.scoped_preferences sp
   where exists (
     select 1 from course_ai.revoked_preference_keys rpk
      where rpk.owner_id = sp.owner_id
        and rpk.pref_key = sp.pref_key
        and sp.privacy_epoch < rpk.revoked_at_epoch
   );

  -- 4. Purge resurrected ai_tutor_preferences rows for accounts whose memory is disabled
  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
  delete from public.ai_tutor_preferences tp
   where exists (
     select 1 from course_ai.owner_privacy_state ops
      where ops.owner_id = tp.owner_id
        and not ops.memory_enabled
   );

  return not exists (
    select 1 from course_ai.scoped_preferences sp
     where exists (
       select 1 from course_ai.revoked_memory_events rme
        where rme.owner_id = sp.owner_id and rme.event_key_hash = sp.event_key_hash
     )
        or exists (
       select 1 from course_ai.revoked_memory_sources rms
        where rms.owner_id = sp.owner_id and rms.source_key_hash = sp.source_key_hash
     )
        or exists (
       select 1 from course_ai.owner_privacy_state ops
        where ops.owner_id = sp.owner_id and not ops.memory_enabled
     )
  );
end;
$$;

revoke all on function course_ai.privacy_key_hash(text),
  course_ai.get_owner_privacy_epoch(uuid),
  course_ai.can_publish_for_privacy_epoch(uuid, bigint),
  course_ai.bump_privacy_epoch_on_pref_delete(),
  course_ai.reconcile_privacy_tombstones()
  from public, anon, authenticated, service_role;

-- ============================================================================
-- Authenticated Student Privacy & Scoped Preference RPCs
-- ============================================================================

create or replace function public.get_ai_privacy_state()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_state course_ai.owner_privacy_state;
begin
  if v_uid is null then
    return null;
  end if;
  select * into v_state
    from course_ai.owner_privacy_state
   where owner_id = v_uid;
  if not found then
    return jsonb_build_object('privacyEpoch', 0, 'memoryEnabled', true);
  end if;
  return jsonb_build_object(
    'privacyEpoch', v_state.privacy_epoch,
    'memoryEnabled', v_state.memory_enabled
  );
end;
$$;

-- Write a scoped preference with AUTHORIZATION & EPOCH checked STRICTLY BEFORE idempotency!
-- Eliminates cross-owner existence oracles and post-revocation retry resurrection.
create or replace function public.write_scoped_ai_preference(
  p_event_key text,
  p_pref_key text,
  p_pref_value text,
  p_seq bigint,
  p_expected_epoch bigint,
  p_source_key text,
  p_explicit_fresh boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_block text;
  v_state course_ai.owner_privacy_state;
  v_event_hash bytea;
  v_source_hash bytea;
  v_payload_digest bytea;
  v_existing course_ai.scoped_preferences;
  v_max_seq bigint;
begin
  -- 1. Live session & owner authentication FIRST (before any idempotency lookup -> zero existence oracle!)
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  -- 1b. Enforce DB-level AI kill switches (global_ai_disabled / account_ai_paused) BEFORE idempotency lookup
  v_block := course_ai.is_ai_action_blocked(v_uid);
  if v_block is not null then
    return jsonb_build_object('status', 'denied', 'error', v_block);
  end if;

  if p_event_key is null or char_length(btrim(p_event_key)) not between 1 and 128
     or p_pref_key is null or char_length(btrim(p_pref_key)) not between 1 and 64
     or p_pref_value is null or char_length(p_pref_value) not between 1 and 500
     or p_source_key is null or char_length(btrim(p_source_key)) not between 1 and 128
     or p_seq is null or p_seq < 1
     or p_expected_epoch is null or p_expected_epoch < 0 then
    return jsonb_build_object('status', 'denied', 'error', 'invalid_request');
  end if;

  -- Serialize per-owner privacy mutations safely
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled)
  values (v_uid, 0, true)
  on conflict (owner_id) do nothing;

  select * into v_state
    from course_ai.owner_privacy_state
   where owner_id = v_uid
     for update;

  -- 2. Check memory_enabled & privacy_epoch BEFORE idempotency lookup!
  if not v_state.memory_enabled then
    return jsonb_build_object('status', 'denied', 'error', 'memory_disabled');
  end if;
  if p_expected_epoch <> v_state.privacy_epoch then
    return jsonb_build_object('status', 'denied', 'error', 'privacy_epoch_mismatch', 'currentEpoch', v_state.privacy_epoch);
  end if;

  v_event_hash := course_ai.privacy_key_hash(btrim(p_event_key));
  v_source_hash := course_ai.privacy_key_hash(btrim(p_source_key));

  -- 3. Revoked event tombstone check BEFORE idempotency lookup!
  if exists (
    select 1 from course_ai.revoked_memory_events
     where owner_id = v_uid and event_key_hash = v_event_hash
  ) then
    return jsonb_build_object('status', 'denied', 'error', 'event_revoked');
  end if;

  -- 4. Revoked source lineage check (blocked even after fresh explicit re-consent!)
  if exists (
    select 1 from course_ai.revoked_memory_sources
     where owner_id = v_uid and source_key_hash = v_source_hash
  ) then
    return jsonb_build_object('status', 'denied', 'error', 'source_revoked');
  end if;

  -- 5. Now safe to perform owner-scoped idempotency / collision check
  v_payload_digest := sha256(
    convert_to(
      jsonb_build_array(btrim(p_pref_key), p_pref_value, p_seq, p_expected_epoch, btrim(p_source_key), coalesce(p_explicit_fresh, false))::text,
      'UTF8'
    )
  );

  select * into v_existing
    from course_ai.scoped_preferences
   where owner_id = v_uid and event_key_hash = v_event_hash;
  if found then
    if v_existing.payload_digest = v_payload_digest then
      return jsonb_build_object('status', 'duplicate', 'privacyEpoch', v_state.privacy_epoch);
    end if;
    return jsonb_build_object('status', 'collision', 'error', 'idempotency_payload_mismatch');
  end if;

  -- 6. Revoked preference key requires explicit_fresh = true to re-consent (validate BEFORE mutating!)
  if exists (
    select 1 from course_ai.revoked_preference_keys
     where owner_id = v_uid and pref_key = btrim(p_pref_key)
  ) and coalesce(p_explicit_fresh, false) is not true then
    return jsonb_build_object('status', 'denied', 'error', 'key_revoked_reconsent_required');
  end if;

  -- 7. Monotonic per-key sequence guard across live rows AND revoked watermarks (late older event -> stale)
  --    Evaluated strictly BEFORE deleting from revoked_preference_keys so stale writes never strip revocations!
  select greatest(
    coalesce((select max(seq) from course_ai.scoped_preferences where owner_id = v_uid and pref_key = btrim(p_pref_key)), 0),
    coalesce((select max_seq from course_ai.preference_key_watermarks where owner_id = v_uid and pref_key = btrim(p_pref_key)), 0)
  ) into v_max_seq;
  if p_seq <= v_max_seq then
    return jsonb_build_object('status', 'stale', 'latestSeq', v_max_seq);
  end if;

  -- 8. All validation gates passed -> clear revocation key (if explicit fresh re-consent) & insert atomically
  if coalesce(p_explicit_fresh, false) is true then
    delete from course_ai.revoked_preference_keys
     where owner_id = v_uid and pref_key = btrim(p_pref_key);
  end if;

  insert into course_ai.scoped_preferences (
    owner_id, event_key_hash, payload_digest, pref_key, pref_value,
    source_key_hash, seq, privacy_epoch, explicit_consent
  )
  values (
    v_uid, v_event_hash, v_payload_digest, btrim(p_pref_key), p_pref_value,
    v_source_hash, p_seq, v_state.privacy_epoch, coalesce(p_explicit_fresh, false)
  );

  insert into course_ai.preference_key_watermarks (owner_id, pref_key, max_seq)
  values (v_uid, btrim(p_pref_key), p_seq)
  on conflict (owner_id, pref_key) do update set
    max_seq = greatest(course_ai.preference_key_watermarks.max_seq, excluded.max_seq);

  return jsonb_build_object(
    'status', 'committed',
    'privacyEpoch', v_state.privacy_epoch,
    'prefKey', btrim(p_pref_key),
    'seq', p_seq
  );
end;
$$;

-- Revoke a preference key atomically: bumps privacy_epoch, records opaque tombstones for ALL
-- prior events and source lineages for that key, and physically deletes raw stored preference rows.
-- Always allowed for live owner even under AI kill switches!
create or replace function public.revoke_ai_preference_key(
  p_pref_key text,
  p_source_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
  v_deleted integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;
  if p_pref_key is null or char_length(btrim(p_pref_key)) not between 1 and 64 then
    return jsonb_build_object('status', 'denied', 'error', 'invalid_request');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, true, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  -- Record opaque tombstones for ALL prior events & source lineages belonging to this key BEFORE physical delete
  insert into course_ai.revoked_memory_events (owner_id, event_key_hash, revoked_at_epoch)
  select v_uid, sp.event_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid and sp.pref_key = btrim(p_pref_key)
  on conflict (owner_id, event_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select distinct v_uid, sp.source_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid and sp.pref_key = btrim(p_pref_key)
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  if p_source_key is not null and char_length(btrim(p_source_key)) between 1 and 128 then
    insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
    values (v_uid, course_ai.privacy_key_hash(btrim(p_source_key)), v_next_epoch)
    on conflict (owner_id, source_key_hash) do update set
      revoked_at_epoch = excluded.revoked_at_epoch,
      revoked_at = clock_timestamp();
  end if;

  insert into course_ai.revoked_preference_keys (owner_id, pref_key, revoked_at_epoch)
  values (v_uid, btrim(p_pref_key), v_next_epoch)
  on conflict (owner_id, pref_key) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  -- Physically purge ALL raw stored rows for this key (zero raw value remnants!)
  delete from course_ai.scoped_preferences
   where owner_id = v_uid and pref_key = btrim(p_pref_key);
  get diagnostics v_deleted = row_count;

  return jsonb_build_object(
    'status', 'revoked',
    'privacyEpoch', v_next_epoch,
    'purgedRows', v_deleted
  );
end;
$$;

-- Disable all AI memory for the live owner: bumps privacy_epoch, marks memory_enabled=false,
-- tombstones all prior events/sources, and physically deletes scoped & tutor preferences.
create or replace function public.disable_ai_memory_privacy()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_next_epoch bigint;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'denied', 'error', 'unauthenticated');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 551));

  insert into course_ai.owner_privacy_state (owner_id, privacy_epoch, memory_enabled, updated_at)
  values (v_uid, 1, false, clock_timestamp())
  on conflict (owner_id) do update set
    privacy_epoch = course_ai.owner_privacy_state.privacy_epoch + 1,
    memory_enabled = false,
    updated_at = clock_timestamp()
  returning privacy_epoch into v_next_epoch;

  insert into course_ai.revoked_memory_events (owner_id, event_key_hash, revoked_at_epoch)
  select v_uid, sp.event_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, event_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  insert into course_ai.revoked_memory_sources (owner_id, source_key_hash, revoked_at_epoch)
  select distinct v_uid, sp.source_key_hash, v_next_epoch
    from course_ai.scoped_preferences sp
   where sp.owner_id = v_uid
  on conflict (owner_id, source_key_hash) do update set
    revoked_at_epoch = excluded.revoked_at_epoch,
    revoked_at = clock_timestamp();

  perform set_config('course_ai.suppress_pref_delete_epoch_bump', '1', true);
  delete from course_ai.scoped_preferences where owner_id = v_uid;
  delete from public.ai_tutor_preferences where owner_id = v_uid;

  return jsonb_build_object(
    'status', 'disabled',
    'privacyEpoch', v_next_epoch,
    'memoryEnabled', false
  );
end;
$$;

revoke all on function public.get_ai_privacy_state(),
  public.write_scoped_ai_preference(text, text, text, bigint, bigint, text, boolean),
  public.revoke_ai_preference_key(text, text),
  public.disable_ai_memory_privacy()
  from public, anon, service_role;

grant execute on function public.get_ai_privacy_state(),
  public.write_scoped_ai_preference(text, text, text, bigint, bigint, text, boolean),
  public.revoke_ai_preference_key(text, text),
  public.disable_ai_memory_privacy()
  to authenticated;
