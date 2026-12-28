-- PR B2a: Basic Durable Verified STEM Runs Schema, Atomic Cancel-vs-Publish,
-- Live Source-Authorization Revalidation on Every Read, Multi-Device Recovery,
-- GDPR Export, and 30-Day Scheduled Retention.
--
-- Security & Architecture Invariants:
--   1. All 7 new private tables live in `course_ai`, enable + FORCE ROW LEVEL SECURITY,
--      revoke ALL privileges from `public, anon, authenticated, service_role`, and
--      cascade cleanly on `auth.users(id)` deletion.
--   2. Explicit separation of `student_visible_state` vs `financial_state`.
--   3. Unique `(owner_id, idempotency_key)` with strict `payload_sha256` mismatch rejection
--      for cross-tab / cross-device run recovery without duplicate paid spend.
--   4. Atomic cancel vs. publish ordering under `course_ai.v83_runs FOR UPDATE`.
--   5. Mandatory live source-authorization revalidation (`course_ai.v83_sources_currently_authorized`)
--      on EVERY future read (`get_run`, `list_conversation_runs`, `account_export`, and `publish_run`):
--      if any source document was deleted, replaced, or revoked, blocks/evidence are redacted.
--   6. Production V8.3 remains strictly disabled (`v83_deployment_controls.production.v83_enabled = false`).

-- ============================================================================
-- 1. Seven RLS-forced durable V8.3 tables
-- ============================================================================

create table if not exists course_ai.v83_runs (
  run_id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  conversation_id text not null check (
    conversation_id ~ '^[A-Za-z0-9._:-]{1,128}$'
  ),
  environment text not null check (environment in ('local', 'staging', 'production')),
  idempotency_key text not null check (
    length(btrim(idempotency_key)) between 8 and 128
    and idempotency_key = btrim(idempotency_key)
  ),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  student_visible_state text not null default 'queued' check (
    student_visible_state in ('queued', 'solving', 'checking', 'critiquing', 'published', 'cancelled', 'failed', 'expired')
  ),
  financial_state text not null default 'idle' check (
    financial_state in ('idle', 'reserved', 'settled', 'uncertain_quarantined', 'released')
  ),
  verification_label text check (
    verification_label is null
    or verification_label in (
      'independently_checked',
      'partially_checked',
      'course_grounded_answer',
      'verification_inconclusive'
    )
  ),
  published_revision_id uuid,
  max_repairs integer not null default 0 check (max_repairs between 0 and 1),
  deployment_epoch integer not null default 1 check (deployment_epoch >= 1),
  deadline_utc timestamptz not null,
  cancel_requested_at timestamptz,
  cancel_reason text check (
    cancel_reason is null or length(btrim(cancel_reason)) between 1 and 200
  ),
  terminal_reason text check (
    terminal_reason is null or length(btrim(terminal_reason)) between 1 and 120
  ),
  published_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (owner_id, idempotency_key)
);

create index if not exists v83_runs_owner_conv_created_idx
  on course_ai.v83_runs (owner_id, conversation_id, created_at desc);

create index if not exists v83_runs_terminal_retention_idx
  on course_ai.v83_runs (completed_at)
  where student_visible_state in ('published', 'cancelled', 'failed', 'expired');

alter table course_ai.v83_runs enable row level security;
alter table course_ai.v83_runs force row level security;
revoke all on table course_ai.v83_runs from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_input_manifests (
  run_id uuid primary key references course_ai.v83_runs(run_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  question_text text not null check (length(btrim(question_text)) between 1 and 4000),
  question_digest text not null check (question_digest ~ '^[0-9a-f]{64}$'),
  source_documents jsonb not null default '[]'::jsonb check (jsonb_typeof(source_documents) = 'array'),
  required_obligations jsonb not null default '[]'::jsonb check (jsonb_typeof(required_obligations) = 'array'),
  authorized_crop_digests jsonb not null default '[]'::jsonb check (jsonb_typeof(authorized_crop_digests) = 'array'),
  evidence_excerpts jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_excerpts) = 'array'),
  representation_digest text not null check (length(btrim(representation_digest)) between 1 and 128),
  assumption_revision text not null check (length(btrim(assumption_revision)) between 1 and 128),
  memory_epoch text not null check (length(btrim(memory_epoch)) between 1 and 64),
  policy_epoch text not null check (length(btrim(policy_epoch)) between 1 and 64),
  permission_epoch text not null check (length(btrim(permission_epoch)) between 1 and 64),
  lease_epoch text not null check (length(btrim(lease_epoch)) between 1 and 64),
  created_at timestamptz not null default clock_timestamp()
);

alter table course_ai.v83_input_manifests enable row level security;
alter table course_ai.v83_input_manifests force row level security;
revoke all on table course_ai.v83_input_manifests from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_workflow_bindings (
  run_id uuid primary key references course_ai.v83_runs(run_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  workflow_run_id text check (
    workflow_run_id is null
    or (length(btrim(workflow_run_id)) between 1 and 160 and workflow_run_id = btrim(workflow_run_id))
  ),
  worker_claim_token uuid,
  lease_expires_at timestamptz,
  target_region text not null default 'cdg1' check (target_region in ('cdg1')),
  experimental_retention integer not null default 0 check (experimental_retention = 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

create unique index if not exists v83_workflow_bindings_wf_id_uidx
  on course_ai.v83_workflow_bindings (workflow_run_id)
  where workflow_run_id is not null;

alter table course_ai.v83_workflow_bindings enable row level security;
alter table course_ai.v83_workflow_bindings force row level security;
revoke all on table course_ai.v83_workflow_bindings from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_stage_checkpoints (
  checkpoint_id uuid primary key default gen_random_uuid(),
  run_id uuid not null references course_ai.v83_runs(run_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  stage_name text not null check (
    stage_name in ('solver', 'scientific_checks', 'critic', 'publish', 'repair_solver', 'repair_critic')
  ),
  repair_gen integer not null default 0 check (repair_gen between 0 and 1),
  stage_status text not null check (
    stage_status in ('started', 'completed', 'failed', 'blocked', 'uncertain_quarantined', 'skipped')
  ),
  reason_code text check (reason_code is null or length(btrim(reason_code)) between 1 and 120),
  checkpoint_json jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (run_id, stage_name, repair_gen)
);

alter table course_ai.v83_stage_checkpoints enable row level security;
alter table course_ai.v83_stage_checkpoints force row level security;
revoke all on table course_ai.v83_stage_checkpoints from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_answer_revisions (
  revision_id uuid primary key default gen_random_uuid(),
  run_id uuid not null references course_ai.v83_runs(run_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  revision_number integer not null check (revision_number between 1 and 2),
  solver_endpoint_id text not null check (length(btrim(solver_endpoint_id)) between 1 and 128),
  solver_model_family text not null check (length(btrim(solver_model_family)) between 1 and 128),
  answer_digest text not null check (answer_digest ~ '^[0-9a-f]{64}$'),
  blocks_json jsonb not null check (jsonb_typeof(blocks_json) = 'array'),
  block_digests_json jsonb not null check (jsonb_typeof(block_digests_json) = 'object'),
  invalidated_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (run_id, revision_number)
);

alter table course_ai.v83_answer_revisions enable row level security;
alter table course_ai.v83_answer_revisions force row level security;
revoke all on table course_ai.v83_answer_revisions from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_check_receipts (
  receipt_row_id uuid primary key default gen_random_uuid(),
  run_id uuid not null references course_ai.v83_runs(run_id) on delete cascade,
  revision_id uuid not null references course_ai.v83_answer_revisions(revision_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  receipt_id text not null check (length(btrim(receipt_id)) between 1 and 160),
  role text not null check (role in ('V0', 'V1', 'V2', 'visual_fidelity', 'V3')),
  scope text not null check (
    scope in (
      'citation_quote',
      'arithmetic_v1',
      'domain_ic_v1',
      'semantic_coverage_v2',
      'visual_crop_fidelity',
      'independent_audit_v3'
    )
  ),
  checker_endpoint_id text not null check (length(btrim(checker_endpoint_id)) between 1 and 128),
  checker_model_family text not null check (length(btrim(checker_model_family)) between 1 and 128),
  checker_revision text not null check (length(btrim(checker_revision)) between 1 and 160),
  obligation_id text not null check (length(btrim(obligation_id)) between 1 and 128),
  block_id text not null check (length(btrim(block_id)) between 1 and 128),
  block_digest text not null check (block_digest ~ '^[0-9a-f]{64}$'),
  outcome text not null check (outcome in ('pass', 'fail', 'insufficient', 'inconclusive')),
  receipt_digest text check (receipt_digest is null or receipt_digest ~ '^[0-9a-f]{64}$'),
  residual_summary text check (residual_summary is null or length(residual_summary) <= 240),
  created_at timestamptz not null default clock_timestamp(),
  unique (run_id, revision_id, receipt_id)
);

alter table course_ai.v83_check_receipts enable row level security;
alter table course_ai.v83_check_receipts force row level security;
revoke all on table course_ai.v83_check_receipts from public, anon, authenticated, service_role;

create table if not exists course_ai.v83_run_events (
  event_id uuid primary key default gen_random_uuid(),
  run_id uuid not null references course_ai.v83_runs(run_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_kind text not null check (length(btrim(event_kind)) between 1 and 64),
  stage_name text check (stage_name is null or length(btrim(stage_name)) between 1 and 64),
  reason_code text check (reason_code is null or length(btrim(reason_code)) between 1 and 120),
  created_at timestamptz not null default clock_timestamp()
);

create index if not exists v83_run_events_run_created_idx
  on course_ai.v83_run_events (run_id, created_at asc);

alter table course_ai.v83_run_events enable row level security;
alter table course_ai.v83_run_events force row level security;
revoke all on table course_ai.v83_run_events from public, anon, authenticated, service_role;

-- ============================================================================
-- 2. Live source-authorization revalidation helper (enforced on EVERY read & publish)
-- ============================================================================

create or replace function course_ai.v83_sources_currently_authorized(
  p_owner_id uuid,
  p_source_documents jsonb,
  p_session_id uuid default null
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_elem jsonb;
  v_doc_id uuid;
  v_expected_version text;
  v_doc_owner uuid;
  v_storage_path text;
  v_object_id uuid;
  v_object_version text;
begin
  if p_owner_id is null then
    return false;
  end if;
  if p_source_documents is null or jsonb_typeof(p_source_documents) <> 'array' then
    return false;
  end if;
  if jsonb_array_length(p_source_documents) = 0 then
    return true;
  end if;

  for v_elem in select * from jsonb_array_elements(p_source_documents) loop
    if jsonb_typeof(v_elem) <> 'object' then
      return false;
    end if;
    begin
      v_doc_id := (v_elem->>'documentId')::uuid;
    exception when invalid_text_representation then
      return false;
    end;
    v_expected_version := nullif(btrim(coalesce(v_elem->>'sourceVersion', '')), '');
    if v_doc_id is null or v_expected_version is null then
      return false;
    end if;

    select d.owner_id, d.storage_path, o.id, o.version
      into v_doc_owner, v_storage_path, v_object_id, v_object_version
      from public.documents d
      join storage.objects o
        on o.bucket_id = 'study-documents'
       and o.name = d.storage_path
       and o.archived_at is null
       and o.is_delete_marker is false
     where d.id = v_doc_id;
    if not found or v_doc_owner <> p_owner_id then
      return false;
    end if;
    if v_object_version is null or btrim(v_object_version) = '' then
      return false;
    end if;
    if not course_ai.workspace_visible(v_storage_path) then
      return false;
    end if;

    if p_session_id is not null and not course_ai.evidence_allowed(v_doc_id, p_session_id) then
      return false;
    end if;

    -- Verify live source version still matches either course_ai.sources (bound to live storage object+version)
    -- or exact live storage object_id:version identity.
    if not (
      (v_object_id::text || ':' || v_object_version) = v_expected_version
      or exists (
        select 1
          from course_ai.sources s
         where s.owner_id = p_owner_id
           and s.document_id = v_doc_id
           and s.id::text = v_expected_version
           and s.object_id = v_object_id
           and s.object_version = v_object_version
      )
    ) then
      return false;
    end if;
  end loop;

  return true;
end;
$$;

revoke all on function course_ai.v83_sources_currently_authorized(uuid, jsonb, uuid)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 3. Service-role durable run creation / idempotent multi-device recovery RPC
-- ============================================================================

create or replace function course_ai.v83_create_or_recover_run(
  p_owner_id uuid,
  p_conversation_id text,
  p_environment text,
  p_idempotency_key text,
  p_payload_sha256 text,
  p_question_text text,
  p_question_digest text,
  p_source_documents jsonb,
  p_required_obligations jsonb,
  p_evidence_excerpts jsonb,
  p_representation_digest text,
  p_assumption_revision text,
  p_memory_epoch text,
  p_policy_epoch text,
  p_permission_epoch text,
  p_lease_epoch text,
  p_max_repairs integer default 0,
  p_deployment_epoch integer default 1,
  p_deadline_seconds integer default 180
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_deadline timestamptz;
  v_existing course_ai.v83_runs;
  v_existing_wf text;
  v_gate_err text;
  v_run_id uuid;
  v_bounded_deadline_sec integer := greatest(30, least(coalesce(p_deadline_seconds, 180), 600));
  v_bounded_repairs integer := greatest(0, least(coalesce(p_max_repairs, 0), 1));
begin
  if p_owner_id is null
     or p_conversation_id is null or p_conversation_id !~ '^[A-Za-z0-9._:-]{1,128}$'
     or p_environment not in ('local', 'staging', 'production')
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) not between 8 and 128
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[0-9a-f]{64}$'
     or p_question_text is null or length(btrim(p_question_text)) not between 1 and 4000
     or p_question_digest is null or p_question_digest !~ '^[0-9a-f]{64}$'
  then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Canonical lock order: auth.users FOR KEY SHARE -> per-(owner, idempotency_key) advisory lock
  -- so two concurrent tabs submitting the same idempotencyKey serialize cleanly with zero 23505.
  perform 1 from auth.users where id = p_owner_id for key share;
  if not found then
    return jsonb_build_object('error', 'owner_not_found');
  end if;

  perform pg_advisory_xact_lock(7151290, hashtext(p_owner_id::text || ':' || btrim(p_idempotency_key)));

  -- Check existing idempotency record first (multi-tab / cross-device safe recovery).
  select * into v_existing
    from course_ai.v83_runs
   where owner_id = p_owner_id
     and idempotency_key = btrim(p_idempotency_key)
   for update;

  if found then
    if v_existing.payload_sha256 <> p_payload_sha256 then
      return jsonb_build_object('error', 'idempotency_payload_mismatch');
    end if;
    select workflow_run_id into v_existing_wf
      from course_ai.v83_workflow_bindings
     where run_id = v_existing.run_id;
    return jsonb_build_object(
      'runId', v_existing.run_id,
      'conversationId', v_existing.conversation_id,
      'studentVisibleState', v_existing.student_visible_state,
      'financialState', v_existing.financial_state,
      'verificationLabel', v_existing.verification_label,
      'workflowRunId', v_existing_wf,
      'deadlineUtc', v_existing.deadline_utc,
      'deploymentEpoch', v_existing.deployment_epoch,
      'recovered', true
    );
  end if;

  v_deadline := v_now + make_interval(secs => v_bounded_deadline_sec);

  -- Enforce live deployment control, release posture, and kill switches before creating a run.
  v_gate_err := course_ai.v83_check_live_run_gate(
    p_environment,
    p_owner_id,
    greatest(1, coalesce(p_deployment_epoch, 1)),
    v_deadline,
    null
  );
  if v_gate_err is not null then
    return jsonb_build_object('error', v_gate_err);
  end if;

  -- Validate every attached source document is currently owned & authorized.
  if not course_ai.v83_sources_currently_authorized(p_owner_id, coalesce(p_source_documents, '[]'::jsonb), null) then
    return jsonb_build_object('error', 'source_not_authorized');
  end if;

  -- Fail closed BEFORE any INSERT if v83_workflow_outbox already holds a conflicting run_id
  -- for (owner_id, idempotency_key) so we never commit an orphaned v83_runs row.
  if exists (
    select 1
      from course_ai.v83_workflow_outbox
     where owner_id = p_owner_id
       and idempotency_key = btrim(p_idempotency_key)
  ) then
    return jsonb_build_object('error', 'idempotency_conflict');
  end if;

  insert into course_ai.v83_runs (
    owner_id,
    conversation_id,
    environment,
    idempotency_key,
    payload_sha256,
    student_visible_state,
    financial_state,
    max_repairs,
    deployment_epoch,
    deadline_utc,
    created_at,
    updated_at
  )
  values (
    p_owner_id,
    p_conversation_id,
    p_environment,
    btrim(p_idempotency_key),
    p_payload_sha256,
    'queued',
    'idle',
    v_bounded_repairs,
    greatest(1, coalesce(p_deployment_epoch, 1)),
    v_deadline,
    v_now,
    v_now
  )
  returning run_id into v_run_id;

  insert into course_ai.v83_input_manifests (
    run_id,
    owner_id,
    question_text,
    question_digest,
    source_documents,
    required_obligations,
    authorized_crop_digests,
    evidence_excerpts,
    representation_digest,
    assumption_revision,
    memory_epoch,
    policy_epoch,
    permission_epoch,
    lease_epoch,
    created_at
  )
  values (
    v_run_id,
    p_owner_id,
    btrim(p_question_text),
    p_question_digest,
    coalesce(p_source_documents, '[]'::jsonb),
    coalesce(p_required_obligations, '[]'::jsonb),
    '[]'::jsonb,
    coalesce(p_evidence_excerpts, '[]'::jsonb),
    coalesce(nullif(btrim(p_representation_digest), ''), 'v1'),
    coalesce(nullif(btrim(p_assumption_revision), ''), 'v1'),
    coalesce(nullif(btrim(p_memory_epoch), ''), '0'),
    coalesce(nullif(btrim(p_policy_epoch), ''), '0'),
    coalesce(nullif(btrim(p_permission_epoch), ''), '0'),
    coalesce(nullif(btrim(p_lease_epoch), ''), '0'),
    v_now
  );

  insert into course_ai.v83_workflow_bindings (
    run_id,
    owner_id,
    target_region,
    experimental_retention,
    created_at,
    updated_at
  )
  values (
    v_run_id,
    p_owner_id,
    'cdg1',
    0,
    v_now,
    v_now
  );

  -- Also mirror into v83_workflow_outbox with the exact same run_id so PR B0 stage claims work seamlessly!
  insert into course_ai.v83_workflow_outbox (
    run_id,
    owner_id,
    environment,
    idempotency_key,
    payload_sha256,
    deployment_epoch,
    outbox_state,
    deadline_utc,
    created_at,
    updated_at
  )
  values (
    v_run_id,
    p_owner_id,
    p_environment,
    btrim(p_idempotency_key),
    p_payload_sha256,
    greatest(1, coalesce(p_deployment_epoch, 1)),
    'pending_start',
    v_deadline,
    v_now,
    v_now
  );

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (v_run_id, p_owner_id, 'run_queued', null, 'created', v_now);

  return jsonb_build_object(
    'runId', v_run_id,
    'conversationId', p_conversation_id,
    'studentVisibleState', 'queued',
    'financialState', 'idle',
    'verificationLabel', null,
    'workflowRunId', null,
    'deadlineUtc', v_deadline,
    'deploymentEpoch', greatest(1, coalesce(p_deployment_epoch, 1)),
    'recovered', false
  );
end;
$$;

revoke all on function course_ai.v83_create_or_recover_run(
  uuid, text, text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text, text, text, text, integer, integer, integer
) from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_create_or_recover_run(
  uuid, text, text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text, text, text, text, integer, integer, integer
) to service_role;

-- ============================================================================
-- 4. Service-role worker orchestration RPCs (bind, load, revision, receipts, publish, terminal)
-- ============================================================================

create or replace function course_ai.v83_bind_run_workflow(
  p_run_id uuid,
  p_workflow_run_id text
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
  v_existing text;
begin
  if p_run_id is null or p_workflow_run_id is null or length(btrim(p_workflow_run_id)) not between 1 and 160 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select workflow_run_id into v_existing
    from course_ai.v83_workflow_bindings
   where run_id = p_run_id
   for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  if v_existing is not null then
    return jsonb_build_object('bound', true, 'idempotent', true, 'workflowRunId', v_existing);
  end if;

  update course_ai.v83_workflow_bindings
     set workflow_run_id = btrim(p_workflow_run_id),
         updated_at = v_now
   where run_id = p_run_id;

  update course_ai.v83_workflow_outbox
     set workflow_run_id = coalesce(workflow_run_id, btrim(p_workflow_run_id)),
         outbox_state = case when outbox_state = 'pending_start' then 'started' else outbox_state end,
         updated_at = v_now
   where run_id = p_run_id;

  return jsonb_build_object('bound', true, 'idempotent', false, 'workflowRunId', btrim(p_workflow_run_id));
end;
$$;

revoke all on function course_ai.v83_bind_run_workflow(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_bind_run_workflow(uuid, text)
  to service_role;

create or replace function course_ai.v83_load_run_for_worker(
  p_run_id uuid,
  p_deployment_epoch integer default 1
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
as $$
declare
  v_run course_ai.v83_runs;
  v_manifest course_ai.v83_input_manifests;
  v_gate_err text;
  v_sources_ok boolean;
  v_rev jsonb;
  v_receipts jsonb;
begin
  if p_run_id is null then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_run from course_ai.v83_runs where run_id = p_run_id;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  select * into v_manifest from course_ai.v83_input_manifests where run_id = p_run_id;
  if not found then
    return jsonb_build_object('error', 'manifest_not_found');
  end if;

  v_gate_err := course_ai.v83_check_live_run_gate(
    v_run.environment,
    v_run.owner_id,
    least(v_run.deployment_epoch, greatest(1, coalesce(p_deployment_epoch, v_run.deployment_epoch))),
    v_run.deadline_utc,
    v_run.cancel_requested_at
  );

  v_sources_ok := course_ai.v83_sources_currently_authorized(
    v_run.owner_id,
    v_manifest.source_documents,
    null
  );

  select jsonb_build_object(
           'revisionId', r.revision_id,
           'revisionNumber', r.revision_number,
           'solverEndpointId', r.solver_endpoint_id,
           'solverModelFamily', r.solver_model_family,
           'answerDigest', r.answer_digest,
           'blocks', r.blocks_json,
           'blockDigests', r.block_digests_json,
           'invalidatedAt', r.invalidated_at
         )
    into v_rev
    from course_ai.v83_answer_revisions r
   where r.run_id = p_run_id
     and r.invalidated_at is null
   order by r.revision_number desc
   limit 1;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'receiptId', c.receipt_id,
               'revisionId', c.revision_id,
               'role', c.role,
               'scope', c.scope,
               'checkerEndpointId', c.checker_endpoint_id,
               'checkerModelFamily', c.checker_model_family,
               'checkerRevision', c.checker_revision,
               'obligationId', c.obligation_id,
               'blockId', c.block_id,
               'blockDigest', c.block_digest,
               'outcome', c.outcome,
               'receiptDigest', c.receipt_digest,
               'residualSummary', c.residual_summary
             )
             order by c.created_at asc
           ),
           '[]'::jsonb
         )
    into v_receipts
    from course_ai.v83_check_receipts c
   where c.run_id = p_run_id;

  return jsonb_build_object(
    'runId', v_run.run_id,
    'ownerId', v_run.owner_id,
    'conversationId', v_run.conversation_id,
    'environment', v_run.environment,
    'studentVisibleState', v_run.student_visible_state,
    'financialState', v_run.financial_state,
    'maxRepairs', v_run.max_repairs,
    'deploymentEpoch', v_run.deployment_epoch,
    'deadlineUtc', v_run.deadline_utc,
    'cancelRequestedAt', v_run.cancel_requested_at,
    'gateBlockedReason', v_gate_err,
    'sourcesAuthorized', v_sources_ok,
    'manifest', case when v_gate_err is null and v_sources_ok then jsonb_build_object(
      'questionText', v_manifest.question_text,
      'questionDigest', v_manifest.question_digest,
      'sourceDocuments', v_manifest.source_documents,
      'requiredObligations', v_manifest.required_obligations,
      'authorizedCropDigests', v_manifest.authorized_crop_digests,
      'evidenceExcerpts', v_manifest.evidence_excerpts,
      'representationDigest', v_manifest.representation_digest,
      'assumptionRevision', v_manifest.assumption_revision,
      'memoryEpoch', v_manifest.memory_epoch,
      'policyEpoch', v_manifest.policy_epoch,
      'permissionEpoch', v_manifest.permission_epoch,
      'leaseEpoch', v_manifest.lease_epoch
    ) else null end,
    'latestRevision', v_rev,
    'receipts', v_receipts
  );
end;
$$;

revoke all on function course_ai.v83_load_run_for_worker(uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_load_run_for_worker(uuid, integer)
  to service_role;

create or replace function course_ai.v83_save_answer_revision(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_number integer,
  p_solver_endpoint_id text,
  p_solver_model_family text,
  p_answer_digest text,
  p_blocks_json jsonb,
  p_block_digests_json jsonb,
  p_financial_state text default 'settled'
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_rev_id uuid;
begin
  if p_run_id is null or p_owner_id is null
     or p_revision_number not between 1 and 2
     or p_answer_digest is null or p_answer_digest !~ '^[0-9a-f]{64}$'
     or p_blocks_json is null or jsonb_typeof(p_blocks_json) <> 'array'
     or p_block_digests_json is null or jsonb_typeof(p_block_digests_json) <> 'object'
     or p_financial_state not in ('idle', 'reserved', 'settled', 'uncertain_quarantined', 'released')
  then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  -- Financial state ALWAYS updates accurately even if cancel arrived mid-flight!
  update course_ai.v83_runs
     set financial_state = p_financial_state,
         student_visible_state = case
           when cancel_requested_at is not null or student_visible_state in ('cancelled', 'published')
             then student_visible_state
           else 'checking'
         end,
         updated_at = v_now
   where run_id = p_run_id;

  insert into course_ai.v83_answer_revisions (
    run_id,
    owner_id,
    revision_number,
    solver_endpoint_id,
    solver_model_family,
    answer_digest,
    blocks_json,
    block_digests_json,
    created_at
  )
  values (
    p_run_id,
    p_owner_id,
    p_revision_number,
    btrim(p_solver_endpoint_id),
    btrim(p_solver_model_family),
    p_answer_digest,
    p_blocks_json,
    p_block_digests_json,
    v_now
  )
  on conflict (run_id, revision_number) do update
    set revision_number = course_ai.v83_answer_revisions.revision_number
  returning revision_id into v_rev_id;

  insert into course_ai.v83_stage_checkpoints (
    run_id, owner_id, stage_name, repair_gen, stage_status, reason_code, checkpoint_json, created_at, updated_at
  )
  values (
    p_run_id,
    p_owner_id,
    case when p_revision_number = 1 then 'solver' else 'repair_solver' end,
    p_revision_number - 1,
    'completed',
    'revision_saved',
    jsonb_build_object('revisionId', v_rev_id, 'answerDigest', p_answer_digest),
    v_now,
    v_now
  )
  on conflict (run_id, stage_name, repair_gen) do update
    set stage_status = excluded.stage_status,
        reason_code = excluded.reason_code,
        checkpoint_json = excluded.checkpoint_json,
        updated_at = v_now;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'revision_saved', 'solver', 'rev_' || p_revision_number::text, v_now);

  return jsonb_build_object(
    'ok', true,
    'revisionId', v_rev_id,
    'cancelled', (v_run.cancel_requested_at is not null or v_run.student_visible_state = 'cancelled')
  );
end;
$$;

revoke all on function course_ai.v83_save_answer_revision(
  uuid, uuid, integer, text, text, text, jsonb, jsonb, text
) from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_save_answer_revision(
  uuid, uuid, integer, text, text, text, jsonb, jsonb, text
) to service_role;

create or replace function course_ai.v83_record_check_receipts(
  p_run_id uuid,
  p_revision_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_receipts_json jsonb,
  p_financial_state text default null
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_elem jsonb;
  v_inserted integer := 0;
  v_step_inserted integer := 0;
  v_receipt_id text;
  v_role text;
  v_scope text;
  v_ep_id text;
  v_family text;
  v_rev text;
  v_ob_id text;
  v_blk_id text;
  v_blk_digest text;
  v_outcome text;
  v_rcpt_digest text;
begin
  if p_run_id is null or p_revision_id is null or p_owner_id is null
     or p_stage_name not in ('scientific_checks', 'critic', 'repair_critic')
     or p_receipts_json is null or jsonb_typeof(p_receipts_json) <> 'array'
     or (p_financial_state is not null and p_financial_state not in ('idle', 'reserved', 'settled', 'uncertain_quarantined', 'released'))
  then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  -- Upfront element shape & constraint validation so malformed payloads return invalid_request cleanly.
  for v_elem in select * from jsonb_array_elements(p_receipts_json) loop
    if jsonb_typeof(v_elem) <> 'object' then
      return jsonb_build_object('error', 'invalid_request');
    end if;
    v_receipt_id := btrim(coalesce(v_elem->>'receiptId', ''));
    v_role := coalesce(v_elem->>'role', '');
    v_scope := coalesce(v_elem->>'scope', '');
    v_ep_id := btrim(coalesce(v_elem->>'checkerEndpointId', ''));
    v_family := btrim(coalesce(v_elem->>'checkerModelFamily', ''));
    v_rev := btrim(coalesce(v_elem->>'checkerRevision', ''));
    v_ob_id := btrim(coalesce(v_elem->>'obligationId', ''));
    v_blk_id := btrim(coalesce(v_elem->>'blockId', ''));
    v_blk_digest := coalesce(v_elem->>'blockDigest', '');
    v_outcome := coalesce(v_elem->>'outcome', '');
    v_rcpt_digest := nullif(btrim(coalesce(v_elem->>'receiptDigest', '')), '');
    if length(v_receipt_id) not between 1 and 160
       or v_role not in ('V0', 'V1', 'V2', 'visual_fidelity', 'V3')
       or v_scope not in ('citation_quote', 'arithmetic_v1', 'domain_ic_v1', 'semantic_coverage_v2', 'visual_crop_fidelity', 'independent_audit_v3')
       or length(v_ep_id) not between 1 and 128
       or length(v_family) not between 1 and 128
       or length(v_rev) not between 1 and 160
       or length(v_ob_id) not between 1 and 128
       or length(v_blk_id) not between 1 and 128
       or v_blk_digest !~ '^[0-9a-f]{64}$'
       or v_outcome not in ('pass', 'fail', 'insufficient', 'inconclusive')
       or (v_rcpt_digest is not null and v_rcpt_digest !~ '^[0-9a-f]{64}$')
    then
      return jsonb_build_object('error', 'invalid_request');
    end if;
  end loop;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  if not exists (
    select 1 from course_ai.v83_answer_revisions
     where revision_id = p_revision_id and run_id = p_run_id and owner_id = p_owner_id
  ) then
    return jsonb_build_object('error', 'revision_not_found');
  end if;

  for v_elem in select * from jsonb_array_elements(p_receipts_json) loop
    insert into course_ai.v83_check_receipts (
      run_id,
      revision_id,
      owner_id,
      receipt_id,
      role,
      scope,
      checker_endpoint_id,
      checker_model_family,
      checker_revision,
      obligation_id,
      block_id,
      block_digest,
      outcome,
      receipt_digest,
      residual_summary,
      created_at
    )
    values (
      p_run_id,
      p_revision_id,
      p_owner_id,
      btrim(v_elem->>'receiptId'),
      v_elem->>'role',
      v_elem->>'scope',
      btrim(v_elem->>'checkerEndpointId'),
      btrim(v_elem->>'checkerModelFamily'),
      btrim(v_elem->>'checkerRevision'),
      btrim(v_elem->>'obligationId'),
      btrim(v_elem->>'blockId'),
      v_elem->>'blockDigest',
      v_elem->>'outcome',
      nullif(btrim(coalesce(v_elem->>'receiptDigest', '')), ''),
      left(coalesce(v_elem->>'residualSummary', ''), 240),
      v_now
    )
    on conflict (run_id, revision_id, receipt_id) do nothing;
    get diagnostics v_step_inserted = row_count;
    v_inserted := v_inserted + v_step_inserted;
  end loop;

  update course_ai.v83_runs
     set financial_state = coalesce(p_financial_state, financial_state),
         student_visible_state = case
           when cancel_requested_at is not null or student_visible_state in ('cancelled', 'published')
             then student_visible_state
           when p_stage_name = 'scientific_checks' then 'critiquing'
           else student_visible_state
         end,
         updated_at = v_now
   where run_id = p_run_id;

  insert into course_ai.v83_stage_checkpoints (
    run_id, owner_id, stage_name, repair_gen, stage_status, reason_code, checkpoint_json, created_at, updated_at
  )
  values (
    p_run_id,
    p_owner_id,
    p_stage_name,
    case when p_stage_name = 'repair_critic' then 1 else 0 end,
    'completed',
    'receipts_recorded',
    jsonb_build_object('count', v_inserted),
    v_now,
    v_now
  )
  on conflict (run_id, stage_name, repair_gen) do update
    set stage_status = excluded.stage_status,
        reason_code = excluded.reason_code,
        checkpoint_json = excluded.checkpoint_json,
        updated_at = v_now;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'receipts_recorded', p_stage_name, 'ok', v_now);

  return jsonb_build_object('ok', true, 'recorded', v_inserted);
end;
$$;

revoke all on function course_ai.v83_record_check_receipts(uuid, uuid, uuid, text, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_record_check_receipts(uuid, uuid, uuid, text, jsonb, text)
  to service_role;

-- Atomic publish RPC: strictly serializes against cancel under v83_runs FOR UPDATE,
-- re-evaluates live rollback/kill/deadline gates + live source authorization BEFORE publish!
create or replace function course_ai.v83_publish_run(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_id uuid,
  p_verification_label text,
  p_deployment_epoch integer default 1,
  p_financial_state text default null
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_manifest course_ai.v83_input_manifests;
  v_gate_err text;
begin
  if p_run_id is null or p_owner_id is null or p_revision_id is null
     or p_verification_label not in (
       'independently_checked',
       'partially_checked',
       'course_grounded_answer',
       'verification_inconclusive'
     )
     or (p_financial_state is not null and p_financial_state not in ('idle', 'reserved', 'settled', 'uncertain_quarantined', 'released'))
  then
    return jsonb_build_object('published', false, 'error', 'invalid_request');
  end if;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('published', false, 'error', 'run_not_found');
  end if;

  -- Idempotent return if already published with the same revision.
  if v_run.student_visible_state = 'published' then
    return jsonb_build_object(
      'published', true,
      'idempotent', true,
      'runId', v_run.run_id,
      'publishedRevisionId', v_run.published_revision_id,
      'verificationLabel', v_run.verification_label
    );
  end if;

  -- Atomic cancel-vs-publish fence: NEVER publish a cancelled run!
  if v_run.cancel_requested_at is not null or v_run.student_visible_state = 'cancelled' then
    if p_financial_state is not null then
      update course_ai.v83_runs
         set financial_state = p_financial_state,
             updated_at = v_now
       where run_id = p_run_id;
    end if;
    insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
    values (p_run_id, p_owner_id, 'publish_blocked', 'publish', 'run_cancelled', v_now);
    return jsonb_build_object('published', false, 'reason', 'run_cancelled');
  end if;

  -- Live Fence 2: check deployment rollback, kill switches, release posture, and UTC deadline.
  v_gate_err := course_ai.v83_check_live_run_gate(
    v_run.environment,
    v_run.owner_id,
    least(v_run.deployment_epoch, greatest(1, coalesce(p_deployment_epoch, v_run.deployment_epoch))),
    v_run.deadline_utc,
    v_run.cancel_requested_at
  );
  if v_gate_err is not null then
    update course_ai.v83_runs
       set student_visible_state = case when v_gate_err = 'deadline_exceeded' then 'expired' else 'failed' end,
           financial_state = coalesce(p_financial_state, financial_state),
           terminal_reason = v_gate_err,
           completed_at = coalesce(completed_at, v_now),
           updated_at = v_now
     where run_id = p_run_id;
    insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
    values (p_run_id, p_owner_id, 'publish_blocked', 'publish', v_gate_err, v_now);
    return jsonb_build_object('published', false, 'reason', v_gate_err);
  end if;

  -- Live Fence 2: revalidate source documents BEFORE publication.
  select * into v_manifest from course_ai.v83_input_manifests where run_id = p_run_id;
  if not found or not course_ai.v83_sources_currently_authorized(p_owner_id, v_manifest.source_documents, null) then
    update course_ai.v83_runs
       set student_visible_state = 'failed',
           financial_state = coalesce(p_financial_state, financial_state),
           terminal_reason = 'source_revoked_before_publish',
           completed_at = coalesce(completed_at, v_now),
           updated_at = v_now
     where run_id = p_run_id;
    insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
    values (p_run_id, p_owner_id, 'publish_blocked', 'publish', 'source_revoked_before_publish', v_now);
    return jsonb_build_object('published', false, 'reason', 'source_revoked_before_publish');
  end if;

  -- Ensure revision belongs to this run and has not been invalidated.
  if not exists (
    select 1 from course_ai.v83_answer_revisions
     where revision_id = p_revision_id
       and run_id = p_run_id
       and owner_id = p_owner_id
       and invalidated_at is null
  ) then
    return jsonb_build_object('published', false, 'reason', 'revision_invalid_or_missing');
  end if;

  update course_ai.v83_runs
     set student_visible_state = 'published',
         financial_state = coalesce(p_financial_state, financial_state),
         verification_label = p_verification_label,
         published_revision_id = p_revision_id,
         published_at = v_now,
         completed_at = v_now,
         updated_at = v_now
   where run_id = p_run_id;

  update course_ai.v83_workflow_outbox
     set outbox_state = 'completed',
         updated_at = v_now
   where run_id = p_run_id
     and outbox_state in ('pending_start', 'started');

  insert into course_ai.v83_stage_checkpoints (
    run_id, owner_id, stage_name, repair_gen, stage_status, reason_code, checkpoint_json, created_at, updated_at
  )
  values (
    p_run_id,
    p_owner_id,
    'publish',
    0,
    'completed',
    p_verification_label,
    jsonb_build_object('publishedRevisionId', p_revision_id, 'verificationLabel', p_verification_label),
    v_now,
    v_now
  )
  on conflict (run_id, stage_name, repair_gen) do update
    set stage_status = excluded.stage_status,
        reason_code = excluded.reason_code,
        checkpoint_json = excluded.checkpoint_json,
        updated_at = v_now;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'run_published', 'publish', p_verification_label, v_now);

  return jsonb_build_object(
    'published', true,
    'idempotent', false,
    'runId', p_run_id,
    'publishedRevisionId', p_revision_id,
    'verificationLabel', p_verification_label,
    'publishedAt', v_now
  );
end;
$$;

revoke all on function course_ai.v83_publish_run(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_publish_run(uuid, uuid, uuid, text, integer, text)
  to service_role;

create or replace function course_ai.v83_mark_run_terminal(
  p_run_id uuid,
  p_owner_id uuid,
  p_student_visible_state text,
  p_financial_state text default null,
  p_reason_code text default 'workflow_failed'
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
begin
  if p_run_id is null or p_owner_id is null
     or p_student_visible_state not in ('failed', 'expired')
     or (p_financial_state is not null and p_financial_state not in ('idle', 'reserved', 'settled', 'uncertain_quarantined', 'released'))
  then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id and owner_id = p_owner_id
   for update;
  if not found then
    return jsonb_build_object('error', 'run_not_found');
  end if;

  if v_run.student_visible_state in ('published', 'cancelled') then
    if p_financial_state is not null then
      update course_ai.v83_runs
         set financial_state = p_financial_state,
             updated_at = v_now
       where run_id = p_run_id;
    end if;
    return jsonb_build_object('ok', true, 'preservedState', v_run.student_visible_state);
  end if;

  update course_ai.v83_runs
     set student_visible_state = p_student_visible_state,
         financial_state = coalesce(p_financial_state, financial_state),
         verification_label = coalesce(verification_label, 'verification_inconclusive'),
         terminal_reason = left(coalesce(nullif(btrim(p_reason_code), ''), 'workflow_failed'), 120),
         completed_at = coalesce(completed_at, v_now),
         updated_at = v_now
   where run_id = p_run_id;

  update course_ai.v83_workflow_outbox
     set outbox_state = 'failed',
         updated_at = v_now
   where run_id = p_run_id
     and outbox_state in ('pending_start', 'started');

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, p_owner_id, 'run_' || p_student_visible_state, null, left(coalesce(p_reason_code, 'workflow_failed'), 120), v_now);

  return jsonb_build_object('ok', true, 'studentVisibleState', p_student_visible_state);
end;
$$;

revoke all on function course_ai.v83_mark_run_terminal(uuid, uuid, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_mark_run_terminal(uuid, uuid, text, text, text)
  to service_role;

-- ============================================================================
-- 5. Student-authenticated read & cancel RPCs (live session + live source revalidation!)
-- ============================================================================

create or replace function course_ai.v83_project_student_run_json(
  p_run course_ai.v83_runs,
  p_session_id uuid
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_manifest course_ai.v83_input_manifests;
  v_sources_ok boolean := false;
  v_blocks jsonb := null;
  v_answer_digest text := null;
  v_receipt_summary jsonb := '[]'::jsonb;
begin
  select * into v_manifest
    from course_ai.v83_input_manifests
   where run_id = p_run.run_id;

  if found then
    v_sources_ok := course_ai.v83_sources_currently_authorized(
      p_run.owner_id,
      v_manifest.source_documents,
      p_session_id
    );
  end if;

  -- Revalidate source authorization on EVERY read: redact blocks if any source was deleted/changed/revoked!
  if p_run.student_visible_state = 'published' and p_run.published_revision_id is not null and v_sources_ok then
    select r.blocks_json, r.answer_digest
      into v_blocks, v_answer_digest
      from course_ai.v83_answer_revisions r
     where r.revision_id = p_run.published_revision_id
       and r.run_id = p_run.run_id
       and r.owner_id = p_run.owner_id
       and r.invalidated_at is null;

    select coalesce(
             jsonb_agg(
               jsonb_build_object(
                 'role', c.role,
                 'scope', c.scope,
                 'outcome', c.outcome,
                 'obligationId', c.obligation_id,
                 'blockId', c.block_id
               )
               order by c.created_at asc
             ),
             '[]'::jsonb
           )
      into v_receipt_summary
      from course_ai.v83_check_receipts c
     where c.run_id = p_run.run_id
       and c.revision_id = p_run.published_revision_id;
  end if;

  return jsonb_build_object(
    'runId', p_run.run_id,
    'conversationId', p_run.conversation_id,
    'idempotencyKey', p_run.idempotency_key,
    'studentVisibleState', p_run.student_visible_state,
    'financialState', p_run.financial_state,
    'verificationLabel', case
      when p_run.student_visible_state = 'published' and not v_sources_ok then 'verification_inconclusive'
      else p_run.verification_label
    end,
    'sourceAuthorized', v_sources_ok,
    'redactedReason', case when not v_sources_ok then 'source_revoked_or_changed' else null end,
    'publishedRevisionId', case when v_sources_ok then p_run.published_revision_id else null end,
    'answerDigest', case when v_sources_ok then v_answer_digest else null end,
    'blocks', v_blocks,
    'receiptSummary', v_receipt_summary,
    'deadlineUtc', p_run.deadline_utc,
    'publishedAt', p_run.published_at,
    'completedAt', p_run.completed_at,
    'createdAt', p_run.created_at,
    'updatedAt', p_run.updated_at
  );
end;
$$;

revoke all on function course_ai.v83_project_student_run_json(course_ai.v83_runs, uuid)
  from public, anon, authenticated, service_role;

create or replace function course_ai.v83_get_run(
  p_run_id uuid
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '3000ms'
as $$
declare
  v_actor uuid := course_ai.live_account_actor();
  v_sid uuid := null;
  v_run course_ai.v83_runs;
begin
  if v_actor is null or p_run_id is null then
    return null;
  end if;
  begin
    v_sid := nullif(btrim(coalesce(auth.jwt()->>'session_id', '')), '')::uuid;
  exception when invalid_text_representation then
    v_sid := null;
  end;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id
     and owner_id = v_actor;
  if not found then
    return null;
  end if;

  return course_ai.v83_project_student_run_json(v_run, v_sid);
end;
$$;

revoke all on function course_ai.v83_get_run(uuid)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_get_run(uuid)
  to authenticated;

create or replace function course_ai.v83_list_conversation_runs(
  p_conversation_id text,
  p_limit integer default 10
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
set statement_timeout = '3000ms'
as $$
declare
  v_actor uuid := course_ai.live_account_actor();
  v_sid uuid := null;
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 25));
  v_run course_ai.v83_runs;
  v_out jsonb := '[]'::jsonb;
begin
  if v_actor is null or p_conversation_id is null or p_conversation_id !~ '^[A-Za-z0-9._:-]{1,128}$' then
    return '[]'::jsonb;
  end if;
  begin
    v_sid := nullif(btrim(coalesce(auth.jwt()->>'session_id', '')), '')::uuid;
  exception when invalid_text_representation then
    v_sid := null;
  end;

  for v_run in
    select *
      from course_ai.v83_runs
     where owner_id = v_actor
       and conversation_id = p_conversation_id
     order by created_at desc
     limit v_limit
  loop
    v_out := v_out || jsonb_build_array(course_ai.v83_project_student_run_json(v_run, v_sid));
  end loop;

  return v_out;
end;
$$;

revoke all on function course_ai.v83_list_conversation_runs(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_list_conversation_runs(text, integer)
  to authenticated;

create or replace function course_ai.v83_cancel_student_run(
  p_run_id uuid,
  p_reason text default 'user_cancelled'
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
  v_actor uuid := course_ai.live_account_actor();
  v_now timestamptz := clock_timestamp();
  v_run course_ai.v83_runs;
  v_reason text := left(coalesce(nullif(btrim(p_reason), ''), 'user_cancelled'), 200);
begin
  if v_actor is null or p_run_id is null then
    return jsonb_build_object('cancelled', false, 'error', 'unauthorized');
  end if;

  select * into v_run
    from course_ai.v83_runs
   where run_id = p_run_id
     and owner_id = v_actor
   for update;
  if not found then
    return jsonb_build_object('cancelled', false, 'error', 'run_not_found');
  end if;

  -- Atomic cancel vs publish/terminal: NEVER overwrite published, failed, expired, or already-cancelled states!
  if v_run.student_visible_state in ('published', 'failed', 'expired', 'cancelled') then
    return jsonb_build_object(
      'cancelled', (v_run.student_visible_state = 'cancelled'),
      'alreadyPublished', (v_run.student_visible_state = 'published'),
      'alreadyTerminal', true,
      'runId', v_run.run_id,
      'studentVisibleState', v_run.student_visible_state,
      'financialState', v_run.financial_state
    );
  end if;

  update course_ai.v83_runs
     set cancel_requested_at = coalesce(cancel_requested_at, v_now),
         cancel_reason = coalesce(cancel_reason, v_reason),
         student_visible_state = 'cancelled',
         completed_at = coalesce(completed_at, v_now),
         updated_at = v_now
   where run_id = p_run_id;

  update course_ai.v83_workflow_outbox
     set cancel_requested_at = coalesce(cancel_requested_at, v_now),
         cancel_reason = coalesce(cancel_reason, v_reason),
         outbox_state = case when outbox_state in ('pending_start', 'started') then 'cancelled' else outbox_state end,
         updated_at = v_now
   where run_id = p_run_id
     and owner_id = v_actor;

  insert into course_ai.v83_run_events (run_id, owner_id, event_kind, stage_name, reason_code, created_at)
  values (p_run_id, v_actor, 'run_cancelled', null, left(v_reason, 120), v_now);

  return jsonb_build_object(
    'cancelled', true,
    'alreadyPublished', false,
    'alreadyTerminal', false,
    'runId', p_run_id,
    'studentVisibleState', 'cancelled',
    'financialState', v_run.financial_state
  );
end;
$$;

revoke all on function course_ai.v83_cancel_student_run(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function course_ai.v83_cancel_student_run(uuid, text)
  to authenticated;

-- ============================================================================
-- 6. Public RPC wrappers (SECURITY INVOKER per course_ai.test.sql pgTAP!)
-- ============================================================================

create or replace function public.course_ai_v83_create_or_recover_run(
  p_owner_id uuid,
  p_conversation_id text,
  p_environment text,
  p_idempotency_key text,
  p_payload_sha256 text,
  p_question_text text,
  p_question_digest text,
  p_source_documents jsonb,
  p_required_obligations jsonb,
  p_evidence_excerpts jsonb,
  p_representation_digest text,
  p_assumption_revision text,
  p_memory_epoch text,
  p_policy_epoch text,
  p_permission_epoch text,
  p_lease_epoch text,
  p_max_repairs integer default 0,
  p_deployment_epoch integer default 1,
  p_deadline_seconds integer default 180
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
  select course_ai.v83_create_or_recover_run(
    p_owner_id, p_conversation_id, p_environment, p_idempotency_key, p_payload_sha256,
    p_question_text, p_question_digest, p_source_documents, p_required_obligations,
    p_evidence_excerpts, p_representation_digest, p_assumption_revision, p_memory_epoch,
    p_policy_epoch, p_permission_epoch, p_lease_epoch, p_max_repairs, p_deployment_epoch,
    p_deadline_seconds
  );
$$;

revoke all on function public.course_ai_v83_create_or_recover_run(
  uuid, text, text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text, text, text, text, integer, integer, integer
) from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_create_or_recover_run(
  uuid, text, text, text, text, text, text, jsonb, jsonb, jsonb, text, text, text, text, text, text, integer, integer, integer
) to service_role;

create or replace function public.course_ai_v83_bind_run_workflow(
  p_run_id uuid,
  p_workflow_run_id text
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.v83_bind_run_workflow(p_run_id, p_workflow_run_id);
$$;

revoke all on function public.course_ai_v83_bind_run_workflow(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_bind_run_workflow(uuid, text)
  to service_role;

create or replace function public.course_ai_v83_load_run_for_worker(
  p_run_id uuid,
  p_deployment_epoch integer default 1
) returns jsonb
language sql
stable
security invoker
set search_path = ''
set statement_timeout = '4000ms'
as $$
  select course_ai.v83_load_run_for_worker(p_run_id, p_deployment_epoch);
$$;

revoke all on function public.course_ai_v83_load_run_for_worker(uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_load_run_for_worker(uuid, integer)
  to service_role;

create or replace function public.course_ai_v83_save_answer_revision(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_number integer,
  p_solver_endpoint_id text,
  p_solver_model_family text,
  p_answer_digest text,
  p_blocks_json jsonb,
  p_block_digests_json jsonb,
  p_financial_state text default 'settled'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
  select course_ai.v83_save_answer_revision(
    p_run_id, p_owner_id, p_revision_number, p_solver_endpoint_id, p_solver_model_family,
    p_answer_digest, p_blocks_json, p_block_digests_json, p_financial_state
  );
$$;

revoke all on function public.course_ai_v83_save_answer_revision(
  uuid, uuid, integer, text, text, text, jsonb, jsonb, text
) from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_save_answer_revision(
  uuid, uuid, integer, text, text, text, jsonb, jsonb, text
) to service_role;

create or replace function public.course_ai_v83_record_check_receipts(
  p_run_id uuid,
  p_revision_id uuid,
  p_owner_id uuid,
  p_stage_name text,
  p_receipts_json jsonb,
  p_financial_state text default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
  select course_ai.v83_record_check_receipts(
    p_run_id, p_revision_id, p_owner_id, p_stage_name, p_receipts_json, p_financial_state
  );
$$;

revoke all on function public.course_ai_v83_record_check_receipts(uuid, uuid, uuid, text, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_record_check_receipts(uuid, uuid, uuid, text, jsonb, text)
  to service_role;

create or replace function public.course_ai_v83_publish_run(
  p_run_id uuid,
  p_owner_id uuid,
  p_revision_id uuid,
  p_verification_label text,
  p_deployment_epoch integer default 1,
  p_financial_state text default null
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '4000ms'
set lock_timeout = '1500ms'
as $$
  select course_ai.v83_publish_run(
    p_run_id, p_owner_id, p_revision_id, p_verification_label, p_deployment_epoch, p_financial_state
  );
$$;

revoke all on function public.course_ai_v83_publish_run(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_publish_run(uuid, uuid, uuid, text, integer, text)
  to service_role;

create or replace function public.course_ai_v83_mark_run_terminal(
  p_run_id uuid,
  p_owner_id uuid,
  p_student_visible_state text,
  p_financial_state text default null,
  p_reason_code text default 'workflow_failed'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.v83_mark_run_terminal(
    p_run_id, p_owner_id, p_student_visible_state, p_financial_state, p_reason_code
  );
$$;

revoke all on function public.course_ai_v83_mark_run_terminal(uuid, uuid, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_mark_run_terminal(uuid, uuid, text, text, text)
  to service_role;

create or replace function public.course_ai_v83_get_run(
  p_run_id uuid
) returns jsonb
language sql
stable
security invoker
set search_path = ''
set statement_timeout = '3000ms'
as $$
  select course_ai.v83_get_run(p_run_id);
$$;

revoke all on function public.course_ai_v83_get_run(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_get_run(uuid)
  to authenticated;

create or replace function public.course_ai_v83_list_conversation_runs(
  p_conversation_id text,
  p_limit integer default 10
) returns jsonb
language sql
stable
security invoker
set search_path = ''
set statement_timeout = '3000ms'
as $$
  select course_ai.v83_list_conversation_runs(p_conversation_id, p_limit);
$$;

revoke all on function public.course_ai_v83_list_conversation_runs(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_list_conversation_runs(text, integer)
  to authenticated;

create or replace function public.course_ai_v83_cancel_student_run(
  p_run_id uuid,
  p_reason text default 'user_cancelled'
) returns jsonb
language sql
volatile
security invoker
set search_path = ''
set statement_timeout = '3000ms'
set lock_timeout = '1000ms'
as $$
  select course_ai.v83_cancel_student_run(p_run_id, p_reason);
$$;

revoke all on function public.course_ai_v83_cancel_student_run(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.course_ai_v83_cancel_student_run(uuid, text)
  to authenticated;

-- ============================================================================
-- 7. Scheduled retention pruner expansion (ordinal 8: v83_runs, 30-day terminal)
-- ============================================================================

alter table document_internal.prune_cursor
  drop constraint if exists prune_cursor_next_table_index_check;
alter table document_internal.prune_cursor
  add constraint prune_cursor_next_table_index_check
  check (next_table_index between 0 and 8);

create or replace function security_internal.advance_prune_telemetry_cursor(
  p_next_index integer
) returns integer
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '2000ms'
set lock_timeout = '1000ms'
as $$
declare
  v_next smallint;
begin
  if p_next_index is null or p_next_index not between 0 and 8 then
    raise exception using errcode = '22023', message = 'Invalid prune cursor index';
  end if;
  v_next := p_next_index::smallint;
  insert into document_internal.prune_cursor (id, next_table_index, updated_at)
  values (1, v_next, clock_timestamp())
  on conflict (id) do update
    set next_table_index = excluded.next_table_index,
        updated_at = excluded.updated_at;
  return v_next::integer;
end $$;

revoke all on function security_internal.advance_prune_telemetry_cursor(integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.advance_prune_telemetry_cursor(integer)
  to service_role;

create or replace function security_internal.prune_expired_telemetry_step(
  p_table text,
  p_batch_size integer default 5000
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '8000ms'
set lock_timeout = '2000ms'
as $$
declare
  v_limit integer := greatest(100, least(coalesce(p_batch_size, 5000), 5000));
  v_ordinal integer;
  v_rows integer := 0;
begin
  v_ordinal := case p_table
    when 'session_metadata' then 0
    when 'run_stage_metrics' then 1
    when 'safety_events' then 2
    when 'worker_heartbeats' then 3
    when 'index_job_metrics' then 4
    when 'staged_pdf_batches' then 5
    when 'ai_action_proposals' then 6
    when 'proactive_coach_offers' then 7
    when 'v83_runs' then 8
    else null
  end;

  if v_ordinal is null then
    raise exception using errcode = '22023', message = 'Invalid telemetry pruning target';
  end if;

  if not pg_try_advisory_xact_lock(7151301, v_ordinal) then
    return jsonb_build_object(
      'table', p_table,
      'deleted', 0,
      'hasMore', false,
      'skipped', 'busy'
    );
  end if;

  case p_table
    when 'session_metadata' then
      with doomed as (
        select ctid from security_internal.session_metadata
         where last_seen_at < now() - interval '30 days'
         limit v_limit
      )
      delete from security_internal.session_metadata t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'run_stage_metrics' then
      with doomed as (
        select ctid from course_ai.run_stage_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.run_stage_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'safety_events' then
      with doomed as (
        select ctid from course_ai.safety_events
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from course_ai.safety_events t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'worker_heartbeats' then
      with doomed as (
        select ctid from document_internal.worker_heartbeats
         where last_heartbeat_at < now() - interval '7 days'
         limit v_limit
      )
      delete from document_internal.worker_heartbeats t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'index_job_metrics' then
      with doomed as (
        select ctid from document_internal.index_job_metrics
         where created_at < now() - interval '30 days'
         limit v_limit
      )
      delete from document_internal.index_job_metrics t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'staged_pdf_batches' then
      with doomed as (
        select ctid from document_internal.staged_pdf_batches
         where created_at < now() - interval '24 hours'
         limit v_limit
      )
      delete from document_internal.staged_pdf_batches t
       using doomed d
       where t.ctid = d.ctid;
      get diagnostics v_rows = row_count;

    when 'ai_action_proposals' then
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

    when 'proactive_coach_offers' then
      with doomed as (
        select id from course_ai.proactive_coach_offers
         where (status in ('issued', 'expired', 'conflicted') and expires_at < now() - interval '24 hours')
            or (status = 'dismissed' and dismissed_at < now() - interval '7 days')
            or (status = 'accepted' and accepted_at < now() - interval '30 days')
         limit v_limit
         for update skip locked
      )
      delete from course_ai.proactive_coach_offers o
       using doomed d
       where o.id = d.id;
      get diagnostics v_rows = row_count;

    when 'v83_runs' then
      with doomed as (
        select run_id from course_ai.v83_runs
         where student_visible_state in ('published', 'cancelled', 'failed', 'expired')
           and coalesce(completed_at, updated_at) < now() - interval '30 days'
         limit v_limit
         for update skip locked
      ),
      pruned_runs as (
        delete from course_ai.v83_runs r
         using doomed d
         where r.run_id = d.run_id
        returning r.run_id
      ),
      pruned_outbox as (
        delete from course_ai.v83_workflow_outbox o
         using pruned_runs pr
         where o.run_id = pr.run_id
           and o.outbox_state in ('completed', 'cancelled', 'failed')
           and not exists (
             select 1 from course_ai.v83_stage_claims sc where sc.run_id = o.run_id
           )
        returning o.run_id
      )
      select (select count(*)::integer from pruned_runs) + (select count(*)::integer from pruned_outbox) * 0
        into v_rows;
  end case;

  return jsonb_build_object(
    'table', p_table,
    'deleted', v_rows,
    'hasMore', (v_rows >= v_limit),
    'skipped', null
  );
end $$;

revoke all on function security_internal.prune_expired_telemetry_step(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function security_internal.prune_expired_telemetry_step(text, integer)
  to service_role;

-- ============================================================================
-- 8. GDPR course_ai.account_export coverage (adds 'v83_runs' with live source revalidation)
-- ============================================================================

create or replace function course_ai.account_export(p_after text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  actor_id uuid := course_ai.actor();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  sections constant text[] := array[
    'subjects','chapters','tasks','subtasks','calendar_events',
    'exam_chapters','notifications','document_folders','documents',
    'chapter_documents','event_documents','runs','run_jobs',
    'flashcards','scoped_preferences','proactive_coach_offers','v83_runs'
  ];
  section_name text;
  start_at integer := 1;
  key_id uuid;
  link_id uuid;
  cursor_parts text[];
  last_key text;
  more boolean := false;
  account jsonb;
  prefs jsonb;
  tutor_prefs jsonb;
  privacy_consent jsonb;
  proactive_prefs jsonb;
  memory_allowed boolean := true;
  records jsonb := '{}';
  page refcursor;
  item record;
  rows_json jsonb[];
  page_limit integer;
  row_data jsonb;
  row_count integer := 0;
  used_bytes integer;
begin
  if actor_id is null then return null; end if;
  if p_after is not null then
    if octet_length(p_after)>96 then return '{"error":"invalid_request"}'; end if;
    cursor_parts := string_to_array(p_after,':');
    start_at := array_position(sections,cursor_parts[1]);
    if start_at is null or cardinality(cursor_parts) <>
      (case when cursor_parts[1] in ('exam_chapters','chapter_documents','event_documents') then 3 else 2 end)
      then return '{"error":"invalid_request"}'; end if;
    begin
      key_id := cursor_parts[2]::uuid;
      link_id := cursor_parts[3]::uuid;
    exception when invalid_text_representation then return '{"error":"invalid_request"}';
    end;
    if p_after<>concat_ws(':',cursor_parts[1],key_id,link_id)
      then return '{"error":"invalid_request"}'; end if;
  end if;

  select jsonb_build_object('id',u.id,'email',u.email,'time_zone',p.time_zone,
    'full_name',case when jsonb_typeof(u.raw_user_meta_data->'full_name')='string'
      then u.raw_user_meta_data->>'full_name' end)
    into account from auth.users u left join public.profiles p on p.id=u.id where u.id=actor_id;

  select to_jsonb(pref) into prefs from (
    select exam_48h,exam_morning,class_15m,assignment_24h,assignment_2h,ai_digest,drive_sync,sound_effects
    from public.notification_preferences where owner_id=actor_id
  ) pref;

  select to_jsonb(consent) into privacy_consent from (
    select memory_enabled, updated_at
    from course_ai.owner_privacy_state
    where owner_id=actor_id
  ) consent;

  select to_jsonb(pc) into proactive_prefs from (
    select enabled, quiet_until, updated_at
    from course_ai.proactive_coach_preferences
    where owner_id=actor_id
  ) pc;

  memory_allowed := coalesce((privacy_consent->>'memory_enabled')::boolean, true);

  if memory_allowed then
    select to_jsonb(tp) into tutor_prefs from (
      select language, depth, course_first, study_goal, study_notes,
             academic_level, teaching_mode, rigor_habits, auto_learn,
             academic_level_source, detected_track, detected_source, detected_confidence,
             updated_at
      from public.ai_tutor_preferences
      where owner_id=actor_id
    ) tp;
  end if;

  used_bytes := octet_length(account::text)
    + coalesce(octet_length(prefs::text),0)
    + coalesce(octet_length(tutor_prefs::text),0)
    + coalesce(octet_length(privacy_consent::text),0)
    + coalesce(octet_length(proactive_prefs::text),0);
  if used_bytes>1048576 then return '{"error":"record_too_large"}'; end if;

  for i in start_at..cardinality(sections) loop
    section_name := sections[i];
    page_limit := 101-row_count;
    rows_json := '{}';
    case section_name
      when 'subjects' then open page for
        select id,name,color,code,professor,coefficient from public.subjects
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'chapters' then open page for
        select id,subject_id,number,title,description,level,difficulty,estimated_hours,last_studied_at
        from public.chapters where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'tasks' then open page for
        select id,subject_id,title,due_date,priority,description,completed,created_at,updated_at
        from public.tasks where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'subtasks' then open page for
        select id,task_id,position,text,completed from public.subtasks
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'calendar_events' then open page for
        select id,subject_id,title,kind,starts_at,ends_at,time_zone,room,professor,description,
          notes,attended,coefficient,allowed_material,format_guidelines
        from public.calendar_events where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'exam_chapters' then open page for
        select subject_id,exam_id,chapter_id from public.exam_chapters
        where owner_id=actor_id and (key_id is null or (exam_id,chapter_id)>(key_id,link_id))
        order by exam_id,chapter_id limit page_limit;
      when 'notifications' then open page for
        select id,category,reminder_kind,source_id,subject_id,title,message,target_at,created_at,is_read,dismissed
        from public.notifications where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'document_folders' then open page for
        select id,parent_id,name from public.document_folders
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'documents' then open page for
        select l.id,l.subject_id,l.folder_id,l.title,l.file_name,l.category,l.created_at,l.size_bytes,l.mime_type,
          coalesce(u.mode,'saved') as mode,
          case when s.id is not null then jsonb_build_object(
            'documentId',l.id,'sourceVersion',s.id,'sha256',s.digest) end as file
        from public.library_documents l
        left join course_ai.uploads u on u.document_id=l.id and u.owner_id=actor_id
        left join course_ai.sources s on s.document_id=l.id and s.owner_id=actor_id
          and course_ai.source(l.id)->>'sourceVersion'=s.id::text
        where l.owner_id=actor_id and (key_id is null or l.id>key_id) and course_ai.evidence_allowed(l.id,sid)
          and (course_ai.workspace_visible(l.storage_path) or s.id is not null)
        order by l.id limit page_limit;
      when 'chapter_documents' then open page for
        select c.chapter_id,c.document_id from public.chapter_documents c
        join public.library_documents d on d.owner_id=c.owner_id and d.id=c.document_id
        where c.owner_id=actor_id and (key_id is null or (c.chapter_id,c.document_id)>(key_id,link_id))
          and course_ai.workspace_visible(d.storage_path)
        order by c.chapter_id,c.document_id limit page_limit;
      when 'event_documents' then open page for
        select e.event_id,e.document_id from public.event_documents e
        join public.library_documents d on d.owner_id=e.owner_id and d.id=e.document_id
        where e.owner_id=actor_id and (key_id is null or (e.event_id,e.document_id)>(key_id,link_id))
          and course_ai.workspace_visible(d.storage_path)
        order by e.event_id,e.document_id limit page_limit;
      when 'runs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",'completed'::text as state,j.outcome
        from course_ai.runs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
      when 'run_jobs' then open page for
        select j.id as "runId",s.document_id as "documentId",s.id as "sourceVersion",
          j.admitted_at as "admittedAt",j.state,j.outcome
        from course_ai.run_jobs j join course_ai.sources s on s.id=j.source_id and s.owner_id=j.owner_id
        where j.owner_id=actor_id and (key_id is null or j.id>key_id)
          and course_ai.source(s.document_id)->>'sourceVersion'=s.id::text
        order by j.id limit page_limit;
      when 'flashcards' then open page for
        select id,subject_id,front,back,formula,tags,chapter_number,mastery,streak,
          review_count,correct_count,next_review_date,note,created_at,updated_at
        from public.flashcards
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'scoped_preferences' then open page for
        select sp.id,sp.pref_key,sp.pref_value,sp.explicit_consent,sp.created_at
        from course_ai.scoped_preferences sp
        where sp.owner_id=actor_id
          and memory_allowed
          and (key_id is null or sp.id>key_id)
          and not exists (
            select 1 from course_ai.revoked_memory_events rme
            where rme.owner_id = sp.owner_id and rme.event_key_hash = sp.event_key_hash
          )
          and not exists (
            select 1 from course_ai.revoked_memory_sources rms
            where rms.owner_id = sp.owner_id and rms.source_key_hash = sp.source_key_hash
          )
          and not exists (
            select 1 from course_ai.revoked_preference_keys rpk
            where rpk.owner_id = sp.owner_id
              and rpk.pref_key = sp.pref_key
              and sp.privacy_epoch < rpk.revoked_at_epoch
          )
        order by sp.id limit page_limit;
      when 'proactive_coach_offers' then open page for
        select id,situation_kind,coach_action_kind,summary,status,issued_at,expires_at,
          accepted_at,dismissed_at,receipt_json
        from course_ai.proactive_coach_offers
        where owner_id=actor_id and (key_id is null or id>key_id)
        order by id limit page_limit;
      when 'v83_runs' then open page for
        select r.run_id as "runId",
               r.conversation_id as "conversationId",
               r.student_visible_state as "studentVisibleState",
               r.financial_state as "financialState",
               r.verification_label as "verificationLabel",
               r.created_at as "createdAt",
               r.published_at as "publishedAt",
               course_ai.v83_sources_currently_authorized(r.owner_id, coalesce(m.source_documents, '[]'::jsonb), sid) as "sourceAuthorized"
        from course_ai.v83_runs r
        left join course_ai.v83_input_manifests m on m.run_id = r.run_id
        where r.owner_id = actor_id and (key_id is null or r.run_id > key_id)
        order by r.run_id limit page_limit;
    end case;

    loop
      fetch page into item;
      exit when not found;
      if row_count=100 then
        more := true;
        exit;
      end if;
      row_data := to_jsonb(item);
      if section_name='runs' then
        row_data := row_data || jsonb_build_object('citations',course_ai.snapshot(item."runId")->'citations');
        if row_data->>'citations' is null then close page; return null; end if;
      end if;
      used_bytes := used_bytes+octet_length(row_data::text);
      if used_bytes>1048576 then
        if row_count=0 then close page; return '{"error":"record_too_large"}'; end if;
        more := true;
        exit;
      end if;
      rows_json := array_append(rows_json,row_data);
      row_count := row_count+1;
      case section_name
        when 'exam_chapters' then last_key := concat_ws(':',section_name,item.exam_id,item.chapter_id);
        when 'chapter_documents' then last_key := concat_ws(':',section_name,item.chapter_id,item.document_id);
        when 'event_documents' then last_key := concat_ws(':',section_name,item.event_id,item.document_id);
        when 'runs','run_jobs','v83_runs' then last_key := concat_ws(':',section_name,item."runId");
        else last_key := concat_ws(':',section_name,item.id);
      end case;
    end loop;
    close page;
    if cardinality(rows_json)>0 then
      records := jsonb_set(records,array[section_name],to_jsonb(rows_json));
    end if;
    exit when more;
    key_id := null;
    link_id := null;
  end loop;
  return jsonb_build_object(
    'format','getstudy-account-v1',
    'account',account,
    'notification_preferences',prefs,
    'ai_tutor_preferences',tutor_prefs,
    'privacy_consent',privacy_consent,
    'proactive_coach_preferences',proactive_prefs,
    'records',records,
    'next',case when more then last_key end
  );
end $$;
