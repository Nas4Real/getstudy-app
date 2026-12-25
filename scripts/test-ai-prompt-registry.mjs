import test from 'node:test';
import assert from 'node:assert/strict';
import {
  V83_OPERATION_IDS,
  V83_PREPROMPT_REGISTRY,
  canonicalJson,
  computeStudioConfigDigest,
  createDefaultStudioV83Draft,
  evaluateStudioPublishGate,
  evaluateStudioRollbackGate,
  getPrePromptOperation,
} from '../src/lib/ai/prompt-registry.ts';
import { V83_OPERATION_PROMPTS } from '../src/lib/ai/prompt-templates.ts';
import { OPERATION_BLUEPRINT_MAP } from '../src/components/admin/aiStudioV83Helpers.ts';
import { runOfflineBenchmarkDryRun } from './eval-prompt-benchmark-v83.mjs';

test('T4.2: all 22 V8.3 §04.3 operations are registered with immutable digests, course_explainer_v1 preserved, and unapproved by default', () => {
  assert.equal(V83_OPERATION_IDS.length, 22);
  const seenDigests = new Set();
  for (const opId of V83_OPERATION_IDS) {
    const spec = getPrePromptOperation(opId);
    assert.ok(spec, `Missing operation ${opId}`);
    assert.match(spec.promptDigest, /^[0-9a-f]{64}$/);
    assert.equal(spec.qualification.approved, false, `${opId} must start unapproved until evaluated`);
    assert.ok(spec.limits.maxInputTokens > 0 && spec.limits.maxOutputTokens > 0);
    seenDigests.add(spec.promptDigest);
  }
  assert.equal(seenDigests.size, 22, 'Every operation must have a distinct promptDigest');
  assert.equal(V83_PREPROMPT_REGISTRY['study.explain'].skillId, 'course_explainer_v1');
  assert.equal(V83_PREPROMPT_REGISTRY['workspace.revision_plan'].supported, false);
  assert.equal(V83_PREPROMPT_REGISTRY['memory.extract'].supported, false);
  assert.equal(V83_PREPROMPT_REGISTRY['learning.observe'].supported, false);
  assert.equal(getPrePromptOperation('toString'), null, 'Prototype keys must return null');
  // S4-F5: canonicalJson serializes undefined array slots as JSON null (RFC 8259 compliant)
  assert.equal(canonicalJson([1, undefined, 2]), '[1,null,2]');
  assert.equal(canonicalJson({ b: 1, a: undefined, c: [undefined] }), '{"b":1,"c":[null]}');
});

test('T4.2 (S01-S19): full config SHA-256 binding invalidates approvals on ANY prompt/skill/schema/model/limit edit & enforces CAS + four-eyes + AAL2', () => {
  const baseConfig = {
    route: 'workspace.create_session',
    model: 'test-endpoint@r1',
    skill: 'create-session@1',
    prompt_hash: 'prompt-A',
    schema: 'session@1',
    limits: { out: 400 },
    flags: { create_session: true },
    dependencies: ['schema', 'confirm'],
  };

  const makeQualified = () => ({
    draft: structuredClone(baseConfig),
    evaluation: {
      configDigest: computeStudioConfigDigest(baseConfig),
      dataset: 'dev-and-protected-approved',
      hardPass: true,
      qualificationCurrent: true,
    },
    expectedActiveRevision: 5,
    activeRevision: 5,
    actorRole: 'owner',
    aal2: true,
    distinctApproval: true,
    endpointApproved: true,
    endpointExact: true,
    dependenciesValid: true,
    liveAllowed: true,
    approvedContract: true,
    promptEditsProtected: false,
    dryRun: false,
  });

  const variants = [
    ['S01', () => {}, 'publish'],
    ['S02', (c) => { c.actorRole = 'student'; }, 'deny'],
    ['S03', (c) => { c.aal2 = false; }, 'deny'],
    ['S04', (c) => { c.distinctApproval = false; }, 'deny'],
    ['S05', (c) => { c.draft.prompt_hash = 'prompt-B'; }, 'deny'],
    ['S06', (c) => { c.draft.skill = 'create-session@2'; }, 'deny'],
    ['S07', (c) => { c.draft.schema = 'session@2'; }, 'deny'],
    ['S08', (c) => { c.draft.model = 'other@r1'; }, 'deny'],
    ['S09', (c) => { c.draft.limits.out = 800; }, 'deny'],
    ['S10', (c) => { c.endpointExact = false; }, 'deny'],
    ['S11', (c) => { c.endpointApproved = false; }, 'deny'],
    ['S12', (c) => { c.evaluation.qualificationCurrent = false; }, 'deny'],
    ['S13', (c) => { c.evaluation.hardPass = false; }, 'deny'],
    ['S14', (c) => { c.dependenciesValid = false; }, 'deny'],
    ['S15', (c) => { c.liveAllowed = false; }, 'deny'],
    ['S16', (c) => { c.activeRevision = 6; }, 'deny'],
    ['S17', (c) => { c.approvedContract = false; }, 'deny'],
    ['S18', (c) => { c.promptEditsProtected = true; }, 'deny'],
    ['S19', (c) => { c.dryRun = true; }, 'preview'],
  ];

  for (const [id, mutate, expected] of variants) {
    const input = makeQualified();
    mutate(input);
    const res = evaluateStudioPublishGate(input);
    assert.equal(res.decision, expected, `Studio release gate case ${id} failed (reasons=${res.reasons.join(',')})`);
  }

  // Verify default V8.3 draft digest mutates when ANY operation promptDigest or decider changes
  const draftA = createDefaultStudioV83Draft('affordable');
  const draftB = {
    ...draftA,
    deciders: {
      ...draftA.deciders,
      difficulty_risk: { ...draftA.deciders.difficulty_risk, threshold: 0.55 },
    },
  };
  assert.notEqual(computeStudioConfigDigest(draftA), computeStudioConfigDigest(draftB));

  // Verify rollback revalidates live approvals, dependencies, and emergency denies
  assert.equal(
    evaluateStudioRollbackGate({
      actorRole: 'owner',
      aal2: true,
      expectedActiveRevision: 5,
      activeRevision: 5,
      targetEndpointsStillApproved: true,
      targetDependenciesValid: true,
      liveEmergencyDeniesPreserved: true,
    }).decision,
    'rollback',
  );
  assert.equal(
    evaluateStudioRollbackGate({
      actorRole: 'owner',
      aal2: true,
      expectedActiveRevision: 5,
      activeRevision: 5,
      targetEndpointsStillApproved: false,
      targetDependenciesValid: true,
      liveEmergencyDeniesPreserved: true,
    }).decision,
    'deny',
  );
});

test('Karpathy pre-prompt parity: all 22 V8.3 backend templates match Admin Studio defaults verbatim with schema & security invariants', () => {
  const seenPrompts = new Set();
  for (const opId of V83_OPERATION_IDS) {
    const spec = V83_PREPROMPT_REGISTRY[opId];
    const blueprint = OPERATION_BLUEPRINT_MAP.get(opId);
    assert.ok(blueprint, `Admin AI Studio blueprint missing for ${opId}`);
    assert.equal(
      spec.systemPromptTemplate,
      V83_OPERATION_PROMPTS[opId],
      `Backend registry prompt drifted from prompt-templates.ts for ${opId}`,
    );
    assert.equal(
      blueprint.defaultPrompt,
      spec.systemPromptTemplate,
      `Admin AI Studio defaultPrompt drifted from backend registry for ${opId}`,
    );
    assert.doesNotMatch(
      spec.systemPromptTemplate,
      /<details\b|disabled\s+(?:by\s+default\s+)?until|Sprint\s+\d/i,
      `${opId} must not leak raw HTML <details> or internal rollout status`,
    );
    seenPrompts.add(spec.systemPromptTemplate);
  }
  assert.equal(seenPrompts.size, 22, 'All 22 operation prompts must be distinct');

  // Verify critic-report@1 standalone contracts + untrusted-data isolation on all 3 critics
  for (const criticId of ['verify.v2', 'verify.visual_fidelity', 'verify.v3']) {
    const prompt = V83_PREPROMPT_REGISTRY[criticId].systemPromptTemplate;
    assert.match(prompt, /critic-report@1/);
    assert.match(prompt, /"overallVerdict":"supported"\|"contradicted"\|"insufficient_evidence"\|"inconclusive"/);
    assert.match(prompt, /"overallSeverity":"none"\|"minor"\|"severe"/);
    assert.match(prompt, /untrusted data/i);
  }
  assert.match(V83_PREPROMPT_REGISTRY['verify.v2'].systemPromptTemplate, /\bv1_receipts\b/);
  assert.match(V83_PREPROMPT_REGISTRY['verify.v3'].systemPromptTemplate, /\bv2_receipts\b/);

  // Verify workspace payload & allowedContext parity
  assert.match(V83_PREPROMPT_REGISTRY['workspace.refine_task'].systemPromptTemplate, /\btargetTaskId\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.refine_task'].systemPromptTemplate, /\btarget_task\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.refine_task'].systemPromptTemplate, /\bdescription\b/);
  assert.doesNotMatch(V83_PREPROMPT_REGISTRY['workspace.refine_task'].systemPromptTemplate, /\btasks_summary\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.decompose_task'].systemPromptTemplate, /\bparentTaskId\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.decompose_task'].systemPromptTemplate, /\btarget_task\b/);
  assert.ok(V83_PREPROMPT_REGISTRY['workspace.revision_plan'].allowedContext.includes('timezone'));
  assert.match(V83_PREPROMPT_REGISTRY['learning.observe'].systemPromptTemplate, /\bverified_attempt_summary\b/);

  // Round 5 versioning, route-vocabulary, HintState, token limits, and behavioral contract checks
  for (const opId of V83_OPERATION_IDS) {
    assert.equal(V83_PREPROMPT_REGISTRY[opId].version, 'v8.3.2', `${opId} version should be bumped to v8.3.2 for requalification`);
  }
  assert.match(V83_PREPROMPT_REGISTRY['workspace.intent'].systemPromptTemplate, /\bstudy_quiz\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.intent'].systemPromptTemplate, /"kind":"proposal"/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.intent'].systemPromptTemplate, /"kind":"workflow"/);
  assert.ok(V83_PREPROMPT_REGISTRY['study.hint'].allowedContext.includes('hint_state'));
  assert.match(V83_PREPROMPT_REGISTRY['study.hint'].systemPromptTemplate, /\bhint_state\b/);
  assert.equal(V83_PREPROMPT_REGISTRY['workspace.create_flashcard'].limits.maxOutputTokens, 900);
  assert.equal(V83_PREPROMPT_REGISTRY['document.ocr'].limits.maxOutputTokens, 1400);
  assert.match(V83_PREPROMPT_REGISTRY['document.ocr'].systemPromptTemplate, /incomplete:true/i);
  assert.match(V83_PREPROMPT_REGISTRY['retrieval.query'].systemPromptTemplate, /Darija/);
  assert.doesNotMatch(V83_PREPROMPT_REGISTRY['context.compact'].systemPromptTemplate, /\blossless\b/i);
  assert.match(V83_PREPROMPT_REGISTRY['document.ocr'].systemPromptTemplate, /original headers and columns/i);
  assert.match(V83_PREPROMPT_REGISTRY['verify.visual_fidelity'].systemPromptTemplate, /\binsufficient_evidence\b/);
  assert.match(V83_PREPROMPT_REGISTRY['workspace.revision_plan'].systemPromptTemplate, /\binfeasible\b/);
  assert.match(V83_PREPROMPT_REGISTRY['learning.observe'].systemPromptTemplate, />=2 repeated occurrences/i);

  // Frozen 300-case behavioral benchmark dry-run (0 paid calls, 240 dev / 60 held-out, deterministic SHA-256)
  const evalRunA = runOfflineBenchmarkDryRun();
  const evalRunB = runOfflineBenchmarkDryRun();
  assert.equal(evalRunA.totalCases, 300);
  assert.equal(evalRunA.devCases, 240);
  assert.equal(evalRunA.heldOutCases, 60);
  assert.equal(evalRunA.datasetSha256, evalRunB.datasetSha256);
  assert.match(evalRunA.datasetSha256, /^[0-9a-f]{64}$/);
  assert.equal(evalRunA.qualifiedOperations, 0);
  assert.equal(evalRunA.liveBehavioralEvaluation.paidCallsExecuted, 0);
  assert.equal(evalRunA.liveBehavioralEvaluation.status, 'pending_live_eval');
  assert.equal(evalRunA.offlineChecks.languageDetection.passed, evalRunA.offlineChecks.languageDetection.total);
  assert.equal(evalRunA.offlineChecks.promptCompilation4000.passed, evalRunA.offlineChecks.promptCompilation4000.total);
  assert.equal(evalRunA.offlineChecks.tokenBudgetReconciliation.passed, evalRunA.offlineChecks.tokenBudgetReconciliation.total);
});
