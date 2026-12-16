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

test('T3.2: 26-connection parallel workflow envelope contention, zero double-count, crash-transition & UTC rollover', async (t) => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const solverEp = `ep-wf-sol-${suffix}`;
  const criticEp = `ep-wf-crit-${suffix}`;
  const userId = randomUUID();
  const runId = randomUUID();
  const periodNow = new Date().toISOString().slice(0, 7);
  const [yrStr, moStr] = periodNow.split('-');
  const nextMonthDate = new Date(Date.UTC(Number(yrStr), Number(moStr), 1));
  const periodNext = nextMonthDate.toISOString().slice(0, 7);
  const prevExternalDisabled = psqlSync(
    `select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`,
  );
  const prevActivePolicyId = psqlSync(
    `select policy_id::text from course_ai.budget_policies where period_key = '${periodNow}' and active limit 1;`,
  );
  const prevApprovedCount = Number(
    psqlSync(`select count(*) from course_ai.endpoint_approvals where approval_status = 'approved';`),
  );

  t.after(() => {
    psqlSync(`
      begin;
      delete from course_ai.workflow_envelope_leaves
       where envelope_id in (select envelope_id from course_ai.workflow_envelopes where user_id = '${userId}'::uuid);
      delete from course_ai.ledger_attempts where user_id = '${userId}'::uuid or endpoint_id in ('${solverEp}', '${criticEp}');
      delete from course_ai.workflow_envelopes where user_id = '${userId}'::uuid;
      delete from course_ai.account_quotas where user_id = '${userId}'::uuid;
      delete from course_ai.budget_policies where approved_by = 'wf-contention-${suffix}';
      ${prevActivePolicyId ? `update course_ai.budget_policies set active = true where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
      delete from course_ai.endpoint_approvals where endpoint_id in ('${solverEp}', '${criticEp}');
      update course_ai.emergency_controls
         set disabled = ${prevExternalDisabled === 't' ? 'true' : 'false'},
             updated_at = statement_timestamp()
       where control_key = 'external_inference_disabled';
      commit;
    `);
    const approvedCount = Number(
      psqlSync(`select count(*) from course_ai.endpoint_approvals where approval_status = 'approved';`),
    );
    const leakedTestEndpoints = Number(
      psqlSync(`select count(*) from course_ai.endpoint_approvals where endpoint_id in ('${solverEp}', '${criticEp}');`),
    );
    const extDisabled = psqlSync(
      `select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled';`,
    );
    assert.equal(leakedTestEndpoints, 0);
    assert.equal(approvedCount, prevApprovedCount);
    assert.equal(extDisabled, prevExternalDisabled);
  });

  // Provision 2 approved endpoints (1000 nano-USD/tok in & out) + 10,000 micro-USD account cap in current UTC month
  psqlSync(`
    begin;
    ${prevActivePolicyId ? `update course_ai.budget_policies set active = false where policy_id = '${prevActivePolicyId}'::uuid;` : ''}
    insert into course_ai.endpoint_approvals (
      endpoint_id, provider, model_revision, modality, capability_class,
      region, retention_policy, zdr_enforced, allow_data_collection, private_data_approved,
      input_nano_usd_per_token, output_nano_usd_per_token,
      max_rpm, max_tpm, max_concurrency, approval_status, approved_by, approved_at, expires_at
    ) values
    (
      '${solverEp}', 'DeepInfra', 'qwen/qwen4-35b-a3b', 'vision', 'vision_tutor',
      'global', 'zdr', true, false, true,
      1000, 1000, 500, 5000000, 50, 'approved', 'wf-contention-${suffix}', now(), now() + interval '30 days'
    ),
    (
      '${criticEp}', 'Together', 'deepseek/deepseek-v4.1-flash-1214', 'vision', 'decision',
      'global', 'zdr', true, false, true,
      1000, 1000, 500, 5000000, 50, 'approved', 'wf-contention-${suffix}', now(), now() + interval '30 days'
    );

    insert into course_ai.budget_policies (
      period_key, global_cap_micro_usd, student_pool_micro_usd, shared_pool_micro_usd,
      default_account_cap_micro_usd, active, approved_by, approved_at
    ) values
      ('${periodNow}', 50000, 20000, 30000, 10000, true, 'wf-contention-${suffix}', now());

    update course_ai.emergency_controls
       set disabled = false, updated_at = statement_timestamp()
     where control_key = 'external_inference_disabled';
    commit;
  `);

  // Wave 1: 26 parallel connections racing reserve_workflow_envelope (each workflow = 2000 solver + 1000 critic = 3000 micro-USD)
  // Account cap = 10,000 => at most 3 workflows admitted (9,000 <= 10,000; 4th = 12,000 > 10,000).
  const stagesJson = JSON.stringify([
    { stageName: 'solver', endpointId: solverEp, capability: 'vision_tutor', estInputTokens: 1000, estOutputTokens: 1000 },
    { stageName: 'critic_v2', endpointId: criticEp, capability: 'decision', estInputTokens: 500, estOutputTokens: 500 },
  ]).replace(/'/g, "''");

  const wave1 = await Promise.all(
    Array.from({ length: 26 }, (_, idx) => {
      const key = `wf-race-${suffix}-${idx}`;
      const hash = String(idx + 1).padStart(64, '0');
      return psqlAsync(`
        select course_ai.reserve_workflow_envelope(
          '${userId}'::uuid, '${runId}'::uuid, 'solve_vision_with_v2', 'student_pool',
          '${periodNow}', '${hash}', '${key}', '${stagesJson}'::jsonb
        )::text;
      `);
    }),
  );
  const parsedWave1 = wave1.map((row) => JSON.parse(row));
  const admitted = parsedWave1.filter((r) => r.state === 'open' && r.envelopeId && !r.error);
  const rejected = parsedWave1.filter((r) => r.error === 'account_budget_exhausted');

  assert.equal(admitted.length, 3, `Expected exactly 3 admitted envelopes out of 26 parallel workers, got ${admitted.length}`);
  assert.equal(rejected.length, 23, `Expected 23 account_budget_exhausted denials, got ${rejected.length}`);

  const expAfterWave1 = Number(
    psqlSync(`select course_ai.current_exposure_micro_usd('${periodNow}', '${userId}'::uuid, null);`),
  );
  assert.equal(expAfterWave1, 9000, 'Exposure must equal exactly 3 * 3000 = 9000 micro-USD');

  // Wave 2: 6 parallel connections racing convert_envelope_to_leaf_attempt on envelope[0] stage_index=0
  const env0 = admitted[0].envelopeId;
  const wave2 = await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      psqlAsync(`
        select course_ai.convert_envelope_to_leaf_attempt(
          '${env0}'::uuid, '${userId}'::uuid, 0, 'solver', '${solverEp}', 'vision_tutor',
          '${'a'.repeat(64)}', 'wf-leaf-${suffix}-${idx}', 1000, 1000, null::uuid
        )::text;
      `),
    ),
  );
  const parsedWave2 = wave2.map((row) => JSON.parse(row));
  const converted = parsedWave2.filter((r) => r.state === 'reserved' && r.attemptId && !r.error);
  const dupStage = parsedWave2.filter((r) => r.error === 'stage_already_converted');
  assert.equal(converted.length, 1, 'Exactly 1 parallel worker wins stage 0 conversion');
  assert.equal(dupStage.length, 5, '5 competing workers get stage_already_converted');

  // Zero double-counting check: exposure MUST still be EXACTLY 9000 after parent->child transfer!
  const expAfterConvert = Number(
    psqlSync(`select course_ai.current_exposure_micro_usd('${periodNow}', '${userId}'::uuid, null);`),
  );
  assert.equal(expAfterConvert, 9000, 'Zero double-counting: exposure remains 9000 after parent-to-child conversion');

  // Crash scenario A: Crash after reserve before leaf claim on envelope[1] -> release_unused_envelope reclaims full 3000
  const env1 = admitted[1].envelopeId;
  const rel1 = JSON.parse(
    psqlSync(`select course_ai.release_unused_envelope('${env1}'::uuid, '${userId}'::uuid)::text;`),
  );
  assert.equal(Number(rel1.releasedUnclaimedMicroUsd), 3000);
  assert.equal(
    Number(psqlSync(`select course_ai.current_exposure_micro_usd('${periodNow}', '${userId}'::uuid, null);`)),
    6000,
  );

  // Crash scenario B: Crash after dispatch before receipt (uncertain) on env0 leaf 0 -> release_unused_envelope MUST RETAIN uncertain 2000 hold!
  const leaf0 = converted[0].attemptId;
  const claim0 = JSON.parse(
    psqlSync(`select course_ai.claim_envelope_leaf_dispatch('${env0}'::uuid, '${leaf0}'::uuid, '${userId}'::uuid)::text;`),
  );
  assert.equal(claim0.state, 'sending');
  const unc0 = JSON.parse(
    psqlSync(`select course_ai.settle_envelope_leaf('${env0}'::uuid, '${leaf0}'::uuid, null, 0, 0, 'uncertain', 504)::text;`),
  );
  assert.equal(unc0.state, 'uncertain_quarantined');
  const rel0 = JSON.parse(
    psqlSync(`select course_ai.release_unused_envelope('${env0}'::uuid, '${userId}'::uuid)::text;`),
  );
  assert.equal(Number(rel0.releasedUnclaimedMicroUsd), 1000, 'Only unclaimed critic hold (1000) is released');
  assert.equal(Number(rel0.retainedLeafExposureMicroUsd), 2000, 'Uncertain solver hold (2000) is RETAINED');

  // Exposure in periodNow = 2000 (uncertain env0) + 3000 (open env2) = 5000.
  // Conservative UTC rollover invariant: unresolved holds (uncertain leaves + open envelopes) cross the billing boundary into periodNext!
  assert.equal(
    Number(psqlSync(`select course_ai.current_exposure_micro_usd('${periodNow}', '${userId}'::uuid, null);`)),
    5000,
  );
  assert.equal(
    Number(psqlSync(`select course_ai.current_exposure_micro_usd('${periodNext}', '${userId}'::uuid, null);`)),
    5000,
    'Outstanding uncertain leaf (2000) + open parent envelope (3000) must cross UTC billing boundary conservatively',
  );

  // Late duplicate receipt replay on env2 (settled leaf) is idempotent and never double-charges
  const env2 = admitted[2].envelopeId;
  const conv2 = JSON.parse(
    psqlSync(`
      select course_ai.convert_envelope_to_leaf_attempt(
        '${env2}'::uuid, '${userId}'::uuid, 0, 'critic_v2', '${criticEp}', 'decision',
        '${'b'.repeat(64)}', 'wf-leaf-env2-${suffix}', 500, 500, null::uuid
      )::text;
    `),
  );
  assert.equal(conv2.state, 'reserved');
  const clm2 = JSON.parse(
    psqlSync(`select course_ai.claim_envelope_leaf_dispatch('${env2}'::uuid, '${conv2.attemptId}'::uuid, '${userId}'::uuid)::text;`),
  );
  assert.equal(clm2.state, 'sending');
  const set2a = JSON.parse(
    psqlSync(`select course_ai.settle_envelope_leaf('${env2}'::uuid, '${conv2.attemptId}'::uuid, 'rcpt-dup-${suffix}', 400, 400, 'settled', 200)::text;`),
  );
  assert.equal(set2a.state, 'settled');
  assert.equal(set2a.idempotent, false);
  const set2b = JSON.parse(
    psqlSync(`select course_ai.settle_envelope_leaf('${env2}'::uuid, '${conv2.attemptId}'::uuid, 'rcpt-dup-${suffix}', 400, 400, 'settled', 200)::text;`),
  );
  assert.equal(set2b.state, 'settled');
  assert.equal(set2b.idempotent, true);

  // Release env2's remaining unclaimed 2000 hold: settled 800 stays in 2033-01 only, while uncertain 2000 still crosses into 2033-02!
  const rel2 = JSON.parse(
    psqlSync(`select course_ai.release_unused_envelope('${env2}'::uuid, '${userId}'::uuid)::text;`),
  );
  assert.equal(Number(rel2.releasedUnclaimedMicroUsd), 2000);
  assert.equal(
    Number(psqlSync(`select course_ai.current_exposure_micro_usd('${periodNow}', '${userId}'::uuid, null);`)),
    2800,
    'Current-month exposure = 2000 uncertain + 800 settled = 2800',
  );
  assert.equal(
    Number(psqlSync(`select course_ai.current_exposure_micro_usd('${periodNext}', '${userId}'::uuid, null);`)),
    2000,
    'Next-month exposure carries only the 2000 uncertain hold; settled 800 stays in current month',
  );
});
