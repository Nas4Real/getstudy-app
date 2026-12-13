-- Phase L3 Slice 7: Trusted Evaluation Runs & Four-Eyes Independent Release Approvals.
-- Enforces strict separation of duties: ONLY an active, MFA-elevated (aal2) 'evaluator' who is neither
-- the draft creator nor editor can record trusted evaluation runs or submit release approvals/rejections.
-- Default posture remains unchanged: 0 admin roles, 0 approved endpoints, $0 budget, external_inference_disabled=true.

-- 1. Extend RBAC matrix: grant 'ai.eval.record' and 'ai.release.approve' exclusively to 'evaluator'.
create or replace function course_ai.admin_actor_role(p_required_permission text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := course_ai.live_account_actor();
  v_role text;
  v_allowed boolean := false;
begin
  if v_uid is null or p_required_permission is null or length(btrim(p_required_permission)) = 0 then
    return null;
  end if;

  select r.role into v_role
    from course_ai.admin_roles r
   where r.user_id = v_uid
     and r.active is true
     and r.revoked_at is null;
  if not found then
    return null;
  end if;

  if v_role = 'owner' then
    v_allowed := p_required_permission in (
      'ai.config.read', 'ai.config.edit', 'ai.config.publish', 'ai.endpoint.approve',
      'ai.usage.aggregate.read', 'ai.usage.account.read', 'ai.usage.export',
      'ai.budget.manage', 'ai.reconcile', 'ai.emergency.disable'
    );
  elsif v_role = 'config_editor' then
    v_allowed := p_required_permission in ('ai.config.read', 'ai.config.edit', 'ai.usage.aggregate.read');
  elsif v_role = 'evaluator' then
    v_allowed := p_required_permission in (
      'ai.config.read', 'ai.usage.aggregate.read', 'ai.eval.record', 'ai.release.approve'
    );
  elsif v_role = 'observer' then
    v_allowed := p_required_permission in ('ai.config.read', 'ai.usage.aggregate.read');
  end if;

  if not v_allowed then
    return null;
  end if;
  return jsonb_build_object('userId', v_uid, 'role', v_role);
end $$;
revoke all on function course_ai.admin_actor_role(text) from public, anon, service_role;
grant execute on function course_ai.admin_actor_role(text) to authenticated;

-- 2. Immutable evaluation runs table (content-free metrics + cryptographic corpus/report digests).
create table course_ai.evaluation_runs (
  evaluation_run_id uuid primary key default gen_random_uuid(),
  revision_id uuid not null references course_ai.config_revisions (revision_id) on delete restrict,
  environment text not null check (environment in ('local', 'staging', 'production')),
  draft_revision integer not null check (draft_revision >= 1),
  review_binding text not null check (review_binding ~ '^[0-9a-f]{64}$'),
  base_generation bigint not null check (base_generation >= 0),
  corpus_id text not null check (length(btrim(corpus_id)) between 1 and 128 and corpus_id = btrim(corpus_id) and corpus_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  corpus_digest text not null check (corpus_digest ~ '^[0-9a-f]{64}$'),
  scorer_version text not null check (length(btrim(scorer_version)) between 1 and 64 and scorer_version = btrim(scorer_version) and scorer_version ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  metrics_json jsonb not null check (jsonb_typeof(metrics_json) = 'object' and length(metrics_json::text) <= 4096),
  report_digest text not null check (report_digest ~ '^[0-9a-f]{64}$'),
  passed boolean not null,
  reason text not null check (length(btrim(reason)) between 1 and 500),
  recorded_by uuid not null,
  recorded_role text not null check (recorded_role = 'evaluator'),
  created_at timestamptz not null default clock_timestamp()
);
alter table course_ai.evaluation_runs enable row level security;
revoke all on course_ai.evaluation_runs from public, anon, authenticated, service_role;
create index course_ai_eval_runs_rev_created_idx on course_ai.evaluation_runs (revision_id, created_at desc);

create function course_ai.forbid_governance_mutation() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'course_ai governance records are append-only and immutable';
end $$;
revoke all on function course_ai.forbid_governance_mutation() from public, anon, authenticated, service_role;

create trigger course_ai_eval_runs_immutable
  before update or delete on course_ai.evaluation_runs
  for each row execute function course_ai.forbid_governance_mutation();

create trigger course_ai_eval_runs_no_truncate
  before truncate on course_ai.evaluation_runs
  for each statement execute function course_ai.forbid_governance_mutation();

-- 3. Immutable four-eyes independent release approvals/rejections table.
create table course_ai.release_approvals (
  approval_id uuid primary key default gen_random_uuid(),
  revision_id uuid not null references course_ai.config_revisions (revision_id) on delete restrict,
  environment text not null check (environment in ('local', 'staging', 'production')),
  draft_revision integer not null check (draft_revision >= 1),
  review_binding text not null check (review_binding ~ '^[0-9a-f]{64}$'),
  base_generation bigint not null check (base_generation >= 0),
  evaluation_run_id uuid references course_ai.evaluation_runs (evaluation_run_id) on delete restrict,
  decision text not null check (decision in ('approved', 'rejected')),
  rationale text not null check (length(btrim(rationale)) between 1 and 500),
  approver_user_id uuid not null,
  approver_role text not null check (approver_role = 'evaluator'),
  created_at timestamptz not null default clock_timestamp(),
  check (decision <> 'approved' or evaluation_run_id is not null)
);
alter table course_ai.release_approvals enable row level security;
revoke all on course_ai.release_approvals from public, anon, authenticated, service_role;
create index course_ai_release_approvals_rev_created_idx on course_ai.release_approvals (revision_id, created_at desc);

create trigger course_ai_release_approvals_immutable
  before update or delete on course_ai.release_approvals
  for each row execute function course_ai.forbid_governance_mutation();

create trigger course_ai_release_approvals_no_truncate
  before truncate on course_ai.release_approvals
  for each statement execute function course_ai.forbid_governance_mutation();

-- 4. Private validator for content-free evaluation metrics JSON.
create function course_ai.validate_eval_metrics_json(p_metrics jsonb, p_passed boolean) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v_errors jsonb := '[]'::jsonb;
  v_total integer;
  v_passed_cases integer;
  v_wrong_top integer;
  v_extra integer;
  v_false_refusals integer;
  v_key text;
begin
  if p_metrics is null or jsonb_typeof(p_metrics) <> 'object' then
    return jsonb_build_object('valid', false, 'errors', jsonb_build_array('metrics must be a JSON object'));
  end if;
  if length(p_metrics::text) > 4096 then
    return jsonb_build_object('valid', false, 'errors', jsonb_build_array('metrics exceed 4096 serialized characters'));
  end if;

  for v_key in select jsonb_object_keys(p_metrics) loop
    if v_key not in ('totalCases', 'passedCases', 'wrongTopPages', 'extraPages', 'falseRefusals', 'negativeRejected', 'negativeTotal') then
      v_errors := v_errors || to_jsonb(('unsupported metrics key: ' || v_key)::text);
    end if;
  end loop;

  if jsonb_typeof(p_metrics->'totalCases') = 'number' and (p_metrics->>'totalCases') ~ '^[0-9]{1,6}$' then
    v_total := (p_metrics->>'totalCases')::integer;
    if v_total < 1 then
      v_errors := v_errors || to_jsonb('totalCases must be >= 1'::text);
    end if;
  else
    v_errors := v_errors || to_jsonb('totalCases must be a positive integer'::text);
  end if;

  if jsonb_typeof(p_metrics->'passedCases') = 'number' and (p_metrics->>'passedCases') ~ '^[0-9]{1,6}$' then
    v_passed_cases := (p_metrics->>'passedCases')::integer;
    if v_total is not null and v_passed_cases > v_total then
      v_errors := v_errors || to_jsonb('passedCases cannot exceed totalCases'::text);
    end if;
  else
    v_errors := v_errors || to_jsonb('passedCases must be a non-negative integer'::text);
  end if;

  if jsonb_typeof(p_metrics->'wrongTopPages') = 'number' and (p_metrics->>'wrongTopPages') ~ '^[0-9]{1,6}$' then
    v_wrong_top := (p_metrics->>'wrongTopPages')::integer;
  else
    v_errors := v_errors || to_jsonb('wrongTopPages must be a non-negative integer'::text);
  end if;

  if jsonb_typeof(p_metrics->'extraPages') = 'number' and (p_metrics->>'extraPages') ~ '^[0-9]{1,6}$' then
    v_extra := (p_metrics->>'extraPages')::integer;
  else
    v_errors := v_errors || to_jsonb('extraPages must be a non-negative integer'::text);
  end if;

  if jsonb_typeof(p_metrics->'falseRefusals') = 'number' and (p_metrics->>'falseRefusals') ~ '^[0-9]{1,6}$' then
    v_false_refusals := (p_metrics->>'falseRefusals')::integer;
  else
    v_errors := v_errors || to_jsonb('falseRefusals must be a non-negative integer'::text);
  end if;

  if (p_metrics ? 'negativeTotal') <> (p_metrics ? 'negativeRejected') then
    v_errors := v_errors || to_jsonb('negativeTotal_and_negativeRejected_must_be_paired'::text);
  end if;
  if p_metrics ? 'negativeTotal' then
    if not (jsonb_typeof(p_metrics->'negativeTotal') = 'number' and (p_metrics->>'negativeTotal') ~ '^[0-9]{1,6}$') then
      v_errors := v_errors || to_jsonb('negativeTotal must be a non-negative integer'::text);
    end if;
  end if;
  if p_metrics ? 'negativeRejected' then
    if not (jsonb_typeof(p_metrics->'negativeRejected') = 'number' and (p_metrics->>'negativeRejected') ~ '^[0-9]{1,6}$') then
      v_errors := v_errors || to_jsonb('negativeRejected must be a non-negative integer'::text);
    elsif (p_metrics ? 'negativeTotal') and (p_metrics->>'negativeTotal') ~ '^[0-9]{1,6}$'
          and (p_metrics->>'negativeRejected')::integer > (p_metrics->>'negativeTotal')::integer then
      v_errors := v_errors || to_jsonb('negativeRejected cannot exceed negativeTotal'::text);
    end if;
  end if;

  if p_passed is true and jsonb_array_length(v_errors) = 0 then
    if v_passed_cases <> v_total or v_wrong_top <> 0 or v_extra <> 0 or v_false_refusals <> 0 then
      v_errors := v_errors || to_jsonb('metrics_do_not_satisfy_pass_gate'::text);
    end if;
    if (p_metrics ? 'negativeTotal') and (p_metrics ? 'negativeRejected')
       and (p_metrics->>'negativeRejected')::integer <> (p_metrics->>'negativeTotal')::integer then
      v_errors := v_errors || to_jsonb('negative_slice_not_fully_rejected'::text);
    end if;
  end if;

  return jsonb_build_object('valid', jsonb_array_length(v_errors) = 0, 'errors', v_errors);
end $$;
revoke all on function course_ai.validate_eval_metrics_json(jsonb, boolean) from public, anon, authenticated, service_role;

-- 5. Record a trusted evaluation run for a validated draft (evaluator-only + aal2 + four-eyes + live binding).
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
  -- Fail closed to null for non-admins before validating any input (ADM-01).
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
     or length(v_reason) not between 1 and 500 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  if not course_ai.step_up_verified(p_step_up_confirmed) then
    return jsonb_build_object('error', 'step_up_required');
  end if;

  v_metrics_check := course_ai.validate_eval_metrics_json(p_metrics_json, p_passed);
  if not (v_metrics_check->>'valid')::boolean then
    return jsonb_build_object('error', 'validation_failed', 'errors', v_metrics_check->'errors');
  end if;

  -- Canonical lock order: active_configs (environment) -> config_revisions -> admin_roles/endpoint_approvals FOR SHARE.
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

  -- Re-verify active evaluator role under FOR SHARE lock against concurrent revocation.
  perform 1 from course_ai.admin_roles
    where user_id = v_uid and active is true and revoked_at is null and role = 'evaluator' for share;
  if not found or course_ai.admin_actor_role('ai.eval.record') is null then
    return null;
  end if;

  if v_rev.status <> 'validated' or not v_rev.validation_passed then
    return jsonb_build_object('error', 'validation_required');
  end if;

  -- Four-eyes separation of duties: evaluator cannot attest a draft they created or edited.
  if v_uid = v_rev.created_by or v_uid = v_rev.updated_by then
    return jsonb_build_object('error', 'separation_of_duties_violation');
  end if;

  if v_active.generation is distinct from p_expected_generation then
    return jsonb_build_object('error', 'conflict', 'currentGeneration', v_active.generation);
  end if;

  -- Lock referenced endpoint approvals FOR SHARE and re-validate live policy & binding.
  perform 1 from course_ai.endpoint_approvals where endpoint_id in (
    v_rev.config_json #>> '{routing,routineTutorEndpointId}',
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}'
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
    -- A failing evaluation invalidates any prior publishable attestation immediately.
    -- Passing runs alone do NOT unlock publish; an explicit independent 'approved' release decision is required.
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

-- 6. Submit independent release approval or rejection (evaluator-only + aal2 + four-eyes).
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
     or length(v_rationale) not between 1 and 500 then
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
    v_rev.config_json #>> '{routing,routineTutorBackupEndpointId}'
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
    -- Only an explicit four-eyes 'approved' decision backed by a matching passing evaluation unlocks publish.
    update course_ai.config_revisions
       set evaluated_binding = v_live_binding,
           evaluated_generation = v_active.generation,
           passing_report_sha256 = v_eval.report_digest
     where revision_id = v_rev.revision_id;
  else
    -- Rejection immediately clears publishable evaluation evidence on the draft.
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

-- 7. Read-only governance history for a specific revision (any admin with ai.config.read).
create or replace function course_ai.admin_list_release_governance(
  p_revision_id uuid,
  p_limit integer default 25
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor jsonb := course_ai.admin_actor_role('ai.config.read');
  v_rev course_ai.config_revisions;
  v_active course_ai.active_configs;
  v_live_binding text;
  v_evals jsonb;
  v_approvals jsonb;
begin
  if v_actor is null then
    return null;
  end if;
  if p_revision_id is null or p_limit is null or p_limit < 1 or p_limit > 100 then
    return jsonb_build_object('error', 'invalid_request');
  end if;

  select * into v_rev from course_ai.config_revisions where revision_id = p_revision_id;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  select * into v_active from course_ai.active_configs where environment = v_rev.environment;
  v_live_binding := course_ai.review_binding(v_rev, v_active.generation);

  select coalesce(jsonb_agg(item order by created_at desc), '[]'::jsonb) into v_evals
    from (
      select created_at, jsonb_build_object(
        'evaluationRunId', evaluation_run_id,
        'draftRevision', draft_revision,
        'reviewBinding', review_binding,
        'baseGeneration', base_generation,
        'corpusId', corpus_id,
        'corpusDigest', corpus_digest,
        'scorerVersion', scorer_version,
        'metrics', metrics_json,
        'reportDigest', report_digest,
        'passed', passed,
        'reason', reason,
        'recordedRole', recorded_role,
        'createdAt', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) as item
      from course_ai.evaluation_runs
      where revision_id = v_rev.revision_id
      order by created_at desc
      limit p_limit
    ) sub;

  select coalesce(jsonb_agg(item order by created_at desc), '[]'::jsonb) into v_approvals
    from (
      select created_at, jsonb_build_object(
        'approvalId', approval_id,
        'draftRevision', draft_revision,
        'reviewBinding', review_binding,
        'baseGeneration', base_generation,
        'evaluationRunId', evaluation_run_id,
        'decision', decision,
        'rationale', rationale,
        'approverRole', approver_role,
        'createdAt', to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      ) as item
      from course_ai.release_approvals
      where revision_id = v_rev.revision_id
      order by created_at desc
      limit p_limit
    ) sub;

  return jsonb_build_object(
    'actorRole', v_actor->>'role',
    'revisionId', v_rev.revision_id,
    'environment', v_rev.environment,
    'versionNumber', v_rev.version_number,
    'draftRevision', v_rev.draft_revision,
    'status', v_rev.status,
    'activeGeneration', v_active.generation,
    'liveReviewBinding', v_live_binding,
    'evaluatedBinding', v_rev.evaluated_binding,
    'evaluatedGeneration', v_rev.evaluated_generation,
    'passingReportSha256', v_rev.passing_report_sha256,
    'reviewCurrent', coalesce(course_ai.review_current(v_rev) and v_rev.evaluated_generation = v_active.generation, false),
    'evaluationRuns', v_evals,
    'releaseApprovals', v_approvals
  );
end $$;
revoke all on function course_ai.admin_list_release_governance(uuid, integer) from public, anon, service_role;
grant execute on function course_ai.admin_list_release_governance(uuid, integer) to authenticated;

-- 8. Thin SECURITY INVOKER public PostgREST RPC wrappers (authenticated only).
create or replace function public.course_ai_admin_record_evaluation_run(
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
language sql security invoker set search_path = '' as $$
  select course_ai.admin_record_evaluation_run(
    p_revision_id, p_expected_generation, p_expected_binding,
    p_corpus_id, p_corpus_digest, p_scorer_version,
    p_metrics_json, p_report_digest, p_passed, p_step_up_confirmed, p_reason
  )
$$;
revoke all on function public.course_ai_admin_record_evaluation_run(uuid, bigint, text, text, text, text, jsonb, text, boolean, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_record_evaluation_run(uuid, bigint, text, text, text, text, jsonb, text, boolean, boolean, text) to authenticated;

create or replace function public.course_ai_admin_record_release_approval(
  p_revision_id uuid,
  p_expected_generation bigint,
  p_expected_binding text,
  p_evaluation_run_id uuid,
  p_decision text,
  p_step_up_confirmed boolean,
  p_rationale text
) returns jsonb
language sql security invoker set search_path = '' as $$
  select course_ai.admin_record_release_approval(
    p_revision_id, p_expected_generation, p_expected_binding,
    p_evaluation_run_id, p_decision, p_step_up_confirmed, p_rationale
  )
$$;
revoke all on function public.course_ai_admin_record_release_approval(uuid, bigint, text, uuid, text, boolean, text) from public, anon, service_role;
grant execute on function public.course_ai_admin_record_release_approval(uuid, bigint, text, uuid, text, boolean, text) to authenticated;

create or replace function public.course_ai_admin_list_release_governance(
  p_revision_id uuid,
  p_limit integer default 25
) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select course_ai.admin_list_release_governance(p_revision_id, p_limit)
$$;
revoke all on function public.course_ai_admin_list_release_governance(uuid, integer) from public, anon, service_role;
grant execute on function public.course_ai_admin_list_release_governance(uuid, integer) to authenticated;
