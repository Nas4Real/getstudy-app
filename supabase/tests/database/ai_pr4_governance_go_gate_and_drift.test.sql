begin;
select plan(12);

-- 1. Privilege & SECURITY INVOKER checks on PR 4 wrappers
select ok(
  has_function_privilege('authenticated', 'public.course_ai_admin_set_release_posture_v2(text,text,boolean,text,text,uuid,boolean,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_admin_set_release_posture_v2(text,text,boolean,text,text,uuid,boolean,boolean)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.course_ai_admin_set_release_posture_v2(text,text,boolean,text,text,uuid,boolean,boolean)', 'EXECUTE'),
  'F07: admin_set_release_posture_v2 wrapper grants execute strictly to authenticated'
);

select ok(
  has_function_privilege('service_role', 'public.course_ai_service_check_continuous_go_drift(text,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.course_ai_service_check_continuous_go_drift(text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.course_ai_service_check_continuous_go_drift(text,text)', 'EXECUTE'),
  'F14: service_check_continuous_go_drift wrapper grants execute strictly to service_role'
);

select is(
  (select count(*) from pg_proc p
   join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('course_ai_admin_set_release_posture_v2', 'course_ai_service_check_continuous_go_drift')
     and p.prosecdef = true),
  0::bigint,
  'PR 4 public wrappers are SECURITY INVOKER'
);

-- Seed valid auth.users, auth.sessions, auth.mfa_factors, course_ai.admin_roles,
-- budget_policies (runtime_environment='production'), qualified endpoint, published config & passing eval.
do $$
declare
  v_owner uuid := '8a000000-0000-4000-8000-000000000001';
  v_eval uuid := '8a000000-0000-4000-8000-000000000002';
  v_owner_sess uuid := '8b000000-0000-4000-8000-000000000001';
  v_eval_sess uuid := '8b000000-0000-4000-8000-000000000002';
  v_period text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
  v_qrun_id uuid;
  v_receipt_id uuid;
  v_rev_id uuid;
  v_rev course_ai.config_revisions;
  v_binding text;
  v_cfg jsonb;
  v_cfg_sha text;
begin
  insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
    (v_owner, 'pr4-owner@getstudy.app', now(), false, '{}'),
    (v_eval, 'pr4-eval@getstudy.app', now(), false, '{}');

  insert into auth.sessions (id, user_id, not_after) values
    (v_owner_sess, v_owner, now() + interval '1 hour'),
    (v_eval_sess, v_eval, now() + interval '1 hour');

  insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
    ('8c000000-0000-4000-8000-000000000001', v_owner, 'totp', 'verified', now(), now(), 'pr4-totp-owner'),
    ('8c000000-0000-4000-8000-000000000002', v_eval, 'totp', 'verified', now(), now(), 'pr4-totp-eval');

  insert into course_ai.admin_roles (user_id, role, active, granted_by) values
    (v_owner, 'owner', true, 'pr4-seed'),
    (v_eval, 'evaluator', true, 'pr4-seed');

  update course_ai.emergency_controls
     set disabled = false
   where control_key in ('global_ai_disabled', 'external_inference_disabled');

  update course_ai.budget_policies
     set active = false
   where period_key = v_period;

  insert into course_ai.budget_policies (
    period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
    default_account_cap_micro_usd, daily_probe_cap_micro_usd, active, approved_by, runtime_environment,
    account_rpm, account_tpm, account_concurrency,
    provider_rpm, provider_tpm, provider_concurrency,
    global_rpm, global_tpm, global_concurrency
  ) values (
    v_period, 5000000, 4000000, 1000000, 500000, 250000, true, 'pr4-seed', 'production',
    10, 50000, 2, 60, 500000, 10, 200, 1000000, 20
  );

  insert into course_ai.endpoint_approvals (
    endpoint_id, provider, exact_endpoint_slug, safety_retention, model_revision,
    modality, capability_class, region, retention_policy,
    zdr_enforced, allow_data_collection, private_data_approved,
    input_nano_usd_per_token, output_nano_usd_per_token,
    max_rpm, max_tpm, max_concurrency,
    approval_status, approved_by, approved_at, expires_at
  ) values (
    'ep-pr4-go-test', 'OpenAI', 'openai', false, 'openai/gpt-4o-mini-2024-07-18',
    'text', 'routine_tutor', 'eu-west', 'zero_data_retention',
    true, false, true, 150, 600, 60, 100000, 4,
    'approved', 'pr4-seed', now(), now() + interval '60 days'
  );

  -- Mint a genuine 3-probe server-owned qualification receipt
  v_qrun_id := (course_ai.service_record_qualification_probe(
    null, 'ep-pr4-go-test', v_owner, 'probe_1',
    '{"passed":true,"latencyMs":320}'::jsonb,
    'openai', 'eu-west', false, repeat('b', 64), 'standard_zdr', null, 'none'
  )->>'runId')::uuid;

  perform course_ai.service_record_qualification_probe(
    v_qrun_id, 'ep-pr4-go-test', v_owner, 'probe_2',
    '{"passed":true,"latencyMs":440}'::jsonb
  );
  perform course_ai.service_record_qualification_probe(
    v_qrun_id, 'ep-pr4-go-test', v_owner, 'probe_3',
    '{"passed":true,"latencyMs":390}'::jsonb
  );

  v_receipt_id := (course_ai.service_mint_qualification_receipt(
    v_qrun_id,
    '{"schemaVersion":"endpoint-capability-v1","strictJsonSchemaSupported":true,"temperatureSupported":true,"reasoningMode":"none","reasoningEffortSupported":false,"minReasoningBudgetTokens":0,"maxOutputTokens":1200,"maxInputContextTokens":128000,"providerTimeoutMs":15000,"measuredTokensPerSec":90}'::jsonb,
    '["response_format"]'::jsonb,
    '{}'::jsonb,
    '{"maxProbeMicroUsd":30000}'::jsonb,
    '{"probesPassed":3}'::jsonb,
    30
  )->>'receiptId')::uuid;

  update course_ai.endpoint_approvals
     set qualification_receipt_id = v_receipt_id
   where endpoint_id = 'ep-pr4-go-test';

  v_cfg := jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object(
      'routineTutorEndpointId', 'ep-pr4-go-test',
      'routineTutorBackupEndpointId', null
    ),
    'retrieval', jsonb_build_object(
      'embeddingSpaceId', 'e5-small-v1',
      'denseFallbackEnabled', true,
      'rrfK', 60,
      'maxEvidenceSpans', 6
    ),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.2.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object(
      'accountWritesEnabled', false, 'deepRouteEnabled', false,
      'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false
    )
  );
  v_cfg_sha := encode(sha256(convert_to(v_cfg::text, 'UTF8')), 'hex');

  insert into course_ai.config_revisions (
    environment, version_number, draft_revision, status, config_json, config_sha256,
    validation_passed, validation_errors, passing_report_sha256,
    created_by, updated_by, published_by, published_at
  ) values (
    'production', 9901, 1, 'published', v_cfg, v_cfg_sha,
    true, '[]'::jsonb, repeat('f', 64),
    v_owner, v_owner, v_owner, now()
  )
  returning * into v_rev;

  v_rev_id := v_rev.revision_id;
  v_binding := course_ai.review_binding(v_rev, 1);

  update course_ai.config_revisions
     set evaluated_binding = v_binding,
         evaluated_generation = 1
   where revision_id = v_rev_id;

  update course_ai.active_configs
     set active_revision_id = v_rev_id, generation = 1
   where environment = 'production';

  insert into course_ai.evaluation_runs (
    evaluation_run_id, revision_id, environment, draft_revision, review_binding,
    base_generation, corpus_id, corpus_digest, scorer_version, metrics_json,
    report_digest, passed, reason, recorded_by, recorded_role
  ) values (
    '30000000-0000-4000-8000-0000000000a1', v_rev_id, 'production', 1, v_binding,
    1, 'pr4-go-corpus', repeat('e', 64), 'strict-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('f', 64), true, 'PR 4 GO test eval', v_eval, 'evaluator'
  );
end $$;

-- 2. Legacy 4-arg v1 blocks production GO bypass
set local role authenticated;
set local request.jwt.claims = '{"sub":"8a000000-0000-4000-8000-000000000001","session_id":"8b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';

select is(
  (public.course_ai_admin_set_release_posture('production', 'GO', true, 'legacy bypass attempt'))->>'error',
  'go_gate_v2_required',
  'F07: legacy 4-arg admin_set_release_posture blocks production GO bypass'
);

-- 3. Non-owner evaluator denied GO promotion
set local request.jwt.claims = '{"sub":"8a000000-0000-4000-8000-000000000002","session_id":"8b000000-0000-4000-8000-000000000002","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_set_release_posture_v2(
    'production', 'GO', true, 'non-owner try', repeat('a', 64),
    '30000000-0000-4000-8000-0000000000a1', true, true
  ))->>'error',
  'forbidden',
  'F07: non-owner cannot promote production to GO'
);

-- 4. Owner without step-up confirmation denied GO promotion
set local request.jwt.claims = '{"sub":"8a000000-0000-4000-8000-000000000001","session_id":"8b000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_set_release_posture_v2(
    'production', 'GO', false, 'no step up', repeat('a', 64),
    '30000000-0000-4000-8000-0000000000a1', true, true
  ))->>'error',
  'step_up_required',
  'F07: owner without step-up confirmation receives step_up_required'
);

-- 5. Owner missing commercial hosting attestation & kill-switch drill fails GO gate with explicit failures
with res as (
  select public.course_ai_admin_set_release_posture_v2(
    'production', 'GO', true, 'missing attestations', repeat('a', 64),
    '30000000-0000-4000-8000-0000000000a1', false, false
  ) as d
)
select ok(
  d->>'error' = 'go_gate_failed'
  and (d->'failures') @> '["kill_switch_drill_not_attested","commercial_hosting_attestation_required"]'::jsonb,
  'F07: GO gate rejects missing commercial hosting and kill-switch drill attestations'
) from res;

-- 6. Owner with all 7 server-side conditions satisfied promotes production to GO
select is(
  (public.course_ai_admin_set_release_posture_v2(
    'production', 'GO', true, 'all 7 checks met', repeat('a', 64),
    '30000000-0000-4000-8000-0000000000a1', true, true
  ))->>'posture',
  'GO',
  'F07: owner with all 7 checks satisfied promotes production to GO'
);

-- 7. admin_overview surfaces contract hash and healthy drift status
with ov as (
  select public.course_ai_admin_overview('production') as d
)
select ok(
  (d->'releasePosture'->>'posture') = 'GO'
  and (d->'releasePosture'->>'runtimeContractSha256') = repeat('a', 64)
  and (d->'releasePosture'->>'lastDriftStatus') = 'healthy',
  'F07/F14: admin_overview surfaces GO contract hash and drift status'
) from ov;

-- 8. Continuous drift check passes when contract hash and endpoint receipts are healthy
reset role;
set local role service_role;
with res as (
  select public.course_ai_service_check_continuous_go_drift('production', repeat('a', 64)) as d
)
select ok(
  d->>'driftStatus' = 'healthy' and d->>'reverted' = 'false',
  'F14: continuous drift check stays healthy when contract hash and receipts match'
) from res;

-- 9. Continuous drift check AUTOMATICALLY reverts GO -> CANARY on contract hash drift and emits system audit
with res as (
  select public.course_ai_service_check_continuous_go_drift('production', repeat('9', 64)) as d
)
select ok(
  d->>'driftStatus' = 'drifted_reverted' and d->>'posture' = 'CANARY' and d->>'reverted' = 'true',
  'F14: contract hash drift automatically reverts GO -> CANARY'
) from res;

-- 10. Verify posture in table is now CANARY and system audit event was recorded
reset role;
select ok(
  (select posture = 'CANARY' and last_drift_status = 'drifted_reverted'
     from course_ai.release_posture where environment = 'production')
  and exists (
    select 1 from course_ai.admin_audit_events
     where actor_role = 'system'
       and action = 'release_posture.drift_revert'
       and environment = 'production'
  ),
  'F14: drift revert persisted CANARY posture and appended immutable system audit event'
);

select * from finish();
rollback;
