-- GetStudy AI Core v5.1 (PR 3 — F08) — pgTAP Receipt Schema & Prompt Contract Version Compatibility Suite
-- Verifies:
--   1. Both new public wrappers are strictly SECURITY INVOKER and executable ONLY by service_role.
--   2. Legacy v1 staging + minting RPCs remain intact and produce honest defaults (`v1`, `prompt-v1`).
--   3. v2 staging RPC enforces contract immutability across probes (rejects mid-run schema/prompt drift).
--   4. v2 mint RPC binds `schema_version = 'v2'` and `prompt_contract_version = 'prompt-v5.1-v2'` into
--      the immutable receipt row and `digest_sha256`.
--   5. Append-only immutability trigger still forbids UPDATE/DELETE on v2 receipts.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(14);

-- 1. Wrapper privilege & SECURITY INVOKER invariants
select ok(
  (select count(*) = 2 and bool_and(
     has_function_privilege('service_role', oid, 'EXECUTE')
     and not has_function_privilege('authenticated', oid, 'EXECUTE')
     and not has_function_privilege('anon', oid, 'EXECUTE')
     and not prosecdef
   )
   from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname in (
       'course_ai_service_record_qualification_probe_v2',
       'course_ai_service_mint_qualification_receipt_v2'
     )),
  'v2 receipt staging & minting wrappers are strictly service_role SECURITY INVOKER (F08)'
);

-- Seed actor user & endpoint approval
insert into auth.users (id, email, created_at, is_anonymous, raw_user_meta_data) values
  ('b3000000-0000-4000-8000-000000000001', 'pr3-owner@getstudy.app', now(), false, '{}');

insert into course_ai.endpoint_approvals (
  endpoint_id, provider, exact_endpoint_slug, model_revision, modality, capability_class,
  region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
  input_nano_usd_per_token, output_nano_usd_per_token,
  max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
) values (
  'ep-pr3-luna-test', 'OpenAI', 'OpenAI', 'openai/gpt-6-luna', 'text', 'routine_tutor',
  'global', 'zdr_0d', true, false, true,
  100, 500, 60, 100000, 10, 'approved', 'pr3-test', now(), now() + interval '30 days'
);

-- 2. Legacy v1 RPC remains backward compatible and records honest defaults ('v1', 'prompt-v1')
set local role service_role;
select public.course_ai_service_record_qualification_probe(
  null, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_1',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('a', 64), 'standard_zdr', null, 'none'
) as v1_p1 \gset
select public.course_ai_service_record_qualification_probe(
  (:'v1_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_2',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('a', 64), 'standard_zdr', null, 'none'
) as v1_p2 \gset
select public.course_ai_service_record_qualification_probe(
  (:'v1_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_3',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('a', 64), 'standard_zdr', null, 'none'
) as v1_p3 \gset

select public.course_ai_service_mint_qualification_receipt(
  (:'v1_p1'::jsonb->>'runId')::uuid,
  '{"schemaVersion":"endpoint-capability-v1","strictJsonSchemaSupported":true,"temperatureSupported":false,"reasoningMode":"optional","reasoningEffortSupported":true,"minReasoningBudgetTokens":256,"maxOutputTokens":2400,"maxInputContextTokens":128000,"providerTimeoutMs":14000,"measuredTokensPerSec":95}'::jsonb
) as v1_mint \gset

reset role;
select is(
  (select schema_version || ':' || prompt_contract_version
     from course_ai.endpoint_qualification_receipts
    where receipt_id = (:'v1_mint'::jsonb->>'receiptId')::uuid),
  'v1:prompt-v1',
  'legacy v1 mint preserves honest v1:prompt-v1 defaults without retroactive v2 claims'
);

-- 3. v2 RPC stages probe_1 with schema_version='v2', prompt_contract_version='prompt-v5.1-v2'
set local role service_role;
select public.course_ai_service_record_qualification_probe_v2(
  null, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_1',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
  'v2', 'prompt-v5.1-v2'
) as v2_p1 \gset

select is(:'v2_p1'::jsonb->>'schemaVersion', 'v2', 'v2 probe_1 returns schemaVersion=v2');
select is(:'v2_p1'::jsonb->>'promptContractVersion', 'prompt-v5.1-v2', 'v2 probe_1 returns promptContractVersion=prompt-v5.1-v2');

-- 4. Reject invalid schema_version or mid-run contract drift
select is(
  (public.course_ai_service_record_qualification_probe_v2(
    null, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_1',
    '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
    'v99', 'prompt-v5.1-v2'
  ))->>'error',
  'invalid_request',
  'invalid schema_version rejected'
);

select is(
  (public.course_ai_service_record_qualification_probe_v2(
    null, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_1',
    '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
    '   ', 'prompt-v5.1-v2'
  ))->>'error',
  'invalid_request',
  'explicit blank schema_version rejected fail-closed (never silently upgraded to v2)'
);

select is(
  (public.course_ai_service_record_qualification_probe_v2(
    (:'v2_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_2',
    '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
    'v1', 'prompt-v5.1-v2'
  ))->>'error',
  'qualification_run_contract_mismatch',
  'mid-run schema_version drift rejected fail-closed'
);

select is(
  (public.course_ai_service_record_qualification_probe_v2(
    (:'v2_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_2',
    '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
    'v2', 'prompt-v5.1-other'
  ))->>'error',
  'qualification_run_contract_mismatch',
  'mid-run prompt_contract_version drift rejected fail-closed'
);

-- Complete probe_2 and probe_3 under matching v2 contract and mint v2 receipt
select public.course_ai_service_record_qualification_probe_v2(
  (:'v2_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_2',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
  'v2', 'prompt-v5.1-v2'
) as v2_p2 \gset
select public.course_ai_service_record_qualification_probe_v2(
  (:'v2_p1'::jsonb->>'runId')::uuid, 'ep-pr3-luna-test', 'b3000000-0000-4000-8000-000000000001', 'probe_3',
  '{"passed":true}'::jsonb, 'OpenAI', 'global', false, repeat('b', 64), 'standard_zdr', null, 'none',
  'v2', 'prompt-v5.1-v2'
) as v2_p3 \gset

select public.course_ai_service_mint_qualification_receipt_v2(
  (:'v2_p1'::jsonb->>'runId')::uuid,
  '{"schemaVersion":"endpoint-capability-v1","strictJsonSchemaSupported":true,"temperatureSupported":false,"reasoningMode":"optional","reasoningEffortSupported":true,"minReasoningBudgetTokens":256,"maxOutputTokens":2400,"maxInputContextTokens":128000,"providerTimeoutMs":14000,"measuredTokensPerSec":95}'::jsonb
) as v2_mint \gset

select is(:'v2_mint'::jsonb->>'schemaVersion', 'v2', 'mint_v2 returns schemaVersion=v2');
select is(:'v2_mint'::jsonb->>'promptContractVersion', 'prompt-v5.1-v2', 'mint_v2 returns promptContractVersion=prompt-v5.1-v2');
select ok(
  (:'v2_mint'::jsonb->>'digestSha256') ~ '^[0-9a-f]{64}$'
  and (:'v2_mint'::jsonb->>'digestSha256') <> (:'v1_mint'::jsonb->>'digestSha256'),
  'v2 receipt mints distinct 64-hex digest binding schema_version & prompt_contract_version'
);

reset role;
select is(
  (select schema_version || ':' || prompt_contract_version
     from course_ai.endpoint_qualification_receipts
    where receipt_id = (:'v2_mint'::jsonb->>'receiptId')::uuid),
  'v2:prompt-v5.1-v2',
  'persisted v2 receipt row records exact schema_version and prompt_contract_version'
);

-- 5. Immutability trigger still blocks UPDATE and DELETE on v2 receipts
select throws_ok(
  format('update course_ai.endpoint_qualification_receipts set schema_version = ''v1'' where receipt_id = %L', :'v2_mint'::jsonb->>'receiptId'),
  'P0001',
  'course_ai.endpoint_qualification_receipts is append-only and immutable',
  'v2 receipt cannot be mutated via UPDATE'
);
select throws_ok(
  format('delete from course_ai.endpoint_qualification_receipts where receipt_id = %L', :'v2_mint'::jsonb->>'receiptId'),
  'P0001',
  'course_ai.endpoint_qualification_receipts is append-only and immutable',
  'v2 receipt cannot be deleted via DELETE'
);

select * from finish();
rollback;
