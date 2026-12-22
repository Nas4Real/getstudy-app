import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LocalTestTargetError,
  assertLoopbackHttpUrl,
  assertSupabaseStatusMatchesTarget,
  buildInheritedTargetEnv,
  buildLocalDockerEnv,
  execTargetPsqlSync,
  localEngine,
  readSupabaseConfigProjectId,
  readVerifiedSupabaseStatus,
  resolveLocalTestTarget,
} from './local-test-target.mjs';

test('resolveLocalTestTarget uses GetStudy defaults and validates custom isolated disposable projects', () => {
  const def = resolveLocalTestTarget({}, {});
  assert.equal(def.projectId, 'GetStudy');
  assert.equal(def.dbContainer, 'supabase_db_GetStudy');
  assert.equal(def.apiUrl, 'http://127.0.0.1:55421');
  assert.equal(def.mailpitUrl, 'http://127.0.0.1:55424');
  assert.equal(def.appUrl, 'http://127.0.0.1:3100');

  const isolated = resolveLocalTestTarget(
    {},
    {
      GETSTUDY_TEST_PROJECT_ID: 'gsaudit3c77',
      GETSTUDY_TEST_API_URL: 'http://127.0.0.1:56421',
      GETSTUDY_TEST_MAILPIT_URL: 'http://127.0.0.1:56424',
      GETSTUDY_TEST_APP_URL: 'http://127.0.0.1:3210',
    },
  );
  assert.equal(isolated.projectId, 'gsaudit3c77');
  assert.equal(isolated.dbContainer, 'supabase_db_gsaudit3c77');
  assert.equal(isolated.apiUrl, 'http://127.0.0.1:56421');
  assert.equal(isolated.appUrl, 'http://127.0.0.1:3210');

  const inherited = buildInheritedTargetEnv(isolated, { PATH: 'x' });
  assert.equal(inherited.GETSTUDY_TEST_PROJECT_ID, 'gsaudit3c77');
  assert.equal(inherited.GETSTUDY_TEST_DB_CONTAINER, 'supabase_db_gsaudit3c77');
  assert.equal(inherited.GETSTUDY_TEST_API_URL, 'http://127.0.0.1:56421');
});

test('resolveLocalTestTarget rejects non-loopback URLs, container mismatches, and shell injection attempts', () => {
  assert.throws(
    () => assertLoopbackHttpUrl('https://sxysbynbptjfefjcdoow.supabase.co'),
    LocalTestTargetError,
  );
  assert.throws(
    () => assertLoopbackHttpUrl('http://127.0.0.1:55421/rest/v1'),
    LocalTestTargetError,
  );
  assert.throws(
    () => assertLoopbackHttpUrl('http://user:pass@127.0.0.1:55421'),
    LocalTestTargetError,
  );
  assert.throws(
    () => resolveLocalTestTarget({}, { GETSTUDY_TEST_PROJECT_ID: 'GetStudy;rm -rf' }),
    LocalTestTargetError,
  );
  assert.throws(
    () =>
      resolveLocalTestTarget(
        {},
        {
          GETSTUDY_TEST_PROJECT_ID: 'gsaudit3c77',
          GETSTUDY_TEST_DB_CONTAINER: 'supabase_db_GetStudy',
        },
      ),
    /does not match project/,
  );
  assert.throws(
    () => resolveLocalTestTarget({}, { GETSTUDY_TEST_PROJECT_ID: '' }),
    LocalTestTargetError,
  );
  assert.throws(
    () => execTargetPsqlSync({ dbContainer: 'supabase_db_evil; rm -rf /' }, { command: 'select 1' }),
    LocalTestTargetError,
  );
  assert.equal(readSupabaseConfigProjectId(process.cwd()), 'GetStudy');
  assert.throws(
    () => readVerifiedSupabaseStatus({ projectId: 'gsaudit3c77', apiUrl: 'http://127.0.0.1:56421' }, {}),
    /Refusing to run against Supabase workdir project "GetStudy"/,
  );
});

test('assertSupabaseStatusMatchesTarget aborts on wrong API URL, Mailpit URL, project ID, or non-loopback DB_URL', () => {
  const target = resolveLocalTestTarget(
    {},
    {
      GETSTUDY_TEST_PROJECT_ID: 'gsaudit3c77',
      GETSTUDY_TEST_API_URL: 'http://127.0.0.1:56421',
      GETSTUDY_TEST_MAILPIT_URL: 'http://127.0.0.1:56424',
    },
  );

  // Valid match passes
  assert.ok(
    assertSupabaseStatusMatchesTarget(
      {
        API_URL: 'http://127.0.0.1:56421',
        MAILPIT_URL: 'http://127.0.0.1:56424',
        PROJECT_ID: 'gsaudit3c77',
        DB_URL: 'postgresql://postgres:postgres@127.0.0.1:56422/postgres',
      },
      target,
      { requireMailpit: true },
    ),
  );

  // Wrong API_URL (e.g. default developer stack 55421) is rejected BEFORE any mutation
  assert.throws(
    () =>
      assertSupabaseStatusMatchesTarget(
        { API_URL: 'http://127.0.0.1:55421', MAILPIT_URL: 'http://127.0.0.1:55424' },
        target,
      ),
    /unexpected Supabase API_URL/,
  );

  // Wrong PROJECT_ID is rejected
  assert.throws(
    () =>
      assertSupabaseStatusMatchesTarget(
        { API_URL: 'http://127.0.0.1:56421', PROJECT_ID: 'GetStudy' },
        target,
      ),
    /unexpected|Refusing to run against Supabase project/,
  );

  // Remote DB_URL is rejected
  assert.throws(
    () =>
      assertSupabaseStatusMatchesTarget(
        {
          API_URL: 'http://127.0.0.1:56421',
          DB_URL: 'postgresql://postgres:pw@db.prod.supabase.co:5432/postgres',
        },
        target,
      ),
    /non-loopback DB_URL/,
  );

  const dockerEnv = buildLocalDockerEnv({ PATH: '/bin', OPENROUTER_API_KEY: 'secret' }, { minimal: true });
  assert.equal(dockerEnv.DOCKER_HOST, localEngine);
  assert.equal(dockerEnv.DOCKER_CONTEXT, '');
  assert.equal(dockerEnv.OPENROUTER_API_KEY, undefined);
});
