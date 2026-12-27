begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(50);

-- 1. Safe bootstrap defaults: zero admin roles, external_inference_disabled=true, all 5 new tables RLS-enabled
select is((select count(*)::int from course_ai.admin_roles), 0, 'zero default admin roles');
select is((select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled'), true, 'external inference disabled by default');
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'course_ai'
      and c.relname in ('admin_roles', 'config_revisions', 'active_configs', 'emergency_controls', 'admin_audit_events')
      and c.relrowsecurity),
  5,
  'all five AI Studio tables enforce row level security'
);

-- Seed owner, config_editor, and ordinary student with live auth.sessions inside rolled-back tx
insert into auth.users (id, created_at, is_anonymous, raw_user_meta_data) values
  ('aa111111-1111-4111-8111-111111111111', now(), false, '{}'),
  ('bb222222-2222-4222-8222-222222222222', now(), false, '{}'),
  ('cc333333-3333-4333-8333-333333333333', now(), false, '{"role":"owner","is_admin":true}');

insert into auth.sessions (id, user_id, not_after) values
  ('aa111111-1111-4111-8111-aaaaaaaaaaaa', 'aa111111-1111-4111-8111-111111111111', now() + interval '1 hour'),
  ('bb222222-2222-4222-8222-bbbbbbbbbbbb', 'bb222222-2222-4222-8222-222222222222', now() + interval '1 hour'),
  ('cc333333-3333-4333-8333-cccccccccccc', 'cc333333-3333-4333-8333-333333333333', now() + interval '1 hour');

insert into course_ai.admin_roles (user_id, role, active, granted_by) values
  ('aa111111-1111-4111-8111-111111111111', 'owner', true, 'ops-bootstrap'),
  ('bb222222-2222-4222-8222-222222222222', 'config_editor', true, 'ops-bootstrap');

-- 2. ADM-01 / ANA-09: Student with self-asserted user_metadata cannot access overview or create drafts
set local role authenticated;
set local request.jwt.claims = '{"sub":"cc333333-3333-4333-8333-333333333333","session_id":"cc333333-3333-4333-8333-cccccccccccc","role":"authenticated"}';
select is(public.course_ai_admin_overview('local'), null, 'student with spoofed user_metadata denied admin overview');
select is(course_ai.admin_create_draft('local', '{}'::jsonb, 'spoof'), null, 'student denied draft creation');
select is(course_ai.admin_set_emergency_control('invalid', null, false, ''), null, 'student denied emergency control before input validation (F-07)');

-- 3. config_editor can read overview, create, update, and validate drafts, but CANNOT publish or toggle kill-switch
set local request.jwt.claims = '{"sub":"bb222222-2222-4222-8222-222222222222","session_id":"bb222222-2222-4222-8222-bbbbbbbbbbbb","role":"authenticated"}';
select is((public.course_ai_admin_overview('local'))->>'actorRole', 'config_editor', 'config_editor can read admin overview');

create temp table _studio_t (k text primary key, val jsonb) on commit drop;
-- Private response cache enabled must fail validation
select is(
  (course_ai.admin_create_draft('local', jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', true, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'bad cache'))->>'error',
  'validation_failed',
  'privateResponseCacheEnabled=true is rejected at draft creation'
);
select is(
  (course_ai.admin_create_draft('local', jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', 'yes', 'rrfK', '60', 'maxEvidenceSpans', 99),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'bad types'))->>'error',
  'validation_failed',
  'mistyped or out-of-range retrieval fields are rejected server-side'
);
select is(
  (course_ai.admin_create_draft('local', jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'missing skills'))->>'error',
  'validation_failed',
  'omitted skills field fails closed instead of bypassing SQL NULL logic (F-01)'
);
select is(
  (course_ai.admin_create_draft('local', jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', 'false', 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', 'false', 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'string false'))->>'error',
  'validation_failed',
  'JSON string "false" is rejected for privateResponseCacheEnabled and deferredCapabilities (F-02)'
);
select is(
  (course_ai.admin_create_draft('local', jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', '   ', 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'blank endpoint'))->>'error',
  'validation_failed',
  'blank or untrimmed routing endpoint strings are rejected (F-05)'
);

insert into _studio_t values ('d1', course_ai.admin_create_draft('local', jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
  'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
), 'initial retrieval-only draft'));

select is((select val->>'status' from _studio_t where k = 'd1'), 'draft', 'editor created draft revision 1');

-- Optimistic CAS conflict on stale draft_revision (ADM-04)
select is(
  (course_ai.admin_update_draft(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 99, jsonb_build_object(
    'schemaVersion', 'ai-studio-config-v1',
    'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
    'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
    'prompts', jsonb_build_object('courseExplainerVersion', '1.0.1'),
    'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
    'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
    'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
  ), 'stale edit'))->>'error',
  'conflict',
  'stale expected_draft_revision returns conflict'
);

select is(
  (course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid))->>'valid',
  'true',
  'valid local retrieval-only draft passes validation'
);

-- config_editor CANNOT publish or toggle kill-switch
select is(
  course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 0, true, 'editor publish attempt'),
  null,
  'config_editor denied publish permission'
);
select is(
  course_ai.admin_set_emergency_control('global_ai_disabled', true, true, 'editor kill attempt'),
  null,
  'config_editor denied emergency disable permission'
);

-- 4. Owner publishes with step-up & generation CAS; stale CAS fails closed (ADM-04)
set local request.jwt.claims = '{"sub":"aa111111-1111-4111-8111-111111111111","session_id":"aa111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(
  (course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 0, false, 'no step up'))->>'error',
  'step_up_required',
  'publish without step-up confirmation fails closed'
);
set local request.jwt.claims = '{"sub":"aa111111-1111-4111-8111-111111111111","session_id":"aa111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal1"}';
select is(
  (course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 0, true, 'client-asserted step-up without MFA'))->>'error',
  'step_up_required',
  'client-asserted confirmation without an MFA aal2 session fails closed'
);
reset role;
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('aa111111-1111-4111-8111-ffff00000001', 'aa111111-1111-4111-8111-111111111111', 'totp', 'verified', now(), now(), 'test-totp-secret');
set local role authenticated;
set local request.jwt.claims = '{"sub":"aa111111-1111-4111-8111-111111111111","session_id":"aa111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k='d1'))::uuid,
  0,true,'missing evaluation',repeat('0',64))->>'error','review_required','owner cannot self-attest a passing evaluation');
reset role;
update course_ai.config_revisions r set evaluated_generation=a.generation,
  evaluated_binding=course_ai.review_binding(r,a.generation), passing_report_sha256=repeat('a',64)
  from course_ai.active_configs a where a.environment=r.environment and r.status='validated';
set local role authenticated;
insert into _studio_t values ('review-d1',course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k='d1'))::uuid));

select is(course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k='d1'))::uuid,
  0,true,'legacy')->>'error','review_required','unpinned release fails closed');
select is(course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k='d1'))::uuid,
  0,true,'stale review',repeat('0',64))->>'error','review_required','stale review binding denied');
reset role;
update course_ai.config_revisions set draft_revision=draft_revision+1 where status='validated';
set local role authenticated;
select is(course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k='d1'))::uuid,
  0,true,'concurrent edit',(select val->>'reviewBinding' from _studio_t where k='review-d1'))->>'error','review_required','draft revision changed after evaluation');
delete from _studio_t where k='review-d1';
reset role;
update course_ai.config_revisions r set evaluated_generation=a.generation,
  evaluated_binding=course_ai.review_binding(r,a.generation), passing_report_sha256=repeat('a',64)
  from course_ai.active_configs a where a.environment=r.environment and r.status='validated';
set local role authenticated;
insert into _studio_t values ('review-d1',course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k='d1'))::uuid));
select is(
  (course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 0, true, 'publish v1', (select val->>'reviewBinding' from _studio_t where k='review-d1')))->>'generation',
  '1',
  'owner publishes v1 and advances generation to 1'
);
select is(
  (course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 0, true, 'dup publish'))->>'error',
  'validation_required',
  'already-published revision cannot be re-published'
);

-- 5. ADM-03: Draft referencing an unapproved endpoint fails validation and never changes active pointer
insert into _studio_t values ('d2_bad', course_ai.admin_create_draft('local', jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', 'ep-unapproved', 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
  'prompts', jsonb_build_object('courseExplainerVersion', '1.0.0'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
), 'try unapproved endpoint'));

select is(
  (course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k = 'd2_bad'))::uuid))->>'valid',
  'false',
  'draft referencing unapproved endpoint fails validation'
);
select is(
  (course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd2_bad'))::uuid, 1, true, 'force unapproved'))->>'error',
  'validation_required',
  'unvalidated draft cannot be published'
);

-- 6. Publish valid v2 then rollback to v1 (ADM-11)
insert into _studio_t values ('d2_ok', course_ai.admin_create_draft('local', jsonb_build_object(
  'schemaVersion', 'ai-studio-config-v1',
  'routing', jsonb_build_object('routineTutorEndpointId', null, 'routineTutorBackupEndpointId', null),
  'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 4),
  'prompts', jsonb_build_object('courseExplainerVersion', '1.0.1'),
  'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
  'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', true),
  'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
), 'v2 draft'));

select is((course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k = 'd2_ok'))::uuid))->>'valid', 'true', 'v2 validates cleanly');
reset role;
update course_ai.config_revisions r set evaluated_generation=a.generation,
  evaluated_binding=course_ai.review_binding(r,a.generation), passing_report_sha256=repeat('a',64)
  from course_ai.active_configs a where a.environment=r.environment and r.status='validated';
set local role authenticated;
insert into _studio_t values ('review-d2_ok',course_ai.admin_validate_draft(((select val->>'revisionId' from _studio_t where k='d2_ok'))::uuid));
select is((course_ai.admin_publish_revision(((select val->>'revisionId' from _studio_t where k = 'd2_ok'))::uuid, 1, true, 'publish v2', (select val->>'reviewBinding' from _studio_t where k='review-d2_ok')))->>'generation', '2', 'v2 publishes at generation 2');
select is((course_ai.admin_rollback_config('local', ((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 1, true, 'stale cas'))->>'error', 'conflict', 'rollback with stale generation returns conflict');
select is((course_ai.admin_rollback_config('local', ((select val->>'revisionId' from _studio_t where k = 'd1'))::uuid, 2, true, 'rollback to v1'))->>'generation', '3', 'rollback restores v1 and advances generation to 3');
select is(((public.course_ai_admin_overview('local'))->'activeConfig'->>'activeRevisionId'), (select val->>'revisionId' from _studio_t where k = 'd1'), 'overview reflects rolled-back active revision');

-- 7. Emergency disable & step-up gated re-enable (ADM-05)
select is((course_ai.admin_set_emergency_control('global_ai_disabled', true, false, 'incident pause'))->>'disabled', 'true', 'owner can immediately trigger emergency disable');
select is((course_ai.admin_set_emergency_control('global_ai_disabled', false, false, 'no step up'))->>'error', 'step_up_required', 're-enabling emergency control requires step-up');
select is((course_ai.admin_set_emergency_control('global_ai_disabled', false, true, 'incident resolved'))->>'disabled', 'false', 'owner can re-enable with step-up');

-- 7b. Public PostgREST wrappers: actor, list_revisions, emergency wrapper, and bounded audit export
select is((public.course_ai_admin_actor())->>'role', 'owner', 'public admin actor returns owner role');
select ok(jsonb_array_length((public.course_ai_admin_list_revisions('local', 50))->'revisions') >= 2, 'public list_revisions returns revisions for local env');
select is((public.course_ai_admin_audit_export(0))->>'error', 'invalid_request', 'audit export rejects out-of-bounds limit');
select ok(jsonb_array_length((public.course_ai_admin_audit_export(200))->'rows') >= 1, 'owner can export bounded admin audit rows');
select is((public.course_ai_admin_set_emergency_control('ingestion_disabled', true, false, 'wrapper toggle'))->>'disabled', 'true', 'public emergency control wrapper delegates cleanly');

-- config_editor can list revisions but gets forbidden on audit export
set local request.jwt.claims = '{"sub":"bb222222-2222-4222-8222-222222222222","session_id":"bb222222-2222-4222-8222-bbbbbbbbbbbb","role":"authenticated","aal":"aal1"}';
select is((public.course_ai_admin_audit_export(50))->>'error', 'forbidden', 'config_editor cannot export audit CSV');
select is((public.course_ai_admin_list_revisions('local', 10))->>'actorRole', 'config_editor', 'config_editor can list config revisions');

-- ordinary student gets null from all new public wrappers (no route oracle)
set local request.jwt.claims = '{"sub":"cc333333-3333-4333-8333-333333333333","session_id":"cc333333-3333-4333-8333-cccccccccccc","role":"authenticated","aal":"aal2"}';
select ok(
  public.course_ai_admin_actor() is null
  and public.course_ai_admin_list_revisions('local', 10) is null
  and public.course_ai_admin_audit_export(10) is null
  and public.course_ai_admin_set_emergency_control('global_ai_disabled', true, false, 'student probe') is null,
  'ordinary student receives null from all public studio admin wrappers'
);

-- 8. Revoked admin fails live checks immediately (ADM-01)
reset role;
update course_ai.admin_roles set active = false, revoked_at = now() where user_id = 'aa111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claims = '{"sub":"aa111111-1111-4111-8111-111111111111","session_id":"aa111111-1111-4111-8111-aaaaaaaaaaaa","role":"authenticated","aal":"aal2"}';
select is(public.course_ai_admin_overview('local'), null, 'revoked owner immediately fails live overview check');
select ok(
  public.course_ai_admin_actor() is null
  and public.course_ai_admin_list_revisions('local', 10) is null,
  'revoked owner immediately fails actor and list_revisions wrappers'
);

-- 9. Audit log is strictly append-only (UPDATE and DELETE raise exception)
reset role;
select ok((select count(*) >= 8 from course_ai.admin_audit_events), 'durable audit events recorded across lifecycle');
select throws_ok(
  $$delete from course_ai.admin_audit_events$$,
  'course_ai.admin_audit_events is append-only and immutable',
  'deleting from admin_audit_events raises immutable exception'
);
select throws_ok(
  $$update course_ai.admin_audit_events set reason = 'tampered'$$,
  'course_ai.admin_audit_events is append-only and immutable',
  'updating admin_audit_events raises immutable exception'
);

-- 10. Privilege check: public.course_ai_admin_overview is SECURITY INVOKER and denies anon
select ok(
  not has_function_privilege('anon', 'public.course_ai_admin_overview(text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.course_ai_admin_overview(text)', 'EXECUTE')
  and (select not prosecdef from pg_proc where oid = 'public.course_ai_admin_overview(text)'::regprocedure),
  'public overview RPC is SECURITY INVOKER and denies anon'
);
select ok(
  (select count(*) = 9 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'course_ai_admin_actor',
        'course_ai_admin_list_revisions',
        'course_ai_admin_create_draft',
        'course_ai_admin_update_draft',
        'course_ai_admin_validate_draft',
        'course_ai_admin_publish_revision',
        'course_ai_admin_rollback_config',
        'course_ai_admin_set_emergency_control',
        'course_ai_admin_audit_export'
      )
      and not p.prosecdef
      and not has_function_privilege('anon', p.oid, 'EXECUTE')
      and not has_function_privilege('service_role', p.oid, 'EXECUTE')
      and has_function_privilege('authenticated', p.oid, 'EXECUTE')),
  'all 9 public studio admin wrappers are SECURITY INVOKER and execute-restricted to authenticated'
);

select * from finish();
rollback;
