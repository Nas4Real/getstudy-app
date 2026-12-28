begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(33);

-- Ensure emergency inference kill switches are explicitly enabled for this transactional test
update course_ai.emergency_controls
   set disabled = false
 where control_key in ('global_ai_disabled', 'external_inference_disabled');

create temp table _wf_ctx (
  p_now text,
  p_next text,
  u1 uuid,
  u2 uuid,
  u3 uuid,
  run1 uuid,
  run2 uuid,
  env1 uuid,
  env2 uuid,
  env3 uuid,
  att1 uuid,
  att2 uuid,
  att3 uuid,
  att4 uuid
);
insert into _wf_ctx (p_now, p_next, u1, u2, u3, run1, run2)
values (
  to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM'),
  to_char((date_trunc('month', clock_timestamp() at time zone 'UTC') + interval '1 month'), 'YYYY-MM'),
  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
);

-- Deactivate any pre-existing active policy for current UTC period inside this rolled-back transaction
update course_ai.budget_policies
   set active = false
 where period_key = (select p_now from _wf_ctx) and active;

-- Seed two approved private-data endpoints (solver + independent critic) + 1 unapproved private-data endpoint
insert into course_ai.endpoint_approvals (
  endpoint_id, provider, model_revision, modality, capability_class,
  region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
  input_nano_usd_per_token, output_nano_usd_per_token,
  max_rpm, max_tpm, max_concurrency,
  approval_status, approved_by, approved_at, expires_at
) values
(
  'ep-wf-solver', 'DeepInfra', 'qwen/qwen4-35b-a3b', 'vision', 'vision_tutor',
  'global', 'zdr', true, false, true,
  1000, 2000,
  60, 500000, 10,
  'approved', 'owner-test', clock_timestamp(), clock_timestamp() + interval '30 days'
),
(
  'ep-wf-critic', 'Together', 'deepseek/deepseek-v4.1-flash-1214', 'vision', 'decision',
  'global', 'zdr', true, false, true,
  1000, 2000,
  60, 500000, 10,
  'approved', 'owner-test', clock_timestamp(), clock_timestamp() + interval '30 days'
),
(
  'ep-wf-no-priv', 'DeepInfra', 'qwen/qwen4-35b-a3b', 'vision', 'vision_tutor',
  'global', 'zdr', true, false, false,
  1000, 2000,
  60, 500000, 10,
  'approved', 'owner-test', clock_timestamp(), clock_timestamp() + interval '30 days'
);

-- Budget policy: global = 15000 micro-USD, student_pool = 12000, default_account = 10000
insert into course_ai.budget_policies (
  period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
  default_account_cap_micro_usd, active, approved_by, runtime_environment
) values ((select p_now from _wf_ctx), 15000, 12000, 3000, 10000, true, 'owner-test', 'local');

-- 1. Unapproved private_data_approved=false endpoint is rejected before reservation
select is(
  (course_ai.reserve_workflow_envelope(
    (select u1 from _wf_ctx), (select run1 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('0', 64), 'wf-no-priv',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-no-priv','capability','vision_tutor','estInputTokens',100,'estOutputTokens',100)
    )
  ))->>'error',
  'endpoint_not_approved',
  '1. Endpoint with private_data_approved=false is rejected'
);

-- 2. Whole-workflow shortage blocks BEFORE solver dispatch (solver = 6000 fits, solver+critic = 11000 > 10000 account cap!)
select is(
  (course_ai.reserve_workflow_envelope(
    (select u1 from _wf_ctx), (select run1 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('a', 64), 'wf-too-big',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',2000,'estOutputTokens',2000),
      jsonb_build_object('stageName','critic_v2','endpointId','ep-wf-critic','capability','decision','estInputTokens',1000,'estOutputTokens',2000)
    )
  ))->>'error',
  'account_budget_exhausted',
  '2. Whole-workflow shortage (11000 > 10000) denies reservation before solver dispatch'
);

-- 3. Zero exposure leaked after failed reservation
select is(
  course_ai.current_exposure_micro_usd((select p_now from _wf_ctx), (select u1 from _wf_ctx), null),
  0::bigint,
  '3. Failed envelope reservation leaves 0 exposure'
);

-- 4. Valid whole-workflow reservation (solver=3000 + critic=3000 = 6000 <= 10000)
with r as (
  select course_ai.reserve_workflow_envelope(
    (select u1 from _wf_ctx), (select run1 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('b', 64), 'wf-ok-1',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',1000,'estOutputTokens',1000),
      jsonb_build_object('stageName','critic_v2','endpointId','ep-wf-critic','capability','decision','estInputTokens',1000,'estOutputTokens',1000)
    )
  ) as res
)
update _wf_ctx set env1 = ((select res from r)->>'envelopeId')::uuid;

select is(
  course_ai.current_exposure_micro_usd((select p_now from _wf_ctx), (select u1 from _wf_ctx), null),
  6000::bigint,
  '4. Valid workflow envelope reserves exact 6000 micro-USD exposure'
);

-- 5. Exact idempotent replay returns same envelopeId with idempotent=true and no double-count
select is(
  (course_ai.reserve_workflow_envelope(
    (select u1 from _wf_ctx), (select run1 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('b', 64), 'wf-ok-1',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',1000,'estOutputTokens',1000),
      jsonb_build_object('stageName','critic_v2','endpointId','ep-wf-critic','capability','decision','estInputTokens',1000,'estOutputTokens',1000)
    )
  ))->>'idempotent',
  'true',
  '5. Exact idempotent envelope replay returns idempotent=true'
);

-- 6. Conflicting payload on same (user_id, idempotency_key) fails closed with idempotency_conflict
select is(
  (course_ai.reserve_workflow_envelope(
    (select u1 from _wf_ctx), (select run1 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('c', 64), 'wf-ok-1',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',1000,'estOutputTokens',1000)
    )
  ))->>'error',
  'idempotency_conflict',
  '6. Different payload_sha256 on same idempotency_key returns idempotency_conflict'
);

-- 7. Atomic parent -> child leaf conversion preserves EXACT 6000 exposure (zero double-counting!)
with c as (
  select course_ai.convert_envelope_to_leaf_attempt(
    (select env1 from _wf_ctx), (select u1 from _wf_ctx), 0, 'solver',
    'ep-wf-solver', 'vision_tutor', repeat('d', 64), 'wf-ok-1:stage0',
    1000, 1000, null
  ) as res
)
update _wf_ctx set att1 = ((select res from c)->>'attemptId')::uuid;

select is(
  course_ai.current_exposure_micro_usd((select p_now from _wf_ctx), (select u1 from _wf_ctx), null),
  6000::bigint,
  '7. Parent-to-child conversion keeps exact 6000 micro-USD exposure (zero double-count)'
);

select is(
  course_ai.current_exposure_micro_usd((select p_next from _wf_ctx), (select u1 from _wf_ctx), null),
  6000::bigint,
  '7b. Open workflow envelope unclaimed hold + reserved child leaf cross UTC billing boundary conservatively'
);

-- 8. Converting more than remaining unclaimed (3000) is denied
select is(
  (course_ai.convert_envelope_to_leaf_attempt(
    (select env1 from _wf_ctx), (select u1 from _wf_ctx), 1, 'critic_v2',
    'ep-wf-critic', 'decision', repeat('e', 64), 'wf-ok-1:stage1-too-big',
    2000, 2000, null
  ))->>'error',
  'envelope_insufficient_unclaimed',
  '8. Leaf conversion exceeding unclaimed parent hold is denied'
);

-- 9. Claim & settle leaf 0 for LESS than reserved (actual = 1500 vs 3000 reserved) -> exposure drops to 1500 + 3000 = 4500
select is(
  (course_ai.claim_envelope_leaf_dispatch((select env1 from _wf_ctx), (select att1 from _wf_ctx), (select u1 from _wf_ctx)))->>'state',
  'sending',
  '9. Child leaf attempt transitions cleanly via claim_envelope_leaf_dispatch'
);

select is(
  (course_ai.settle_envelope_leaf(
    (select env1 from _wf_ctx), (select att1 from _wf_ctx), 'rcpt-wf-1',
    500, 500, 'settled', 200, null, 1500, 'qwen/qwen4-35b-a3b', 0, 200
  ))->>'settledMicroUsd',
  '1500',
  '10. settle_envelope_leaf settles exact 1500 micro-USD with telemetry'
);

select is(
  course_ai.current_exposure_micro_usd((select p_now from _wf_ctx), (select u1 from _wf_ctx), null),
  4500::bigint,
  '11. Exposure equals 1500 settled + 3000 unclaimed = 4500'
);

-- 12-15. Convert leaf 1, claim it, mark UNCERTAIN, call release_unused_envelope -> uncertain hold RETAINED!
with c2 as (
  select course_ai.convert_envelope_to_leaf_attempt(
    (select env1 from _wf_ctx), (select u1 from _wf_ctx), 1, 'critic_v2',
    'ep-wf-critic', 'decision', repeat('f', 64), 'wf-ok-1:stage1',
    500, 500, null
  ) as res
)
update _wf_ctx set att2 = ((select res from c2)->>'attemptId')::uuid;

select is(
  (course_ai.claim_envelope_leaf_dispatch((select env1 from _wf_ctx), (select att2 from _wf_ctx), (select u1 from _wf_ctx)))->>'state',
  'sending',
  '12. Second leaf attempt claimed cleanly'
);

select is(
  (course_ai.settle_envelope_leaf(
    (select env1 from _wf_ctx), (select att2 from _wf_ctx), null,
    0, 0, 'uncertain', 504, null, null, null, null, null
  ))->>'state',
  'uncertain_quarantined',
  '13. Second leaf transitions to uncertain_quarantined'
);

select is(
  (course_ai.release_unused_envelope((select env1 from _wf_ctx), (select u1 from _wf_ctx)))->>'releasedUnclaimedMicroUsd',
  '1500',
  '14. release_unused_envelope releases only unclaimed 1500 micro-USD'
);

select is(
  course_ai.current_exposure_micro_usd((select p_now from _wf_ctx), (select u1 from _wf_ctx), null),
  3000::bigint,
  '15. Uncertain leaf hold (1500) + settled leaf (1500) = 3000 RETAINED after envelope release'
);

-- 16-19. Actual-over-reserve records REAL charge (never clamps) AND halts parent envelope!
with r2 as (
  select course_ai.reserve_workflow_envelope(
    (select u2 from _wf_ctx), (select run2 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('1', 64), 'wf-over-1',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',1000,'estOutputTokens',1000),
      jsonb_build_object('stageName','solver_retry','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',1000,'estOutputTokens',1000)
    )
  ) as res
)
update _wf_ctx set env2 = ((select res from r2)->>'envelopeId')::uuid;

with c3 as (
  select course_ai.convert_envelope_to_leaf_attempt(
    (select env2 from _wf_ctx), (select u2 from _wf_ctx), 0, 'solver',
    'ep-wf-solver', 'vision_tutor', repeat('2', 64), 'wf-over-1:stage0',
    1000, 1000, null
  ) as res
)
update _wf_ctx set att3 = ((select res from c3)->>'attemptId')::uuid;

select is(
  (course_ai.claim_envelope_leaf_dispatch((select env2 from _wf_ctx), (select att3 from _wf_ctx), (select u2 from _wf_ctx)))->>'state',
  'sending',
  '16. Over-reserve test leaf claimed cleanly'
);

select is(
  (course_ai.settle_envelope_leaf(
    (select env2 from _wf_ctx), (select att3 from _wf_ctx), 'rcpt-over-1',
    2000, 2000, 'settled', 200, null, 6000, 'qwen/qwen4-35b-a3b', 0, 1000
  ))->>'envelopeHaltedOverReserve',
  'true',
  '17. Over-reserve settlement records real 6000 charge and sets envelopeHaltedOverReserve=true'
);

select is(
  (course_ai.convert_envelope_to_leaf_attempt(
    (select env2 from _wf_ctx), (select u2 from _wf_ctx), 1, 'solver_retry',
    'ep-wf-solver', 'vision_tutor', repeat('3', 64), 'wf-over-1:stage1',
    500, 500, null
  ))->>'error',
  'envelope_halted_over_reserve',
  '18. Halted over-reserve envelope blocks all subsequent leaf dispatches'
);

select is(
  (course_ai.settle_envelope_leaf(
    (select env2 from _wf_ctx), (select att3 from _wf_ctx), 'rcpt-over-1',
    2000, 2000, 'settled', 200, null, 6000, 'qwen/qwen4-35b-a3b', 0, 1000
  ))->>'idempotent',
  'true',
  '19. Duplicate receipt replay on settle_envelope_leaf returns idempotent=true'
);

-- Re-enable external_inference_disabled and ep-wf-solver after test 17's intentional over-reserve circuit breaker trip
update course_ai.emergency_controls set disabled = false where control_key = 'external_inference_disabled';
update course_ai.endpoint_approvals set approval_status = 'approved' where endpoint_id in ('ep-wf-solver', 'ep-wf-critic');

-- 20-26. Gate A parity guards (S3-F3): invalid_period, invalid_reserve, expired quota fallback, ai_paused across reserve/convert/claim, and closed-envelope claim guard
select is(
  (course_ai.reserve_workflow_envelope(
    (select u3 from _wf_ctx), null, 'solve_vision_with_v2',
    'student_pool', (select p_next from _wf_ctx), repeat('4', 64), 'wf-bad-period',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',100,'estOutputTokens',100)
    )
  ))->>'error',
  'invalid_period',
  '20. Non-current UTC period_key is rejected with invalid_period'
);

select is(
  (course_ai.reserve_workflow_envelope(
    (select u3 from _wf_ctx), null, 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('5', 64), 'wf-zero-reserve',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',0,'estOutputTokens',0)
    )
  ))->>'error',
  'invalid_reserve',
  '21. Zero-reserve stage is rejected with invalid_reserve'
);

-- Expired account_quotas override (12000 cap expired 1 hour ago) must fall back to default_account_cap (10000) -> 11000 denied!
insert into course_ai.account_quotas (user_id, period_key, cap_micro_usd, ai_paused, expires_at)
values ((select u3 from _wf_ctx), (select p_now from _wf_ctx), 12000, false, clock_timestamp() - interval '1 hour');

select is(
  (course_ai.reserve_workflow_envelope(
    (select u3 from _wf_ctx), null, 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('6', 64), 'wf-expired-quota',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',2000,'estOutputTokens',2000),
      jsonb_build_object('stageName','critic_v2','endpointId','ep-wf-critic','capability','decision','estInputTokens',1000,'estOutputTokens',2000)
    )
  ))->>'error',
  'account_budget_exhausted',
  '22. Expired account_quotas override falls back to default_account_cap_micro_usd'
);

-- Open envelope for u3, convert leaf 0, then test closed-envelope claim guard & ai_paused guards
with r3 as (
  select course_ai.reserve_workflow_envelope(
    (select u3 from _wf_ctx), null, 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('7', 64), 'wf-u3-open',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',500,'estOutputTokens',500),
      jsonb_build_object('stageName','critic_v2','endpointId','ep-wf-critic','capability','decision','estInputTokens',500,'estOutputTokens',500)
    )
  ) as res
)
update _wf_ctx set env3 = ((select res from r3)->>'envelopeId')::uuid;

with c4 as (
  select course_ai.convert_envelope_to_leaf_attempt(
    (select env3 from _wf_ctx), (select u3 from _wf_ctx), 0, 'solver',
    'ep-wf-solver', 'vision_tutor', repeat('8', 64), 'wf-u3-open:stage0',
    500, 500, null
  ) as res
)
update _wf_ctx set att4 = ((select res from c4)->>'attemptId')::uuid;

-- Pause u3 account: blocks reserve, convert, AND claim!
update course_ai.account_quotas
   set ai_paused = true
 where user_id = (select u3 from _wf_ctx) and period_key = (select p_now from _wf_ctx);

select is(
  (course_ai.reserve_workflow_envelope(
    (select u3 from _wf_ctx), null, 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('a', 64), 'wf-u3-paused',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',100,'estOutputTokens',100)
    )
  ))->>'error',
  'account_ai_paused',
  '23. Paused account_quotas.ai_paused denies reserve_workflow_envelope'
);

select is(
  (course_ai.convert_envelope_to_leaf_attempt(
    (select env3 from _wf_ctx), (select u3 from _wf_ctx), 1, 'critic_v2',
    'ep-wf-critic', 'decision', repeat('b', 64), 'wf-u3-open:stage1-paused',
    200, 200, null
  ))->>'error',
  'account_ai_paused',
  '24. Paused account_quotas.ai_paused denies convert_envelope_to_leaf_attempt'
);

select is(
  (course_ai.claim_envelope_leaf_dispatch((select env3 from _wf_ctx), (select att4 from _wf_ctx), (select u3 from _wf_ctx)))->>'error',
  'account_ai_paused',
  '25. Paused account_quotas.ai_paused denies claim_envelope_leaf_dispatch and releases leaf'
);

-- Unpause u3, convert stage 1, close envelope via release_unused_envelope, then verify claim is blocked with envelope_closed!
update course_ai.account_quotas
   set ai_paused = false
 where user_id = (select u3 from _wf_ctx) and period_key = (select p_now from _wf_ctx);

with c5 as (
  select course_ai.convert_envelope_to_leaf_attempt(
    (select env3 from _wf_ctx), (select u3 from _wf_ctx), 1, 'critic_v2',
    'ep-wf-critic', 'decision', repeat('c', 64), 'wf-u3-open:stage1-closed',
    200, 200, null
  ) as res
)
update _wf_ctx set att4 = ((select res from c5)->>'attemptId')::uuid;

select is(
  (course_ai.release_unused_envelope((select env3 from _wf_ctx), (select u3 from _wf_ctx)))->>'state',
  'closed',
  '26. release_unused_envelope closes parent envelope cleanly'
);

select is(
  (course_ai.claim_envelope_leaf_dispatch((select env3 from _wf_ctx), (select att4 from _wf_ctx), (select u3 from _wf_ctx)))->>'error',
  'envelope_closed',
  '27. Closed parent envelope denies claim_envelope_leaf_dispatch on reserved leaf'
);

-- 28. Emergency kill switch denies new workflow envelope reservation immediately
update course_ai.emergency_controls set disabled = true where control_key = 'external_inference_disabled';
select is(
  (course_ai.reserve_workflow_envelope(
    (select u2 from _wf_ctx), (select run2 from _wf_ctx), 'solve_vision_with_v2',
    'student_pool', (select p_now from _wf_ctx), repeat('9', 64), 'wf-kill-switch',
    jsonb_build_array(
      jsonb_build_object('stageName','solver','endpointId','ep-wf-solver','capability','vision_tutor','estInputTokens',100,'estOutputTokens',100)
    )
  ))->>'error',
  'inference_disabled',
  '28. Active external_inference_disabled kill switch denies reserve_workflow_envelope'
);

-- 29-32. Security isolation (T3.6 / F60): authenticated & anon receive 42501 on direct table and RPC access!
set local role authenticated;
select throws_ok(
  $$select * from course_ai.workflow_envelopes$$,
  '42501',
  null,
  '29. authenticated role denied direct SELECT on course_ai.workflow_envelopes (42501)'
);

select throws_ok(
  $$select public.course_ai_reserve_workflow_envelope(gen_random_uuid(), null, 'x', 'student_pool', '2026-12', repeat('a',64), 'k', '[]'::jsonb)$$,
  '42501',
  null,
  '30. authenticated role denied direct EXECUTE on public.course_ai_reserve_workflow_envelope (42501)'
);

reset role;
set local role anon;
select throws_ok(
  $$select * from course_ai.workflow_envelope_leaves$$,
  '42501',
  null,
  '31. anon role denied direct SELECT on course_ai.workflow_envelope_leaves (42501)'
);

select throws_ok(
  $$select public.course_ai_claim_envelope_leaf_dispatch(gen_random_uuid(), gen_random_uuid(), gen_random_uuid())$$,
  '42501',
  null,
  '32. anon role denied direct EXECUTE on public.course_ai_claim_envelope_leaf_dispatch (42501)'
);

reset role;
select * from finish();
rollback;
