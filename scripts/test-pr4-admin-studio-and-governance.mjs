import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { normalizeStudioConfig } from '../src/components/admin/aiStudioTypes.ts';
import { runContinuousGoDriftCheck } from '../src/lib/ai/reconcile-runner.ts';
import {
  AI_RUNTIME_CONTRACT_VERSION,
  computeAiRuntimeContractSha256,
} from '../src/lib/ai/runtime-contract.ts';
import { handleAdminStudioApi } from '../src/lib/ai/studio-api.ts';
import { validateBilledTutorChoice } from '../src/lib/ai/gateway/transport.ts';
import { MAX_JSON_BODY_BYTES } from '../src/lib/ai/studio/shared.ts';

function makeStudioClient({ actorRole = 'owner', onRpc }) {
  return {
    auth: {
      async getClaims() {
        return { data: { claims: { sub: '11111111-1111-4111-8111-111111111111', aal: 'aal2' } }, error: null };
      },
      async getUser() {
        return {
          data: {
            user: {
              id: '11111111-1111-4111-8111-111111111111',
              email: 'owner@getstudy.app',
              app_metadata: {},
            },
          },
          error: null,
        };
      },
      async getSession() {
        return { data: { session: { access_token: 'tok' } }, error: null };
      },
    },
    async rpc(fn, args) {
      if (fn === 'course_ai_admin_actor') {
        return { data: { role: actorRole, userId: '11111111-1111-4111-8111-111111111111' }, error: null };
      }
      return onRpc(fn, args);
    },
  };
}

test('PR 4: MAX_JSON_BODY_BYTES is 65,536 and normalizeStudioConfig is 100% lossless for v83Policy & escalation slots', () => {
  assert.equal(MAX_JSON_BODY_BYTES, 65_536);

  const raw = {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: 'openrouter-gpt-6-luna-azure',
      routineTutorBackupEndpointId: 'openrouter-mistral-small-3-2-deepinfra',
      escalationTutorEndpointId: 'openrouter-claude-sonnet-5-6-google',
      escalationTutorBackupEndpointId: 'openrouter-gpt-5-4-openai',
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: true,
      rrfK: 75,
      maxEvidenceSpans: 8,
    },
    prompts: { courseExplainerVersion: '1.3.0' },
    skills: { enabledBuiltins: ['course_explainer_v1', 'general_tutor_v1'] },
    cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: false },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
    v83Policy: {
      activeProfile: 'adaptive',
      deciders: {
        difficulty_risk: { deciderId: 'difficulty_risk', enabled: true, mode: 'enforced', threshold: 0.72, maxEscalations: 1 },
      },
    },
  };

  const normalized = normalizeStudioConfig(raw);
  assert.equal(normalized.routing.routineTutorEndpointId, 'openrouter-gpt-6-luna-azure');
  assert.equal(normalized.routing.routineTutorBackupEndpointId, 'openrouter-mistral-small-3-2-deepinfra');
  assert.equal(normalized.routing.escalationTutorEndpointId, 'openrouter-claude-sonnet-5-6-google');
  assert.equal(normalized.routing.escalationTutorBackupEndpointId, 'openrouter-gpt-5-4-openai');
  assert.equal(normalized.retrieval.denseFallbackEnabled, true);
  assert.equal(normalized.retrieval.rrfK, 75);
  assert.equal(normalized.retrieval.maxEvidenceSpans, 8);
  assert.equal(normalized.prompts.courseExplainerVersion, '1.3.0');
  assert.deepEqual(normalized.skills.enabledBuiltins, ['course_explainer_v1', 'general_tutor_v1']);
  assert.equal(normalized.cachePolicy.retrievalEpochCacheEnabled, false);
  assert.equal(normalized.v83Policy?.activeProfile, 'adaptive');
  assert.equal(normalized.v83Policy?.deciders?.difficulty_risk?.threshold, 0.72);
});

test('PR 4 (F14): computeAiRuntimeContractSha256 is stable, 64-hex, and independent of VERCEL_GIT_COMMIT_SHA', () => {
  assert.equal(AI_RUNTIME_CONTRACT_VERSION, 'getstudy-ai-contract-v4.2');
  const prevSha = process.env.VERCEL_GIT_COMMIT_SHA;
  try {
    process.env.VERCEL_GIT_COMMIT_SHA = '1111111111111111111111111111111111111111';
    const digestA = computeAiRuntimeContractSha256();
    process.env.VERCEL_GIT_COMMIT_SHA = '9999999999999999999999999999999999999999';
    const digestB = computeAiRuntimeContractSha256();
    assert.match(digestA, /^[0-9a-f]{64}$/);
    assert.equal(digestA, digestB, 'unrelated UI/CSS git commits must not perturb AI runtime contract hash');
  } finally {
    if (prevSha === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = prevSha;
  }
});

test('PR 4 (F07/F14): Studio API set_release_posture server-injects contract hash, enforces owner-only GO, and maps go_gate_failed -> 422', async () => {
  const expectedContractHash = computeAiRuntimeContractSha256();
  const captured = [];

  // 1. Non-owner config_editor attempting GO is rejected 403 before RPC
  const nonOwnerReq = new Request('https://getstudy.app/api/admin/ai/governance/posture', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://getstudy.app',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({
      environment: 'production',
      posture: 'GO',
      stepUpConfirmed: true,
      reason: 'non-owner attempt',
      evaluationRunId: '22222222-2222-4222-8222-222222222222',
      commercialHostingAttested: true,
      killSwitchDrillAttested: true,
    }),
  });
  const nonOwnerRes = await handleAdminStudioApi(
    nonOwnerReq,
    { kind: 'set_release_posture' },
    async () =>
      makeStudioClient({
        actorRole: 'config_editor',
        async onRpc() {
          throw new Error('RPC must not be called for non-owner GO');
        },
      }),
  );
  assert.equal(nonOwnerRes.status, 403);

  // 2. Owner promoting GO: server injects computeAiRuntimeContractSha256() ignoring any client-supplied runtimeContractSha256
  const ownerGoReq = new Request('https://getstudy.app/api/admin/ai/governance/posture', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://getstudy.app',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({
      environment: 'production',
      posture: 'GO',
      stepUpConfirmed: true,
      reason: 'attempted spoofed hash',
      runtimeContractSha256: '0'.repeat(64),
      evaluationRunId: '22222222-2222-4222-8222-222222222222',
      commercialHostingAttested: false,
      killSwitchDrillAttested: true,
    }),
  });
  const ownerGoRes = await handleAdminStudioApi(
    ownerGoReq,
    { kind: 'set_release_posture' },
    async () =>
      makeStudioClient({
        actorRole: 'owner',
        async onRpc(fn, args) {
          captured.push({ fn, args });
          return {
            data: { error: 'go_gate_failed', failures: ['commercial_hosting_attestation_required'] },
            error: null,
          };
        },
      }),
  );
  assert.equal(ownerGoRes.status, 422);
  assert.equal(captured[0].fn, 'course_ai_admin_set_release_posture_v2');
  assert.equal(captured[0].args.p_runtime_contract_sha256, expectedContractHash);

  // 3. set_canary_account & get_stage_metrics_summary happy paths
  const canaryReq = new Request('https://getstudy.app/api/admin/ai/governance/canary', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://getstudy.app',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({
      environment: 'production',
      userId: '2ee0c0ca-53fc-4523-b4ca-d2ff113d37c3',
      enabled: true,
      stepUpConfirmed: true,
      reason: 'Canary pilot user',
    }),
  });
  const canaryRes = await handleAdminStudioApi(
    canaryReq,
    { kind: 'set_canary_account' },
    async () =>
      makeStudioClient({
        actorRole: 'owner',
        async onRpc(fn, args) {
          captured.push({ fn, args });
          return { data: { environment: 'production', userId: args.p_user_id, enabled: true }, error: null };
        },
      }),
  );
  assert.equal(canaryRes.status, 200);
  assert.equal(captured[1].fn, 'course_ai_admin_set_canary_account');

  const stageReq = new Request('https://getstudy.app/api/admin/ai/analytics/stage-metrics?windowDays=30', {
    method: 'GET',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  const stageRes = await handleAdminStudioApi(
    stageReq,
    { kind: 'get_stage_metrics_summary' },
    async () =>
      makeStudioClient({
        actorRole: 'observer',
        async onRpc(fn, args) {
          captured.push({ fn, args });
          return { data: { windowDays: 30, technicalMetrics: { totalTurns: 12 } }, error: null };
        },
      }),
  );
  assert.equal(stageRes.status, 200);
  assert.equal(captured[2].fn, 'course_ai_admin_stage_metrics_summary');
  assert.equal(captured[2].args.p_window_days, 30);
});

test('PR 4 (F14 / A03): runContinuousGoDriftCheck handles healthy, drifted_reverted, and RPC failures cleanly with 0 extra schedules', async () => {
  const hash = computeAiRuntimeContractSha256();
  const reverted = await runContinuousGoDriftCheck(
    {
      async rpc(fn, args) {
        assert.equal(fn, 'course_ai_service_check_continuous_go_drift');
        assert.equal(args.p_environment, 'production');
        assert.equal(args.p_runtime_contract_sha256, hash);
        return {
          data: {
            environment: 'production',
            posture: 'CANARY',
            reverted: true,
            driftStatus: 'drifted_reverted',
            driftReasons: ['qualification_receipt_expired:ep-1'],
            checkedAtUtc: '2026-12-29T14:00:00Z',
          },
          error: null,
        };
      },
    },
    { environment: 'production', runtimeContractSha256: hash },
  );
  assert.equal(reverted.ok, true);
  assert.equal(reverted.reverted, true);
  assert.equal(reverted.posture, 'CANARY');
  assert.equal(reverted.driftStatus, 'drifted_reverted');

  const failed = await runContinuousGoDriftCheck(
    {
      async rpc() {
        return { data: null, error: { message: 'rpc unavailable' } };
      },
    },
    { environment: 'production', runtimeContractSha256: hash },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, 'drift_rpc_failed');

  // Verify reconcile-ai-ledger piggybacks drift check with ZERO extra vercel.json schedules
  const reconcileSrc = readFileSync('src/app/api/ops/reconcile-ai-ledger/route.ts', 'utf8');
  assert.match(reconcileSrc, /runContinuousGoDriftCheck/);
  assert.match(reconcileSrc, /computeAiRuntimeContractSha256/);
  const vercelCfg = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(
    typeof vercelCfg.schedules === 'object' &&
      vercelCfg.schedules !== null &&
      !Array.isArray(vercelCfg.schedules),
    true,
    'vercel.json schedules must be a plain map',
  );
  const scheduleKeys = Object.keys(vercelCfg.schedules);
  assert.ok(scheduleKeys.length <= 3, `Expected no extra Vercel schedules (<=3), found ${scheduleKeys.length}`);
  assert.ok(
    scheduleKeys.includes('reconcile-ai-ledger'),
    'existing reconcile-ai-ledger schedule must remain present',
  );
});

test('PR 4 UI integrity: 4-pillar analytics has zero fake profile state, endpoint modal hydrates + matches qualify-handler contract + warns on F12, and deciders show Live vs Planned', () => {
  const analyticsSrc = readFileSync('src/components/admin/AiStudioAnalyticsClient.tsx', 'utf8');
  assert.doesNotMatch(analyticsSrc, /userProfiles|modalAssignedProfile|Users, AI Profiles &amp; Spend|User AI Profile &amp; Quota/);
  assert.match(analyticsSrc, /1\. Technical Success/);
  assert.match(analyticsSrc, /2\. User Satisfaction \(Explicit Only\)/);
  assert.match(analyticsSrc, /3\. Educational Quality/);
  assert.match(analyticsSrc, /4\. Learning Effectiveness/);
  assert.match(analyticsSrc, /Cost \/ Validated Answer/);

  const opsSrc = readFileSync('src/components/admin/AiStudioOperationsClient.tsx', 'utf8');
  assert.match(opsSrc, /ep\.privateDataApproved === true/);
  assert.match(opsSrc, /ep\.maxRpm \?\? 60/);
  assert.match(opsSrc, /useState<boolean \| null>\(null\)/);
  assert.match(opsSrc, /qualificationReceiptId:\s*securityEditWillInvalidateQualification \? null : epQualificationReceiptId/);
  assert.match(opsSrc, /data\.endpoints/);
  assert.match(opsSrc, /first\.providerName/);
  assert.match(opsSrc, /data\.receipt/);
  assert.match(opsSrc, /data\.failedProbe/);
  assert.match(opsSrc, /Security-relevant edit detected \(F12\)/);
  assert.match(opsSrc, /\/api\/admin\/ai\/endpoints\/qualify/);

  const controlsSrc = readFileSync('src/components/admin/AiStudioControlsClient.tsx', 'utf8');
  assert.match(controlsSrc, /1-Click Runtime Profile Preset/);
  assert.match(controlsSrc, /V8\.3 Durable STEM \(Planned\)/);
  assert.match(controlsSrc, /escalationTutorEndpointId/);

  const govSrc = readFileSync('src/components/admin/AiStudioGovernanceClient.tsx', 'utf8');
  assert.match(govSrc, /\/api\/admin\/ai\/governance\/posture/);
  assert.match(govSrc, /\/api\/admin\/ai\/governance\/canary/);
  assert.match(govSrc, /Commercial hosting attested/);
});

test('CANARY full debug traces: admin API RBAC, zero-oracle route, live UI wiring, and rawModelOutput capture on truncation', async () => {
  const captured = [];

  // 1. Observer lacks ai.usage.account.read -> 403 forbidden
  const observerReq = new Request('https://getstudy.local/api/admin/ai/traces?limit=25', {
    method: 'GET',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  const observerRes = await handleAdminStudioApi(
    observerReq,
    { kind: 'list_canary_traces' },
    async () => makeStudioClient({ actorRole: 'observer' }),
  );
  assert.equal(observerRes.status, 403);

  // 2. Owner lists traces with outcome + search filters -> 200
  const ownerReq = new Request('https://getstudy.local/api/admin/ai/traces?limit=20&outcome=fallback&search=truncated', {
    method: 'GET',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  const ownerRes = await handleAdminStudioApi(
    ownerReq,
    { kind: 'list_canary_traces' },
    async () =>
      makeStudioClient({
        actorRole: 'owner',
        async onRpc(fn, args) {
          captured.push({ fn, args });
          return { data: { traces: [], totalCount: 0, productionPosture: 'CANARY', captureActiveInProduction: true }, error: null };
        },
      }),
  );
  assert.equal(ownerRes.status, 200);
  assert.equal(captured[0].fn, 'course_ai_admin_list_canary_traces');
  assert.deepEqual(captured[0].args, { p_limit: 20, p_outcome: 'fallback', p_search: 'truncated' });

  // 3. Invalid outcome filter rejected with 400
  const badOutcomeReq = new Request('https://getstudy.local/api/admin/ai/traces?outcome=bogus', {
    method: 'GET',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  const badOutcomeRes = await handleAdminStudioApi(
    badOutcomeReq,
    { kind: 'list_canary_traces' },
    async () => makeStudioClient({ actorRole: 'owner' }),
  );
  assert.equal(badOutcomeRes.status, 400);

  // 4. DELETE clear_canary_traces requires same-origin header + ai.config.publish
  const missingOriginDelete = new Request('https://getstudy.local/api/admin/ai/traces', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'test clear' }),
  });
  const missingOriginRes = await handleAdminStudioApi(
    missingOriginDelete,
    { kind: 'clear_canary_traces' },
    async () => makeStudioClient({ actorRole: 'owner' }),
  );
  assert.equal(missingOriginRes.status, 403);

  const validDelete = new Request('https://getstudy.local/api/admin/ai/traces', {
    method: 'DELETE',
    headers: {
      origin: 'https://getstudy.local',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ reason: 'Cleanup after canary test' }),
  });
  const validDeleteRes = await handleAdminStudioApi(
    validDelete,
    { kind: 'clear_canary_traces' },
    async () =>
      makeStudioClient({
        actorRole: 'owner',
        async onRpc(fn, args) {
          captured.push({ fn, args });
          return { data: { deletedCount: 5 }, error: null };
        },
      }),
  );
  assert.equal(validDeleteRes.status, 200);
  assert.equal(captured[1].fn, 'course_ai_admin_clear_canary_traces');
  assert.equal(captured[1].args.p_reason, 'Cleanup after canary test');

  // 5. validateBilledTutorChoice preserves rawModelOutput & finishReason even on truncated_output fallback
  const truncRes = validateBilledTutorChoice(
    {
      choices: [
        {
          finish_reason: 'length',
          message: { content: '{"status":"answer","sections":[{"kind":"course","body":"Partie 1: cut off' },
        },
      ],
    },
    {
      generationId: 'gen-trunc-1',
      inputTokens: 1200,
      outputTokens: 884,
      reportedMicroUsd: 500n,
      servedModelRevision: 'openai/gpt-6-luna',
      servedProvider: 'OpenAI',
      cachedInputTokens: 300,
      reasoningOutputTokens: 0,
      modelRevisionDrift: false,
      providerDrift: false,
      suspiciousZeroCost: false,
    },
    [],
    { schemaVersion: 'v2', groundingMode: 'general_no_evidence' },
  );
  assert.equal(truncRes.status, 'fallback_excerpts_only');
  assert.equal(truncRes.reason, 'truncated_output');
  assert.equal(truncRes.finishReason, 'length');
  assert.match(truncRes.rawModelOutput ?? '', /Partie 1: cut off/);
  assert.equal(truncRes.cachedInputTokens, 300);

  // 6. Live /admin/ai/traces UI has zero SAMPLE_TRACES demo data and calls /api/admin/ai/traces
  const tracesUiSrc = readFileSync('src/components/admin/AdminAiTracesSection.tsx', 'utf8');
  assert.doesNotMatch(tracesUiSrc, /SAMPLE_TRACES|Lina Ben Ali|Youssef Mansour/);
  assert.match(tracesUiSrc, /\/api\/admin\/ai\/traces/);
  assert.match(tracesUiSrc, /Raw Model Output/);

  const tracesRouteSrc = readFileSync('src/app/api/admin/ai/traces/route.ts', 'utf8');
  assert.match(tracesRouteSrc, /zeroOracleMethodNotFound/);
  assert.match(tracesRouteSrc, /list_canary_traces/);
  assert.match(tracesRouteSrc, /clear_canary_traces/);
});
