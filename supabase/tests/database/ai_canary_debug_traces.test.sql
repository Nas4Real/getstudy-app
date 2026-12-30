begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(14);

-- 1. Table has RLS enabled and FORCED, and zero direct privileges for anon/authenticated
select is(
  (select c.relrowsecurity and c.relforcerowsecurity
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'course_ai' and c.relname = 'canary_debug_traces'),
  true,
  'course_ai.canary_debug_traces has RLS enabled and FORCED'
);

select is(
  has_table_privilege('anon', 'course_ai.canary_debug_traces', 'SELECT')
    or has_table_privilege('authenticated', 'course_ai.canary_debug_traces', 'SELECT')
    or has_table_privilege('authenticated', 'course_ai.canary_debug_traces', 'INSERT'),
  false,
  'anon and authenticated have zero direct table privileges on course_ai.canary_debug_traces'
);

-- 2. Writer RPC is service_role-only (revoked from anon and authenticated)
select is(
  has_function_privilege(
    'authenticated',
    'public.record_ai_canary_debug_trace(text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.record_ai_canary_debug_trace(text, uuid, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, integer, integer, integer, bigint, integer, text, jsonb, jsonb, text, jsonb, jsonb, jsonb)',
    'EXECUTE'
  ),
  false,
  'public.record_ai_canary_debug_trace is revoked from anon and authenticated'
);

-- 3. Admin read/clear RPCs are revoked from anon
select is(
  has_function_privilege('anon', 'public.course_ai_admin_list_canary_traces(integer, text, text)', 'EXECUTE')
    or has_function_privilege('anon', 'public.course_ai_admin_clear_canary_traces(text)', 'EXECUTE'),
  false,
  'admin canary trace RPCs are revoked from anon'
);

-- Seed test users (canary user, owner admin, observer admin)
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_user_meta_data, created_at, updated_at)
values
  ('00000000-0000-4000-8000-00000000c222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'canary-student@getstudy.local', 'x', now(), '{"full_name":"Nassim Canary"}'::jsonb, now(), now()),
  ('00000000-0000-4000-8000-00000000c333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner-traces@getstudy.local', 'x', now(), '{"full_name":"Owner Admin"}'::jsonb, now(), now()),
  ('00000000-0000-4000-8000-00000000c444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'observer-traces@getstudy.local', 'x', now(), '{"full_name":"Observer Admin"}'::jsonb, now(), now())
on conflict (id) do nothing;

insert into auth.sessions (id, user_id, not_after)
values
  ('00000000-0000-4000-8000-aaaa0000c333', '00000000-0000-4000-8000-00000000c333', now() + interval '1 hour'),
  ('00000000-0000-4000-8000-aaaa0000c444', '00000000-0000-4000-8000-00000000c444', now() + interval '1 hour')
on conflict (id) do nothing;

insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret)
values
  ('00000000-0000-4000-8000-ffff0000c333', '00000000-0000-4000-8000-00000000c333', 'totp', 'verified', now(), now(), 'test-totp-secret')
on conflict (id) do nothing;

insert into course_ai.admin_roles (user_id, role, active, granted_by)
values
  ('00000000-0000-4000-8000-00000000c333', 'owner', true, 'pgtap-test'),
  ('00000000-0000-4000-8000-00000000c444', 'observer', true, 'pgtap-test')
on conflict (user_id) do update set role = excluded.role, active = true, revoked_at = null;

-- 4. Production non-canary user is blocked even when production posture is CANARY
update course_ai.release_posture set posture = 'CANARY' where environment = 'production';
delete from course_ai.canary_allowlist where environment = 'production' and user_id = '00000000-0000-4000-8000-00000000c111';

select is(
  security_internal.record_ai_canary_debug_trace(
    'corr-non-canary',
    '00000000-0000-4000-8000-00000000c111'::uuid,
    null,
    'production',
    'ask_course_tutor_sse',
    'course_tutor',
    'ok',
    null,
    'affordable',
    'adaptive',
    'openrouter-gpt-6-luna-openai',
    'openai/gpt-6-luna',
    'OpenAI',
    'v2',
    'course_explainer_v1',
    'fr',
    100,
    50,
    0,
    0,
    40,
    900,
    'Should NOT be stored for non-canary production user',
    '{}'::jsonb,
    '{}'::jsonb,
    '{"status":"answer"}',
    '{}'::jsonb,
    '[]'::jsonb,
    '[]'::jsonb
  ),
  null::uuid,
  'production non-canary user trace is rejected fail-closed'
);

-- 5. Allowlisted production CANARY user trace IS recorded with full prompt & raw output
insert into course_ai.canary_allowlist (environment, user_id, reason)
values ('production', '00000000-0000-4000-8000-00000000c222'::uuid, 'pgtap canary test')
on conflict (environment, user_id) do nothing;

select isnt(
  security_internal.record_ai_canary_debug_trace(
    'corr-canary-ok',
    '00000000-0000-4000-8000-00000000c222'::uuid,
    null,
    'production',
    'ask_course_tutor_sse',
    'course_tutor',
    'fallback',
    'truncated_output',
    'affordable',
    'adaptive',
    'openrouter-gpt-6-luna-openai',
    'openai/gpt-6-luna',
    'OpenAI',
    'v2',
    'course_explainer_v1',
    'fr',
    3868,
    884,
    0,
    200,
    829,
    6232,
    'expliquer ce cours en des parties',
    jsonb_build_object('attachedDocumentTitle', 'Chapitre 6'),
    jsonb_build_object('maxOutputTokens', 2000),
    '{"status":"answer","sections":[{"kind":"course","body":"Partie 1...',
    jsonb_build_object('status', 'evidence', 'fallback', true),
    '[{"stage":"provider_gen","ms":5198,"ok":true}]'::jsonb,
    '[{"role":"primary","endpointId":"openrouter-gpt-6-luna-openai","outputTokens":884}]'::jsonb
  ),
  null::uuid,
  'allowlisted production CANARY user trace is persisted'
);

select is(
  (select prompt_text from course_ai.canary_debug_traces where correlation_id = 'corr-canary-ok'),
  'expliquer ce cours en des parties',
  'recorded CANARY trace preserves prompt_text for troubleshooting'
);

-- 6. HARD GO GATE: Once posture transitions to GO, even allowlisted user traces are rejected!
update course_ai.release_posture set posture = 'GO' where environment = 'production';

select is(
  security_internal.record_ai_canary_debug_trace(
    'corr-after-go',
    '00000000-0000-4000-8000-00000000c222'::uuid,
    null,
    'production',
    'ask_course_tutor_sse',
    'course_tutor',
    'ok',
    null,
    'affordable',
    'adaptive',
    'openrouter-gpt-6-luna-openai',
    'openai/gpt-6-luna',
    'OpenAI',
    'v2',
    'course_explainer_v1',
    'fr',
    100,
    50,
    0,
    0,
    40,
    900,
    'NEVER store after GO',
    '{}'::jsonb,
    '{}'::jsonb,
    '{"status":"answer"}',
    '{}'::jsonb,
    '[]'::jsonb,
    '[]'::jsonb
  ),
  null::uuid,
  'HARD GO GATE: record_ai_canary_debug_trace refuses writes when release_posture = GO'
);

-- Restore CANARY before authenticated admin tests
update course_ai.release_posture set posture = 'CANARY' where environment = 'production';

-- 7. Unauthenticated caller to admin_list_canary_traces gets NULL (zero-oracle 404)
select is(
  course_ai.admin_list_canary_traces(10, null, null),
  null::jsonb,
  'admin_list_canary_traces returns null (404 zero-oracle) without live admin session'
);

-- 8. Observer admin gets forbidden (403) on BOTH list and clear
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-4000-8000-00000000c444","session_id":"00000000-0000-4000-8000-aaaa0000c444","role":"authenticated","aal":"aal1"}';

select is(
  (public.course_ai_admin_list_canary_traces(10, null, null)->>'error'),
  'forbidden',
  'observer lacks ai.usage.account.read and receives forbidden from admin_list_canary_traces'
);

select is(
  (public.course_ai_admin_clear_canary_traces('observer attempt')->>'error'),
  'forbidden',
  'observer lacks ai.config.publish and receives forbidden from admin_clear_canary_traces'
);

-- 9. Authenticated AAL2 owner executes BOTH admin_list_canary_traces (including auth.users join!)
--    and admin_clear_canary_traces (with explicit WHERE clause for pg_safeupdate)
set local request.jwt.claims = '{"sub":"00000000-0000-4000-8000-00000000c333","session_id":"00000000-0000-4000-8000-aaaa0000c333","role":"authenticated","aal":"aal2"}';

select is(
  (public.course_ai_admin_list_canary_traces(10, 'fallback', 'truncated')->'traces'->0->>'ownerName'),
  'Nassim Canary',
  'owner admin_list_canary_traces resolves ownerName from auth.users metadata and filters cleanly'
);

select is(
  (public.course_ai_admin_list_canary_traces(10, 'fallback', 'truncated')->'traces'->0->>'correlationId'),
  'corr-canary-ok',
  'owner admin_list_canary_traces returns the expected CANARY trace row'
);

select ok(
  ((public.course_ai_admin_clear_canary_traces('pgtap cleanup')->>'deletedCount')::integer >= 1),
  'owner admin_clear_canary_traces deletes traces cleanly with explicit WHERE clause'
);

select * from finish();
rollback;
