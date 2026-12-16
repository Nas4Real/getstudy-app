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
