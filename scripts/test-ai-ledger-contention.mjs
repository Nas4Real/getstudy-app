import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { localEngine } from './ai-fixture-parser.mjs';

const execFileAsync = promisify(execFile);

function psqlSync(sql) {
  return execFileSync(
    'docker',
    ['--host', localEngine, 'exec', '-i', 'supabase_db_GetStudy', 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'],
    {
      input: sql,
      encoding: 'utf8',
      env: { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: localEngine },
    },
  ).trim();
}

async function psqlAsync(sql) {
  const { stdout } = await execFileAsync(
    'docker',
    ['--host', localEngine, 'exec', 'supabase_db_GetStudy', 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    {
      encoding: 'utf8',
      env: { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: localEngine },
    },
  );
  return stdout.trim();
}

test('parallel Postgres ledger contention prevents double-spend, double-claim, and receipt races with zero deadlocks', async (t) => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const endpointId = `ep-contend-${suffix}`;
  const userId = randomUUID();
  const periodKey = new Date().toISOString().slice(0, 7);
  const runId = randomUUID();
  const prevExternalDisabled = psqlSync(
    `select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`,
  );

  const savedActive = JSON.parse(
    psqlSync(
      `select json_build_object('generation', generation, 'active_revision_id', active_revision_id) from course_ai.active_configs where environment = 'local';`,
    ),
  );
  const prevActivePolicyId = psqlSync(
    `select policy_id::text from course_ai.budget_policies where period_key = '${periodKey}' and active limit 1;`,
  );

  t.after(() => {
    // Always restore zero-spend default posture & delete synthetic contention fixture rows
    const restoreActiveRev = savedActive.active_revision_id ? `'${savedActive.active_revision_id}'::uuid` : 'null';
    psqlSync(`
      begin;
      delete from course_ai.ledger_attempts where user_id = '${userId}'::uuid or endpoint_id = '${endpointId}';
      delete from course_ai.account_quotas where user_id = '${userId}'::uuid;
      update course_ai.active_configs
         set generation = ${Number(savedActive.generation)},
             active_revision_id = ${restoreActiveRev},
             updated_at = statement_timestamp()
       where environment = 'local';
      delete from course_ai.config_revisions
       where config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}';
      delete from course_ai.budget_policies where approved_by = 'contention-test';
      ${prevActivePolicyId ? `update course_ai.budget_policies set active = true where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
      delete from course_ai.endpoint_approvals where endpoint_id = '${endpointId}';
      update course_ai.emergency_controls
         set disabled = ${prevExternalDisabled === 't' ? 'true' : 'false'},
             updated_at = statement_timestamp()
       where control_key = 'external_inference_disabled';
      commit;
    `);
    // Verify post-test DB invariants remain zero-spend & disabled
    const approvedCount = Number(
      psqlSync(`select count(*) from course_ai.endpoint_approvals where approval_status = 'approved';`),
    );
    const extDisabled = psqlSync(
      `select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`,
    );
    assert.equal(approvedCount, 0);
    assert.equal(extDisabled, 't');
  });

  // Provision isolated contention fixture atomically:
  // - 1000 nano-USD/token input + output -> 1000 input + 500 output = 1,500 micro-USD per attempt
  // - account cap = 5,000 micro-USD (fits at most 3 attempts: 3 * 1,500 = 4,500 <= 5,000; 4th = 6,000 > 5,000)
  // - concurrency cap = 3
  const setup = JSON.parse(
    psqlSync(`
      begin;
      ${prevActivePolicyId ? `update course_ai.budget_policies set active = false where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
      insert into course_ai.endpoint_approvals (
        endpoint_id, provider, model_revision, modality, capability_class,
        region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
        input_nano_usd_per_token, output_nano_usd_per_token,
        max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
      ) values (
        '${endpointId}', 'openrouter-test', 'test/model-v1', 'text', 'routine_tutor',
        'eu-west', 'zero_retention', true, false, true,
        1000, 1000, 100, 1000000, 3, 'approved', 'contention-test', now(), now() + interval '1 day'
      );

      insert into course_ai.config_revisions (
        environment, version_number, draft_revision, status, config_json, config_sha256,
        validation_passed, created_by, updated_by, published_by, published_at
      )
      select
        'local',
        coalesce((select max(version_number) from course_ai.config_revisions where environment = 'local'), 0) + 1,
        1,
        'published',
        cfg,
        encode(sha256(convert_to(cfg::text, 'UTF8')), 'hex'),
        true,
        '${userId}'::uuid, '${userId}'::uuid, '${userId}'::uuid, now()
      from (
        select jsonb_build_object(
          'schemaVersion', 'ai-studio-config-v1',
          'routing', jsonb_build_object('routineTutorEndpointId', '${endpointId}', 'routineTutorBackupEndpointId', null),
          'retrieval', jsonb_build_object('embeddingSpaceId', 'e5-small-v1', 'denseFallbackEnabled', false, 'rrfK', 60, 'maxEvidenceSpans', 6),
          'prompts', jsonb_build_object('courseExplainerVersion', 'v1.0.0'),
          'skills', jsonb_build_object('enabledBuiltins', jsonb_build_array('course_explainer_v1')),
          'cachePolicy', jsonb_build_object('privateResponseCacheEnabled', false, 'retrievalEpochCacheEnabled', false),
          'deferredCapabilities', jsonb_build_object('accountWritesEnabled', false, 'deepRouteEnabled', false, 'visualRouteEnabled', false, 'voiceEnabled', false, 'memoryEnabled', false)
        ) as cfg
      ) s;

      update course_ai.config_revisions r
         set evaluated_generation = a.generation,
             evaluated_binding = course_ai.review_binding(r, a.generation),
             passing_report_sha256 = repeat('c', 64)
        from course_ai.active_configs a
       where r.environment = 'local'
         and r.config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}'
         and a.environment = 'local';

      update course_ai.active_configs
         set generation = generation + 1,
             active_revision_id = (
               select revision_id from course_ai.config_revisions
               where environment = 'local'
                 and config_json #>> '{routing,routineTutorEndpointId}' = '${endpointId}'
               order by version_number desc limit 1
             ),
             updated_at = statement_timestamp()
       where environment = 'local';

      insert into course_ai.budget_policies (
        period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
        default_account_cap_micro_usd, active, approved_by, approved_at,
        runtime_environment,
        account_rpm, account_tpm, account_concurrency,
        provider_rpm, provider_tpm, provider_concurrency,
        global_rpm, global_tpm, global_concurrency
      ) values (
        '${periodKey}', 100000, 50000, 50000, 5000, true, 'contention-test', now(),
        'local',
        100, 1000000, 3,
        100, 1000000, 3,
        100, 1000000, 3
      );

      update course_ai.emergency_controls
         set disabled = false, updated_at = statement_timestamp()
       where control_key = 'external_inference_disabled';

      select json_build_object(
        'revisionId', (select active_revision_id from course_ai.active_configs where environment = 'local'),
        'policyId', (select policy_id from course_ai.budget_policies where approved_by = 'contention-test' and active limit 1)
      );
      commit;
    `),
  );
  assert.ok(setup.revisionId && setup.policyId);

  // Wave 1: 12 parallel reserve_attempt connections racing against a 3-slot / 5,000 micro-USD cap
  const reservePromises = Array.from({ length: 12 }, (_, idx) => {
    const key = `k-${suffix}-${idx}`;
    const hash = String(idx).padStart(64, '0');
    return psqlAsync(`
      select course_ai.reserve_attempt(
        '${userId}'::uuid, '${runId}'::uuid, null::uuid, '${endpointId}', 'tutor', 'student_pool',
        '${periodKey}', '${hash}', '${key}', 1000, 500
      )::text;
    `);
  });

  const reserveRaw = await Promise.all(reservePromises);
  const reserveResults = reserveRaw.map((row) => JSON.parse(row));
  const reserved = reserveResults.filter((r) => r.state === 'reserved' && r.attemptId && !r.error);
  const denied = reserveResults.filter((r) => typeof r.error === 'string');

  assert.equal(
    reserved.length,
    3,
    `Expected exactly 3 admitted reservations under cap=5000/concurrency=3, got ${reserved.length} (sample: ${JSON.stringify(reserveResults[0])})`,
  );
  assert.equal(denied.length, 9);
  for (const r of reserved) {
    assert.equal(Number(r.reservedMicroUsd), 1500);
  }
  const totalExposure = Number(
    psqlSync(`select coalesce(sum(reserved_micro_usd), 0) from course_ai.ledger_attempts where user_id = '${userId}'::uuid and dispatch_state = 'reserved';`),
  );
  assert.equal(totalExposure, 4500);

  // Wave 2: 8 parallel claim_dispatch connections racing for the EXACT same attempt_id
  const targetAttemptId = reserved[0].attemptId;
  const claimPromises = Array.from({ length: 8 }, () =>
    psqlAsync(`select course_ai.claim_dispatch('${targetAttemptId}'::uuid, '${userId}'::uuid)::text;`),
  );
  const claimRaw = await Promise.all(claimPromises);
  const claimResults = claimRaw.map((row) => JSON.parse(row));
  const claimed = claimResults.filter((r) => r.state === 'sending' && !r.error);
  const alreadyDispatched = claimResults.filter((r) => r.error === 'already_dispatched');
  assert.equal(claimed.length, 1, `Expected exactly 1 claim_dispatch winner, got ${claimed.length}`);
  assert.equal(alreadyDispatched.length, 7);

  // Wave 3: 6 parallel settle_attempt connections racing with distinct receipt IDs
  const settlePromises = Array.from({ length: 6 }, (_, idx) =>
    psqlAsync(`
      select course_ai.settle_attempt(
        '${targetAttemptId}'::uuid, 'rcpt-${suffix}-${idx}', 800, 400, 'settled', 200, null::integer
      )::text;
    `),
  );
  const settleRaw = await Promise.all(settlePromises);
  const settleResults = settleRaw.map((row) => JSON.parse(row));
  const settledOk = settleResults.filter((r) => r.state === 'settled' && !r.error);
  const alreadySettled = settleResults.filter((r) => r.error === 'already_settled');
  assert.equal(settledOk.length, 1, `Expected exactly 1 winning settle_attempt, got ${settledOk.length}`);
  assert.equal(alreadySettled.length, 5, `Expected 5 already_settled responses, got ${alreadySettled.length}`);
});
