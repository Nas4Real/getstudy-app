-- PR B2b: Atomic Revision Invalidation (for maxRepairs = 1) & Server-Authoritative Crop Digest Binding.
--
-- Security & Architecture Invariants:
--   1. Zero new tables (`course_ai` RLS-forced table count remains 50).
--   2. Public wrappers are strictly `SECURITY INVOKER` with hoisted timeouts (passing course_ai.test.sql pgTAP).
--   3. Inner `course_ai.v83_*` functions are `SECURITY DEFINER`, revoked from public/anon/authenticated,
--      and granted strictly to `service_role`.
--   4. `course_ai.v83_invalidate_answer_revision` locks `course_ai.v83_runs FOR UPDATE`, rejects
--      published/cancelled/terminal runs, `max_repairs < 1`, and `revision_number <> 1`, atomically
--      sets `invalidated_at`, and appends `v83_run_events`.
--   5. `course_ai.v83_set_manifest_crop_digests` requires `student_visible_state = 'queued'`,
--      `cancel_requested_at is null`, non-empty live-authorized `source_documents`, `<= 8` lowercase
--      64-hex SHA-256 digests, and write-once/idempotent binding (never accepts arbitrary client hashes).

create or replace function course_ai.v83_invalidate_answer_revision(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_id uuid,
  p_reason_code text default 'superseded_by_repair'
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_rev course_ai.v83_answer_revisions;
  v_reason text := left(coalesce(nullif(btrim(p_reason_code), ''), 'superseded_by_repair'), 120);
begin
  if p_run_id is null or p_owner_id is null or p_revision_id is null then
    return jsonb_build_object('invalidated', false, 'error', 'invalid_request');
  end if;

  -- Lock parent run first (canonical lock order matching v83_publish_run & v83_cancel_student_run).
  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id
     and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('invalidated', false, 'error', 'run_not_found');
  end if;

  if v_run.student_visible_state = 'published' or v_run.published_revision_id = p_revision_id then
    return jsonb_build_object('invalidated', false, 'error', 'cannot_invalidate_published_revision');
  end if;
  if v_run.cancel_requested_at is not null or v_run.student_visible_state = 'cancelled' then
    return jsonb_build_object('invalidated', false, 'error', 'run_cancelled');
  end if;
  if v_run.student_visible_state in ('failed', 'expired') then
    return jsonb_build_object('invalidated', false, 'error', 'run_already_terminal');
  end if;
  if v_run.max_repairs < 1 then
    return jsonb_build_object('invalidated', false, 'error', 'repairs_not_enabled');
  end if;

  select * into v_rev
    from course_ai.v83_answer_revisions
   where revision_id = p_revision_id
     and run_id = p_run_id
     and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('invalidated', false, 'error', 'revision_not_found');
  end if;

  if v_rev.revision_number <> 1 then
    return jsonb_build_object('invalidated', false, 'error', 'only_revision_1_invalidatable');
  end if;

  if v_rev.invalidated_at is not null then
    return jsonb_build_object(
      'invalidated', true,
      'idempotent', true,
      'revisionId', p_revision_id,
      'invalidatedAt', v_rev.invalidated_at
    );
  end if;

  update course_ai.v83_answer_revisions
     set invalidated_at = v_now
   where revision_id = p_revision_id;

  update course_ai.v83_runs
     set student_visible_state = 'solving',
         updated_at = v_now
   where run_id = p_run_id;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'revision_invalidated', 'repair_solver', v_reason, v_now);

  return jsonb_build_object(
    'invalidated', true,
    'idempotent', false,
    'revisionId', p_revision_id,
    'invalidatedAt', v_now
  );
end;
$$;

revoke all on function course_ai.v83_invalidate_answer_revision(uuid, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_invalidate_answer_revision(uuid, uuid, uuid, text)
  to service_role;

create or replace function course_ai.v83_set_manifest_crop_digests(
  p_run_id uuid,
  p_owner_id uuid,
  p_authorized_crop_digests jsonb
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_manifest course_ai.v83_input_manifests;
  v_elem jsonb;
  v_digest text;
  v_clean jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
begin
  if p_run_id is null or p_owner_id is null
     or p_authorized_crop_digests is null
     or jsonb_typeof(p_authorized_crop_digests) <> 'array'
     or jsonb_array_length(p_authorized_crop_digests) > 8
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  for v_elem in select * from jsonb_array_elements(p_authorized_crop_digests) loop
    if jsonb_typeof(v_elem) <> 'string' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    v_digest := v_elem #>> '{}';
    if v_digest is null or v_digest !~ '^[0-9a-f]{64}$' then
      return jsonb_build_object('ok', false, 'error', 'invalid_request');
    end if;
    if not (v_digest = any(v_seen)) then
      v_seen := array_append(v_seen, v_digest);
      v_clean := v_clean || jsonb_build_array(v_digest);
    end if;
  end loop;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id
     and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'run_not_found');
  end if;

  -- Manifest crop allowlist is strictly immutable once execution begins or cancellation is requested.
  if v_run.cancel_requested_at is not null or v_run.student_visible_state = 'cancelled' then
    return jsonb_build_object('ok', false, 'error', 'run_cancelled');
  end if;
  if v_run.student_visible_state <> 'queued' then
    return jsonb_build_object('ok', false, 'error', 'run_not_queued');
  end if;

  select * into v_manifest
    from course_ai.v83_input_manifests
   where run_id = p_run_id
     and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'manifest_not_found');
  end if;

  -- Write-once / idempotent binding
  if jsonb_array_length(v_manifest.authorized_crop_digests) > 0 then
    if v_manifest.authorized_crop_digests = v_clean then
      return jsonb_build_object('ok', true, 'idempotent', true, 'count', jsonb_array_length(v_clean));
    end if;
    return jsonb_build_object('ok', false, 'error', 'crops_already_bound');
  end if;

  -- Non-empty visual crop digests MUST be backed by non-empty live-authorized source documents!
  if jsonb_array_length(v_clean) > 0 then
    if jsonb_array_length(v_manifest.source_documents) = 0
       or not course_ai.v83_sources_currently_authorized(p_owner_id, v_manifest.source_documents, null)
    then
      return jsonb_build_object('ok', false, 'error', 'source_not_authorized');
    end if;
  end if;

  update course_ai.v83_input_manifests
     set authorized_crop_digests = v_clean
   where run_id = p_run_id
     and owner_id = p_owner_id;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'crops_bound', null, 'count_' || jsonb_array_length(v_clean)::text, v_now);

  return jsonb_build_object('ok', true, 'idempotent', false, 'count', jsonb_array_length(v_clean));
end;
$$;

revoke all on function course_ai.v83_set_manifest_crop_digests(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_set_manifest_crop_digests(uuid, uuid, jsonb)
  to service_role;

-- Public SECURITY INVOKER wrappers (matching course_ai.test.sql pgTAP invariant).
create or replace function public.course_ai_v83_invalidate_answer_revision(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_id uuid,
  p_reason_code text default 'superseded_by_repair'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.v83_invalidate_answer_revision(p_run_id, p_owner_id, p_revision_id, p_reason_code);
$$;

revoke all on function public.course_ai_v83_invalidate_answer_revision(uuid, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_invalidate_answer_revision(uuid, uuid, uuid, text)
  to service_role;

create or replace function public.course_ai_v83_set_manifest_crop_digests(
  p_run_id uuid,
  p_owner_id uuid,
  p_authorized_crop_digests jsonb
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.v83_set_manifest_crop_digests(p_run_id, p_owner_id, p_authorized_crop_digests);
$$;

revoke all on function public.course_ai_v83_set_manifest_crop_digests(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_set_manifest_crop_digests(uuid, uuid, jsonb)
  to service_role;
