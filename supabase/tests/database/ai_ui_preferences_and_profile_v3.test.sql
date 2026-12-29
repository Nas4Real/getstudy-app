begin;
select plan(8);

-- Setup test user
do $$
declare
  v_uid uuid := '33333333-3333-4333-8333-333333333301';
begin
  insert into auth.users (id, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  values (v_uid, 'pr1-uipref-test@getstudy.app', 'hash', now(), now(), now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  on conflict (id) do nothing;
end $$;

select set_config('role', 'authenticated', true);
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333301","role":"authenticated"}', true);

-- 1. save_ai_tutor_profile_v3 persists language, depth, examples_frequency and preserves auto_detected track when override=false
select is(
  (public.save_ai_tutor_profile_v3('licence', 'direct', array['use_course_notation']::text[], true, false, 'fr', 'concise', 'minimal', false))->>'examplesFrequency',
  'minimal',
  'save_ai_tutor_profile_v3 persists examplesFrequency=minimal'
);

select is(
  (public.get_ai_tutor_preferences())->>'language',
  'fr',
  'get_ai_tutor_preferences returns saved UI language=fr'
);

-- 2. Rolling-deploy compatibility (F05): calling old 5-arg save_ai_tutor_profile_v2 preserves language, depth, and examplesFrequency
select is(
  (public.save_ai_tutor_profile_v2('licence', 'concept_first', array['use_course_notation']::text[], true, false))->>'language',
  'fr',
  'save_ai_tutor_profile_v2 preserves language during rolling deploy'
);

select is(
  (public.get_ai_tutor_preferences())->>'examplesFrequency',
  'minimal',
  'save_ai_tutor_profile_v2 preserves examplesFrequency during rolling deploy'
);

-- 3. Privacy decoupling (A04): disabling learning memory purges ai_tutor_preferences yet keeps UI preferences editable & readable
select is(
  (public.disable_ai_memory_privacy())->>'memoryEnabled',
  'false',
  'disable_ai_memory_privacy disables learning memory cleanly'
);

select is(
  (public.save_ai_ui_preferences_v1('ar', 'detailed', 'direct', 'always'))->>'language',
  'ar',
  'save_ai_ui_preferences_v1 succeeds even when memory_enabled = false'
);

select is(
  (public.get_ai_tutor_preferences())->>'examplesFrequency',
  'always',
  'get_ai_tutor_preferences overlays UI examplesFrequency when memory_enabled = false'
);

select is(
  (public.get_ai_tutor_preferences())->>'memoryEnabled',
  'false',
  'get_ai_tutor_preferences keeps memoryEnabled=false and personal memory isolated'
);

select * from finish();
rollback;
