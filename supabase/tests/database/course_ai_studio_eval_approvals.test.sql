-- pgTAP tests for Phase L3 Slice 7: Trusted Evaluation Runs & Four-Eyes Independent Release Approvals.
begin;
select plan(33);

create temp table _eval_t (k text primary key, val jsonb) on commit drop;
grant all on table _eval_t to authenticated;

-- Actors:
-- owner:      ee111111-1111-4111-8111-111111111111
-- editor:     ee222222-2222-4222-8222-222222222222
-- evaluator:  ee333333-3333-4333-8333-333333333333
-- observer:   ee444444-4444-4444-8444-444444444444
-- student:    ee555555-5555-4555-8555-555555555555
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, is_anonymous)
values
  ('ee111111-1111-4111-8111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner-s7@example.com', '$2a$10$abcdefghijklmnopqrstuu', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false),
  ('ee222222-2222-4222-8222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'editor-s7@example.com', '$2a$10$abcdefghijklmnopqrstuu', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false),
  ('ee333333-3333-4333-8333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'eval-s7@example.com', '$2a$10$abcdefghijklmnopqrstuu', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false),
  ('ee444444-4444-4444-8444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'obs-s7@example.com', '$2a$10$abcdefghijklmnopqrstuu', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false),
  ('ee555555-5555-4555-8555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'stu-s7@example.com', '$2a$10$abcdefghijklmnopqrstuu', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), false);

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('ee111111-1111-4111-8111-aaaaaaaaaaaa', 'ee111111-1111-4111-8111-111111111111', now(), now(), now() + interval '1 hour'),
  ('ee222222-2222-4222-8222-bbbbbbbbbbbb', 'ee222222-2222-4222-8222-222222222222', now(), now(), now() + interval '1 hour'),
  ('ee333333-3333-4333-8333-cccccccccccc', 'ee333333-3333-4333-8333-333333333333', now(), now(), now() + interval '1 hour'),
  ('ee444444-4444-4444-8444-dddddddddddd', 'ee444444-4444-4444-8444-444444444444', now(), now(), now() + interval '1 hour'),
  ('ee555555-5555-4555-8555-eeeeeeeeeeee', 'ee555555-5555-4555-8555-555555555555', now(), now(), now() + interval '1 hour');

insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee111111-1111-4111-8111-ffff00000001', 'ee111111-1111-4111-8111-111111111111', 'totp', 'verified', now(), now(), 'test-totp-secret');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('ee111111-1111-4111-8111-111111111111', 'owner', true, 'test-bootstrap'),
  ('ee222222-2222-4222-8222-222222222222', 'config_editor', true, 'test-bootstrap'),
  ('ee333333-3333-4333-8333-333333333333', 'evaluator', true, 'test-bootstrap'),
  ('ee444444-4444-4444-8444-444444444444', 'observer', true, 'test-bootstrap');

-- 1. Editor creates & validates a draft
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee222222-2222-4222-8222-222222222222","session_id":"ee222222-2222-4222-8222-bbbbbbbbbbbb","role":"authenticated","aal":"aal2"}';

insert into _eval_t values ('draft', course_ai.admin_create_draft('local', jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
  'prompts', jsonb_build_object('courseExplainerVersion', 'v1.0.0'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', false),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
), 'initial candidate'));

insert into _eval_t values ('val', course_ai.admin_validate_draft(((select val->>'revisionId' from _eval_t where k='draft'))::uuid));

select is((select (val->>'valid')::boolean from _eval_t where k='val'), true, 'draft validates cleanly');

-- 2. Non-admin student fails closed to NULL on all Slice 7 RPCs
set local request.jwt.claims = '{"sub":"ee555555-5555-4555-8555-555555555555","session_id":"ee555555-5555-4555-8555-eeeeeeeeeeee","role":"authenticated","aal":"aal2"}';
select is(
  public.course_ai_admin_list_release_governance(((select val->>'revisionId' from _eval_t where k='draft'))::uuid, 25),
  null,
  'student cannot list release governance (returns null)'
);
select is(
  public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'student spoof'
  ),
  null,
  'student cannot record evaluation run (returns null)'
);
select is(
  public.course_ai_admin_record_release_approval(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    gen_random_uuid(), 'approved', true, 'student spoof'
  ),
  null,
  'student cannot submit release approval (returns null)'
);

-- 3. Separation of duties: owner, config_editor, and observer CANNOT record evaluations or approvals
set local request.jwt.claims = '{"sub":"ee111111-1111-4111-8111-111111111111","session_id":"ee111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'owner self-eval attempt'
  ))->>'error',
  'forbidden',
  'owner cannot self-record evaluation evidence'
);
select is(
  (public.course_ai_admin_record_release_approval(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    gen_random_uuid(), 'approved', true, 'owner self-approve attempt'
  ))->>'error',
  'forbidden',
  'owner cannot self-approve release'
);

set local request.jwt.claims = '{"sub":"ee222222-2222-4222-8222-222222222222","session_id":"ee222222-2222-4222-8222-bbbbbbbbbbbb","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'editor self-eval attempt'
  ))->>'error',
  'forbidden',
  'config_editor cannot record evaluation evidence'
);

set local request.jwt.claims = '{"sub":"ee444444-4444-4444-8444-444444444444","session_id":"ee444444-4444-4444-8444-dddddddddddd","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'observer attempt'
  ))->>'error',
  'forbidden',
  'observer cannot record evaluation evidence'
);
select is(
  (public.course_ai_admin_list_release_governance(((select val->>'revisionId' from _eval_t where k='draft'))::uuid, 25))->>'actorRole',
  'observer',
  'observer can read release governance history'
);
select is(
  (public.course_ai_admin_list_release_governance(((select val->>'revisionId' from _eval_t where k='draft'))::uuid, 25))->'reviewCurrent',
  'false'::jsonb,
  'unevaluated draft reviewCurrent serializes as strict boolean false (never null)'
);

-- 4. Evaluator step-up, metrics pass-gate, binding, and generation checks
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal1"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'no aal2'
  ))->>'error',
  'step_up_required',
  'evaluator evaluation recording requires MFA aal2 step-up'
);

-- Upgrade evaluator to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee333333-3333-4333-8333-ffff00000003', 'ee333333-3333-4333-8333-333333333333', 'totp', 'verified', now(), now(), 'test-totp-secret')
  on conflict (id) do nothing;
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":29,"wrongTopPages":1,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'falsely claiming pass'
  ))->>'error',
  'validation_failed',
  'cannot mark passed=true when metrics show failures'
);

select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0,"secretPrompt":"leak"}'::jsonb,
    repeat('2', 64), true, true, 'extra key'
  ))->>'error',
  'validation_failed',
  'unsupported/sensitive keys in metrics_json are rejected'
);

select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0,"negativeTotal":6}'::jsonb,
    repeat('2', 64), true, true, 'partial negative slice'
  ))->>'error',
  'validation_failed',
  'partial negative-slice metrics (negativeTotal without negativeRejected) are rejected'
);

select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, repeat('0', 64),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'wrong binding'
  ))->>'error',
  'binding_mismatch',
  'stale review binding is rejected'
);

select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    99, (select val->>'reviewBinding' from _eval_t where k='val'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('2', 64), true, true, 'wrong gen'
  ))->>'error',
  'conflict',
  'stale generation is rejected with conflict'
);

-- 5. Evaluator records a failing run first; approval against failing run is rejected
insert into _eval_t values ('eval_fail', public.course_ai_admin_record_evaluation_run(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
  '{"totalCases":30,"passedCases":28,"wrongTopPages":1,"extraPages":1,"falseRefusals":0}'::jsonb,
  repeat('3', 64), false, true, 'baseline fail'
));
select is((select (val->>'passed')::boolean from _eval_t where k='eval_fail'), false, 'failing evaluation run records cleanly');

select is(
  (public.course_ai_admin_record_release_approval(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, (select val->>'reviewBinding' from _eval_t where k='val'),
    ((select val->>'evaluationRunId' from _eval_t where k='eval_fail'))::uuid,
    'approved', true, 'cannot approve failing run'
  ))->>'error',
  'passing_evaluation_required',
  'cannot approve release against a failing evaluation run'
);

-- 6. Evaluator records a passing evaluation run; owner STILL cannot publish until independent approval is recorded!
insert into _eval_t values ('eval_pass1', public.course_ai_admin_record_evaluation_run(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
  '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0,"negativeTotal":6,"negativeRejected":6}'::jsonb,
  repeat('4', 64), true, true, 'verified strict-pages-v2 pass'
));
select is((select (val->>'passed')::boolean from _eval_t where k='eval_pass1'), true, 'passing evaluation run records cleanly');

set local request.jwt.claims = '{"sub":"ee111111-1111-4111-8111-111111111111","session_id":"ee111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_publish_revision(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, true, 'publish before approval', (select val->>'reviewBinding' from _eval_t where k='val')
  ))->>'error',
  'review_required',
  'owner cannot publish on passing eval alone without explicit four-eyes approval'
);

-- Upgrade evaluator to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee333333-3333-4333-8333-ffff00000003', 'ee333333-3333-4333-8333-333333333333', 'totp', 'verified', now(), now(), 'test-totp-secret')
  on conflict (id) do nothing;
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
insert into _eval_t values ('appr_ok', public.course_ai_admin_record_release_approval(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  ((select val->>'evaluationRunId' from _eval_t where k='eval_pass1'))::uuid,
  'approved', true, 'independent review verified all metrics and bounds'
));
select is((select val->>'decision' from _eval_t where k='appr_ok'), 'approved', 'independent evaluator approves release candidate');

-- Rejection clears publishable evaluation evidence on the draft immediately
insert into _eval_t values ('appr_rej', public.course_ai_admin_record_release_approval(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  ((select val->>'evaluationRunId' from _eval_t where k='eval_pass1'))::uuid,
  'rejected', true, 'hold for paraphrase check'
));
select is((select val->>'decision' from _eval_t where k='appr_rej'), 'rejected', 'independent evaluator rejects release candidate');

set local request.jwt.claims = '{"sub":"ee111111-1111-4111-8111-111111111111","session_id":"ee111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_publish_revision(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, true, 'publish after rejection', (select val->>'reviewBinding' from _eval_t where k='val')
  ))->>'error',
  'review_required',
  'owner cannot publish after evaluator rejection cleared attestation'
);

-- Fresh passing eval alone still requires a fresh explicit approval before owner can publish
-- Upgrade evaluator to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee333333-3333-4333-8333-ffff00000003', 'ee333333-3333-4333-8333-333333333333', 'totp', 'verified', now(), now(), 'test-totp-secret')
  on conflict (id) do nothing;
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
insert into _eval_t values ('eval_pass2', public.course_ai_admin_record_evaluation_run(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
  '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
  repeat('5', 64), true, true, 're-verified pass after hold'
));
select is((select (val->>'passed')::boolean from _eval_t where k='eval_pass2'), true, 'fresh passing evaluation records cleanly');

set local request.jwt.claims = '{"sub":"ee111111-1111-4111-8111-111111111111","session_id":"ee111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_publish_revision(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, true, 'publish after eval2 without approval', (select val->>'reviewBinding' from _eval_t where k='val')
  ))->>'error',
  'review_required',
  'owner still cannot publish after rejection + fresh eval without fresh approval'
);

-- Upgrade evaluator to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee333333-3333-4333-8333-ffff00000003', 'ee333333-3333-4333-8333-333333333333', 'totp', 'verified', now(), now(), 'test-totp-secret')
  on conflict (id) do nothing;
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
insert into _eval_t values ('appr_ok2', public.course_ai_admin_record_release_approval(
  ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
  0, (select val->>'reviewBinding' from _eval_t where k='val'),
  ((select val->>'evaluationRunId' from _eval_t where k='eval_pass2'))::uuid,
  'approved', true, 're-approved after hold cleared'
));
select is((select val->>'decision' from _eval_t where k='appr_ok2'), 'approved', 'fresh independent approval unlocks publish');

set local request.jwt.claims = '{"sub":"ee111111-1111-4111-8111-111111111111","session_id":"ee111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_publish_revision(
    ((select val->>'revisionId' from _eval_t where k='draft'))::uuid,
    0, true, 'owner publishes evaluator-approved v1', (select val->>'reviewBinding' from _eval_t where k='val')
  ))->>'generation',
  '1',
  'owner publishes evaluator-approved revision at generation 1'
);

-- 7. Four-eyes check: if evaluator was also the draft creator, self-attestation is blocked even with evaluator role
reset role;
insert into course_ai.config_revisions (environment, version_number, draft_revision, status, config_json, config_sha256, validation_passed, created_by, updated_by)
select
  'local', 99, 1, 'validated', r.config_json, r.config_sha256, true,
  'ee333333-3333-4333-8333-333333333333', 'ee333333-3333-4333-8333-333333333333'
from course_ai.config_revisions r where r.revision_id = ((select val->>'revisionId' from _eval_t where k='draft'))::uuid;

insert into _eval_t values ('self_rev', (
  select jsonb_build_object(
    'revisionId', r.revision_id,
    'binding', course_ai.review_binding(r, 1)
  ) from course_ai.config_revisions r where r.environment = 'local' and r.version_number = 99
));

set local role authenticated;
-- Upgrade evaluator to aal2 with a verified MFA factor
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('ee333333-3333-4333-8333-ffff00000003', 'ee333333-3333-4333-8333-333333333333', 'totp', 'verified', now(), now(), 'test-totp-secret')
  on conflict (id) do nothing;
set local role authenticated;
set local request.jwt.claims = '{"sub":"ee333333-3333-4333-8333-333333333333","session_id":"ee333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
select is(
  (public.course_ai_admin_record_evaluation_run(
    ((select val->>'revisionId' from _eval_t where k='self_rev'))::uuid,
    1, (select val->>'binding' from _eval_t where k='self_rev'),
    'fr-dev-30', repeat('1', 64), 'strict-pages-v2',
    '{"totalCases":30,"passedCases":30,"wrongTopPages":0,"extraPages":0,"falseRefusals":0}'::jsonb,
    repeat('6', 64), true, true, 'self-created draft'
  ))->>'error',
  'separation_of_duties_violation',
  'evaluator cannot attest a draft they created themselves'
);

-- 8. Governance history lists all 3 evaluations and 3 approvals
select is(
  jsonb_array_length((public.course_ai_admin_list_release_governance(((select val->>'revisionId' from _eval_t where k='draft'))::uuid, 25))->'evaluationRuns'),
  3,
  'governance list returns all 3 immutable evaluation runs'
);
select is(
  jsonb_array_length((public.course_ai_admin_list_release_governance(((select val->>'revisionId' from _eval_t where k='draft'))::uuid, 25))->'releaseApprovals'),
  3,
  'governance list returns all 3 immutable release approval decisions'
);

-- 9. Immutability triggers block UPDATE/DELETE on evaluation_runs and release_approvals + wrapper privileges check
reset role;
select throws_ok(
  'update course_ai.evaluation_runs set passed = false',
  'P0001',
  'course_ai governance records are append-only and immutable',
  'evaluation_runs rejects UPDATE'
);
select throws_ok(
  'delete from course_ai.release_approvals',
  'P0001',
  'course_ai governance records are append-only and immutable',
  'release_approvals rejects DELETE'
);
select is(
  (select count(*) from (
    select p.oid from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'course_ai_admin_record_evaluation_run',
        'course_ai_admin_record_release_approval',
        'course_ai_admin_list_release_governance'
      )
      and has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute')
      and not has_function_privilege('public', p.oid, 'execute')
      and not has_function_privilege('service_role', p.oid, 'execute')
  ) q),
  3::bigint,
  'all 3 public governance wrappers are strictly authenticated-only'
);

select * from finish();
rollback;
