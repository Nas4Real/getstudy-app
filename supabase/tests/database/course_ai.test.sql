begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(19);
select has_schema('course_ai', 'separate evidence store');
select ok((select count(*) = 28 and bool_and(relrowsecurity)
  from pg_class where relnamespace = to_regnamespace('course_ai') and relkind = 'r'),
  'every private table uses RLS');
select ok(not exists (
  select from pg_class c cross join (values ('anon'),('authenticated')) r(name)
  where c.relnamespace = to_regnamespace('course_ai') and c.relkind = 'r'
    and has_table_privilege(r.name,c.oid,'SELECT,INSERT,UPDATE,DELETE')
), 'no direct student access');
select ok(not exists (
  select from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like 'course_ai_%'
    and (prosecdef or has_function_privilege('anon',p.oid,'EXECUTE'))
), 'no exposed definer or anonymous access');
select ok((select count(*) = 2 and bool_and(not has_function_privilege('authenticated',p.oid,'EXECUTE')
  and has_function_privilege('service_role',p.oid,'EXECUTE'))
  from pg_proc p where p.pronamespace='public'::regnamespace
  and p.proname in ('course_ai_ticket','course_ai_publish')), 'only trusted publisher can index');
select ok((select count(*) = 3 and bool_and(has_function_privilege('authenticated',p.oid,'EXECUTE'))
  from pg_proc p where p.pronamespace='public'::regnamespace
  and p.proname in ('course_ai_source','course_ai_run','course_ai_snapshot')), 'signed-in read surface');
select is(course_ai.identifier('Voir le théorème 12.10.'), 'theoreme 12.10', 'accent and dotted label');
select is(course_ai.identifier('Exercice 12a'), 'exercice 12a', 'letter suffix');
select is(course_ai.identifier('Exercice 12 et exercice 13'), '?', 'multiple labels need clarification');
select is(course_ai.identifier('Exercice 12-3'), '?', 'unsupported variants cannot select 12');
select is(course_ai.identifier('La photosynthèse'), null, 'natural search has no identifier');
select is(course_ai.identifier('Exercice 12 et 12a'), '?', 'coordinated suffix');
select is(course_ai.identifier('Exercice 12, 12a'), '?', 'list with a single heading');
select is(course_ai.identifier('Exercice 12 a'), '?', 'ambiguous spaced suffix');
select is(course_ai.identifier('Exercice 12.1 ou 12.10'), '?', 'dotted alternatives');
insert into auth.users(id, created_at, raw_user_meta_data)
  values ('19200000-0000-4000-8000-000000000001',now(),'{"getstudy_ai_fixture":true}');
insert into auth.sessions(id,user_id) values
  ('19200000-0000-4000-8000-000000000002','19200000-0000-4000-8000-000000000001');
set local request.jwt.claims = '{"session_id":"19200000-0000-4000-8000-000000000002","sub":"19200000-0000-4000-8000-000000000001"}';
select is(course_ai.actor(),null,'self-asserted pilot enrollment is ignored');
update auth.users set raw_app_meta_data='{"getstudy_ai_fixture":true}' where id='19200000-0000-4000-8000-000000000001';
select is(course_ai.actor(),'19200000-0000-4000-8000-000000000001'::uuid,'trusted test grant');
update auth.users set is_anonymous=true where id='19200000-0000-4000-8000-000000000001';
select is(course_ai.actor(),null,'anonymous account denied even with a grant');
update auth.users set is_anonymous=false, created_at=now()-interval '31 minutes' where id='19200000-0000-4000-8000-000000000001';
select is(course_ai.actor(),null,'expired pilot grant is denied');
select * from finish();
rollback;
