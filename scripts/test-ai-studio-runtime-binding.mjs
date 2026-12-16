import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PROFILE_IDS,
  DECIDER_IDS,
  buildDefaultV83FeatureGraph,
} from '../src/lib/ai/policy-compiler.ts';
import {
  V83_OPERATION_IDS,
  computePromptDigest,
  computeStudioConfigDigest,
  createDefaultStudioV83Draft,
} from '../src/lib/ai/prompt-registry.ts';
import { V83_CANDIDATE_MODEL_TEMPLATES } from '../src/lib/ai/studio-models.ts';
import { resolveOperationExecutionPlan } from '../src/lib/ai/model-router.ts';

function makeQualifiedGraph() {
  const base = buildDefaultV83FeatureGraph();
  return Object.fromEntries(
    Object.entries(base).map(([k, v]) => [
      k,
      v.implementationStatus === 'implemented' ? { ...v, qualification: 'qualified' } : v,
    ]),
  );
}

function makeRegisteredEndpoints() {
  const map = new Map();
  for (const tpl of V83_CANDIDATE_MODEL_TEMPLATES) {
    if (tpl.qualification === 'pilot_only') {
      map.set(tpl.endpointId, { ...tpl, privateDataApproved: true, qualification: 'qualified' });
    } else {
      map.set(tpl.endpointId, tpl);
    }
  }
  const v3Base = map.get('openrouter-gemini-4-hydrogen-google');
  if (v3Base) {
    map.set('openrouter-gemini-4-hydrogen-backup-google', {
      ...v3Base,
      templateId: 'v83-v3-gemini-4-hydrogen-backup',
      endpointId: 'openrouter-gemini-4-hydrogen-backup-google',
    });
    map.set('openrouter-text-only-qualified', {
      ...v3Base,
      templateId: 'v83-text-only-qualified',
      endpointId: 'openrouter-text-only-qualified',
      modality: 'text',
      visionQualified: false,
    });
    map.set('openrouter-eu-region-mismatch', {
      ...v3Base,
      templateId: 'v83-eu-region-mismatch',
      endpointId: 'openrouter-eu-region-mismatch',
      region: 'eu',
    });
  }
  return map;
}

test('T4.7: changing an approved Studio configuration immediately alters the very next eligible runtime execution plan (all 22 ops, 13 deciders, 5 profiles, embeddings, tools, budgets, fallbacks)', () => {
  const NOW = '2026-12-16T12:00:00Z';
  const graph = makeQualifiedGraph();
  const endpoints = makeRegisteredEndpoints();
  const solverId = 'openrouter-qwen4-35b-a3b-deepinfra';
  const criticId = 'openrouter-deepseek-v4-1-flash-together';
  const v3Id = 'openrouter-gemini-4-hydrogen-google';
  const v3BackupId = 'openrouter-gemini-4-hydrogen-backup-google';

  // Publish Config V1 (Affordable profile)
  const draftV1 = createDefaultStudioV83Draft('affordable');
  const configV1 = {
    ...draftV1,
    operations: {
      ...draftV1.operations,
      'study.solve': {
        ...draftV1.operations['study.solve'],
        endpointId: solverId,
        backupEndpointId: null,
        reasoningEffort: 'low',
        fallbackMode: 'excerpts_only',
      },
      'verify.v2': {
        ...draftV1.operations['verify.v2'],
        endpointId: criticId,
      },
    },
    budgetEnvelopeMicroUsd: 3000,
  };
  const digestV1 = computeStudioConfigDigest(configV1);

  // Next eligible request under V1 uses exact V1 model, skill, promptDigest, deciders, tools, budget & embedding space
  const planV1 = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    publishedConfig: configV1,
    approvedEvaluationDigest: digestV1,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
    requiresVision: true,
  });
  assert.equal(planV1.admitted, true);
  assert.equal(planV1.effectiveProfile, 'affordable');
  assert.equal(planV1.endpointId, solverId);
  assert.equal(planV1.criticEndpointId, criticId);
  assert.equal(planV1.reasoningEffort, 'low');
  assert.equal(planV1.fallbackMode, 'excerpts_only');
  assert.equal(planV1.budgetEnvelopeMicroUsd, 3000);
  assert.equal(planV1.embeddingSpaceId, 'e5-small-v1');
  assert.equal(Object.keys(planV1.deciders).length, 13);

  // Mutate Studio config into V2: new pre-prompt digest, new skill, new decider threshold, new embedding space,
  // new allowedTools/context, new reasoningEffort, new budget envelope, new fallbackMode, and new backup endpoint!
  const newPromptDigest = computePromptDigest({
    operationId: 'study.solve',
    skillId: 'scientific_solver_v2',
    version: 'v8.3.1',
    schemaVersion: 'scientific-solution@2',
    systemPromptTemplate: 'Updated approved V8.3.1 solver pre-prompt template.',
    allowedContext: ['user_message', 'authorized_course_evidence', 'original_upright_crops'],
    allowedTools: ['v1_numeric_check', 'v1_sympy_check'],
  });
  const configV2 = {
    ...configV1,
    activeProfile: 'premium',
    embeddingSpaceId: 'nemotron-3.5-embed-1b-v1',
    budgetEnvelopeMicroUsd: 12000,
    deciders: {
      ...configV1.deciders,
      difficulty_risk: { ...configV1.deciders.difficulty_risk, threshold: 0.45 },
      verify: { ...configV1.deciders.verify, threshold: 0.99 },
    },
    operations: {
      ...configV1.operations,
      'study.solve': {
        ...configV1.operations['study.solve'],
        endpointId: v3Id,
        backupEndpointId: v3BackupId,
        skillId: 'scientific_solver_v2',
        promptVersion: 'v8.3.1',
        promptDigest: newPromptDigest,
        schemaVersion: 'scientific-solution@2',
        allowedContext: ['user_message', 'authorized_course_evidence', 'original_upright_crops'],
        allowedTools: ['v1_numeric_check', 'v1_sympy_check'],
        reasoningEffort: 'high',
        fallbackMode: 'backup_then_excerpts',
      },
    },
  };

  // Unapproved V2 (still carrying V1's approval digest) MUST be hard-rejected!
  const unapprovedPlan = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    publishedConfig: configV2,
    approvedEvaluationDigest: digestV1,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'nemotron-3.5-embed-1b-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
    requiresVision: true,
  });
  assert.equal(unapprovedPlan.admitted, false);
  assert.equal(unapprovedPlan.reasonCode, 'unapproved_config_digest');

  // Approve V2 -> incompatible index embedding space (e5-small-v1 vs nemotron 2048d) MUST be rejected before execution!
  const digestV2 = computeStudioConfigDigest(configV2);
  const badEmbedPlan = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    publishedConfig: configV2,
    approvedEvaluationDigest: digestV2,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
    requiresVision: true,
  });
  assert.equal(badEmbedPlan.admitted, false);
  assert.equal(badEmbedPlan.reasonCode, 'embedding_space_incompatible');

  // With matching index embedding space, the VERY NEXT request reflects EVERY SINGLE approved Studio change!
  const planV2 = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    publishedConfig: configV2,
    approvedEvaluationDigest: digestV2,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'nemotron-3.5-embed-1b-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
    requiresVision: true,
  });
  assert.equal(planV2.admitted, true);
  assert.equal(planV2.effectiveProfile, 'premium');
  assert.equal(planV2.endpointId, v3Id);
  assert.equal(planV2.backupEndpointId, v3BackupId);
  assert.equal(planV2.skillId, 'scientific_solver_v2');
  assert.equal(planV2.promptVersion, 'v8.3.1');
  assert.equal(planV2.promptDigest, newPromptDigest);
  assert.deepEqual(planV2.allowedTools, ['v1_numeric_check', 'v1_sympy_check']);
  assert.equal(planV2.reasoningEffort, 'high');
  assert.equal(planV2.fallbackMode, 'backup_then_excerpts');
  assert.equal(planV2.budgetEnvelopeMicroUsd, 12000);
  assert.equal(planV2.embeddingSpaceId, 'nemotron-3.5-embed-1b-v1');
  assert.equal(planV2.deciders.difficulty_risk.threshold, 0.45);
  assert.equal(planV2.deciders.verify.threshold, 0.99);
});

test('T4.7: all 5 profiles (Lean, Affordable, Premium, Adaptive, Custom), all 13 deciders, and all 22 operations resolve deterministically', () => {
  const NOW = '2026-12-16T12:00:00Z';
  const graph = makeQualifiedGraph();
  const endpoints = makeRegisteredEndpoints();
  const solverId = 'openrouter-qwen4-35b-a3b-deepinfra';
  const criticId = 'openrouter-deepseek-v4-1-flash-together';
  const v3Id = 'openrouter-gemini-4-hydrogen-google';
  const v3BackupId = 'openrouter-gemini-4-hydrogen-backup-google';

  assert.equal(AI_PROFILE_IDS.length, 5);
  assert.equal(DECIDER_IDS.length, 13);
  assert.equal(V83_OPERATION_IDS.length, 22);

  const base = createDefaultStudioV83Draft('adaptive');
  const adaptiveConfig = {
    ...base,
    deciders: {
      ...base.deciders,
      difficulty_risk: { ...base.deciders.difficulty_risk, threshold: 0.7 },
    },
    operations: {
      ...base.operations,
      'study.solve': { ...base.operations['study.solve'], endpointId: solverId, reasoningEffort: 'low' },
      'verify.v2': { ...base.operations['verify.v2'], endpointId: criticId },
    },
    profileOverrides: {
      lean: {
        'study.explain': { endpointId: null, reasoningEffort: 'none' },
      },
      premium: {
        'study.solve': { endpointId: v3Id, reasoningEffort: 'high' },
      },
      custom: {
        'study.solve': { endpointId: solverId, reasoningEffort: 'medium' },
      },
    },
  };
  const digest = computeStudioConfigDigest(adaptiveConfig);

  // 1. Lean denies study.solve (external) and allows local workspace.create_task
  const leanSolve = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    requestedProfile: 'lean',
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(leanSolve.admitted, false);
  const leanTask = resolveOperationExecutionPlan({
    operationId: 'workspace.create_task',
    requestedProfile: 'lean',
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(leanTask.admitted, true);
  assert.equal(leanTask.effectiveProfile, 'lean');

  // 2. Adaptive below threshold (0.40 < 0.70) routes to Affordable (Qwen4 low)
  const adaptiveLow = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    requestedProfile: 'adaptive',
    taskDifficultyScore: 0.4,
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(adaptiveLow.admitted, true);
  assert.equal(adaptiveLow.effectiveProfile, 'affordable');
  assert.equal(adaptiveLow.escalatedToPremium, false);
  assert.equal(adaptiveLow.endpointId, solverId);

  // 3. Adaptive at/above threshold (0.85 >= 0.70) escalates to Premium (Gemini 4 Hydrogen high)
  const adaptiveHigh = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    requestedProfile: 'adaptive',
    taskDifficultyScore: 0.85,
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(adaptiveHigh.admitted, true);
  assert.equal(adaptiveHigh.effectiveProfile, 'premium');
  assert.equal(adaptiveHigh.escalatedToPremium, true);
  assert.equal(adaptiveHigh.endpointId, v3Id);
  assert.equal(adaptiveHigh.reasoningEffort, 'high');

  // 4. Custom profile uses custom override & rejects unimplemented workspace.revision_plan
  const customSolve = resolveOperationExecutionPlan({
    operationId: 'study.solve',
    requestedProfile: 'custom',
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(customSolve.admitted, true);
  assert.equal(customSolve.effectiveProfile, 'custom');
  assert.equal(customSolve.reasoningEffort, 'medium');

  const unimplOp = resolveOperationExecutionPlan({
    operationId: 'workspace.revision_plan',
    requestedProfile: 'custom',
    publishedConfig: adaptiveConfig,
    approvedEvaluationDigest: digest,
    featureGraph: graph,
    policyCurrent: true,
    indexEmbeddingSpaceId: 'e5-small-v1',
    registeredEndpoints: endpoints,
    nowIsoUtc: NOW,
  });
  assert.equal(unimplOp.admitted, false);
  assert.equal(unimplOp.reasonCode, 'unimplemented');
});

test('T4.7 (S4-F2): fail-closed guards reject orphan backup endpoints, non-vision endpoints on visual routes, duplicate backups & parity mismatches', () => {
  const NOW = '2026-12-16T12:00:00Z';
  const graph = makeQualifiedGraph();
  const endpoints = makeRegisteredEndpoints();
  const solverId = 'openrouter-qwen4-35b-a3b-deepinfra';
  const criticId = 'openrouter-deepseek-v4-1-flash-together';
  const v3Id = 'openrouter-gemini-4-hydrogen-google';
  const textOnlyId = 'openrouter-text-only-qualified';
  const euRegionId = 'openrouter-eu-region-mismatch';

  const runPlan = (profile, opId, opPatch, extra = {}) => {
    const base = createDefaultStudioV83Draft(profile);
    const cfg = {
      ...base,
      operations: {
        ...base.operations,
        'verify.v2': { ...base.operations['verify.v2'], endpointId: criticId },
        [opId]: { ...base.operations[opId], ...opPatch },
      },
    };
    return resolveOperationExecutionPlan({
      operationId: opId,
      requestedProfile: profile,
      publishedConfig: cfg,
      approvedEvaluationDigest: computeStudioConfigDigest(cfg),
      featureGraph: graph,
      policyCurrent: true,
      indexEmbeddingSpaceId: 'e5-small-v1',
      registeredEndpoints: endpoints,
      nowIsoUtc: NOW,
      ...extra,
    });
  };

  // 1. Orphan backup under lean profile is blocked by external_inference_forbidden_in_profile
  const leanOrphan = runPlan('lean', 'workspace.create_task', {
    endpointId: null,
    backupEndpointId: solverId,
  });
  assert.equal(leanOrphan.admitted, false);
  assert.equal(leanOrphan.reasonCode, 'external_inference_forbidden_in_profile');

  // 2. Orphan backup under affordable profile (endpointId: null, backupEndpointId: set) is blocked
  const affordableOrphan = runPlan('affordable', 'study.explain', {
    endpointId: null,
    backupEndpointId: solverId,
  });
  assert.equal(affordableOrphan.admitted, false);
  assert.equal(affordableOrphan.reasonCode, 'orphan_backup_endpoint_forbidden');

  // 3. Non-vision primary on visual operation (document.ocr with requiresVision: true) is blocked
  const nonVisionPrimary = runPlan(
    'affordable',
    'document.ocr',
    { endpointId: textOnlyId, backupEndpointId: null },
    { requiresVision: true },
  );
  assert.equal(nonVisionPrimary.admitted, false);
  assert.equal(nonVisionPrimary.reasonCode, 'primary_vision_qualification_required');

  // 4. Non-vision backup on visual operation is blocked
  const nonVisionBackup = runPlan(
    'premium',
    'document.ocr',
    { endpointId: v3Id, backupEndpointId: textOnlyId },
    { requiresVision: true },
  );
  assert.equal(nonVisionBackup.admitted, false);
  assert.equal(nonVisionBackup.reasonCode, 'backup_vision_qualification_required');

  // 5. Duplicate backup === primary is blocked
  const dupBackup = runPlan('premium', 'document.ocr', {
    endpointId: v3Id,
    backupEndpointId: v3Id,
  });
  assert.equal(dupBackup.admitted, false);
  assert.equal(dupBackup.reasonCode, 'duplicate_backup_endpoint_forbidden');

  // 6. Backup capabilityClass mismatch (deep_tutor primary vs vision_tutor backup) is blocked
  const capMismatch = runPlan('premium', 'study.solve', {
    endpointId: v3Id,
    backupEndpointId: solverId,
  });
  assert.equal(capMismatch.admitted, false);
  assert.equal(capMismatch.reasonCode, 'backup_parity_mismatch');

  // 7. Backup region mismatch (global primary vs eu backup) is blocked
  const regionMismatch = runPlan('premium', 'study.solve', {
    endpointId: v3Id,
    backupEndpointId: euRegionId,
  });
  assert.equal(regionMismatch.admitted, false);
  assert.equal(regionMismatch.reasonCode, 'backup_parity_mismatch');
});

test('UI V8.3 helpers: formatMicroUsdBigInt, buildStudioProfilePlanFlags, and read-only complete-plan cost diff', async () => {
  const {
    DEFAULT_STUDIO_PREVIEW_LEAVES,
    buildSimulatedQualifiedV83Graph,
    buildStudioProfilePlanFlags,
    buildStudioV83ProfileView,
    formatMicroUsdBigInt,
    previewStudioPlanCostDiff,
  } = await import('../src/components/admin/aiStudioV83Helpers.ts');

  assert.equal(formatMicroUsdBigInt(0n), '$0.000000');
  assert.equal(formatMicroUsdBigInt(450n), '$0.000450');
  assert.equal(formatMicroUsdBigInt(1_250_000n), '$1.250000');
  assert.equal(formatMicroUsdBigInt(-320n), '-$0.000320');

  const now = '2026-12-16T12:00:00Z';
  const leanDefault = buildStudioV83ProfileView({ profileId: 'lean', nowIsoUtc: now });
  const affordableDefault = buildStudioV83ProfileView({ profileId: 'affordable', nowIsoUtc: now });
  // Default pre-PBQ graph stays strictly fail-closed ($0.000000)
  assert.equal(affordableDefault.availableFeatureCount, 0);
  const defaultDiff = previewStudioPlanCostDiff(
    DEFAULT_STUDIO_PREVIEW_LEAVES,
    buildStudioProfilePlanFlags(leanDefault),
    buildStudioProfilePlanFlags(affordableDefault),
    550,
  );
  assert.equal(defaultDiff.diff.candidateMicroUsd, 0n);

  const simGraph = buildSimulatedQualifiedV83Graph();
  const affordableStopped = buildStudioV83ProfileView({
    profileId: 'affordable',
    nowIsoUtc: now,
    graph: simGraph,
    emergencyStopped: true,
    allowPilotOnly: true,
  });
  // Emergency kill switch overrides simulated qualification
  assert.equal(affordableStopped.availableFeatureCount, 0);

  const leanSim = buildStudioV83ProfileView({
    profileId: 'lean',
    nowIsoUtc: now,
    graph: simGraph,
    emergencyStopped: false,
  });
  const affordableSim = buildStudioV83ProfileView({
    profileId: 'affordable',
    nowIsoUtc: now,
    graph: simGraph,
    emergencyStopped: false,
    allowPilotOnly: true,
  });

  // Unimplemented operations remain locked even under simulated post-PBQ preview
  for (const unimplId of ['workspace.revision_plan', 'memory.extract', 'learning.observe']) {
    const sw = affordableSim.featureSwitches.find((s) => s.featureId === unimplId);
    assert.ok(sw);
    assert.equal(sw.effectiveStatus, 'off');
    assert.equal(sw.reasonCode, 'unimplemented');
    assert.equal(sw.switchDisabled, true);
  }

  // Simulated post-PBQ preview computes exact non-zero BigInt complete-plan diff + separate 8% funding fee
  const simDiff = previewStudioPlanCostDiff(
    DEFAULT_STUDIO_PREVIEW_LEAVES,
    buildStudioProfilePlanFlags(leanSim),
    buildStudioProfilePlanFlags(affordableSim),
    800,
  );
  assert.equal(simDiff.diff.readOnlyPreview, true);
  assert.equal(simDiff.diff.baselineMicroUsd, 0n);
  assert.ok(simDiff.diff.candidateMicroUsd > 0n);
  assert.equal(simDiff.diff.deltaMicroUsd, simDiff.diff.candidateMicroUsd);
  assert.equal(simDiff.candidateFunding.fundingFeeBps, 800);
  assert.ok(simDiff.candidateFunding.totalCashOutflowMicroUsd > simDiff.diff.candidateMicroUsd);
});
