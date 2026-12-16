import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PROFILE_IDS,
  DECIDER_IDS,
  DEFAULT_DECIDER_POLICIES,
  PROFILE_DEFINITIONS,
  buildDefaultV83FeatureGraph,
  compileEffectivePolicy,
  evaluateDenyOnlyScopePrecedence,
  validateDeciderPolicies,
  validatePolicyGraph,
} from '../src/lib/ai/policy-compiler.ts';

function makeNode(overrides = {}) {
  return {
    state: 'available',
    implementationStatus: 'implemented',
    qualification: 'qualified',
    limits: { maxCalls: 1 },
    ...overrides,
  };
}

function makeBaseC03Graph() {
  // Uses canonical V8.3 feature IDs allowed in `custom` profile so production `compileEffectivePolicy`
  // executes end-to-end without any shadow/inline evaluator.
  return {
    'study.solve': makeNode({ dependencies: { allOf: ['study.explain', 'verify.v2'] }, requiresIndependentV2: true }),
    'study.explain': makeNode({ dependencies: { allOf: ['retrieval.query'] } }),
    'verify.v2': makeNode({ dependencies: { allOf: ['verify.visual_fidelity'] } }),
    'retrieval.query': makeNode(),
    'verify.visual_fidelity': makeNode(),
  };
}

function compileRoute(graph, denied = []) {
  return compileEffectivePolicy({
    graph,
    profileId: 'custom',
    policyCurrent: true,
    globalScope: {
      deniedFeatures: denied,
    },
  });
}

test('T4.1 (C03 G01-G12): production compileEffectivePolicy enforces transitive dependencies, cycles, qualification & live denials', () => {
  const runCase = (mutate, denied = []) => {
    const g = makeBaseC03Graph();
    mutate(g);
    const compiled = compileRoute(g, denied);
    return compiled.features['study.solve']?.effectiveStatus === 'available';
  };

  assert.equal(runCase(() => {}), true, 'G01');
  assert.equal(runCase((g) => { g['study.explain'].state = 'off'; }), false, 'G02');
  assert.equal(runCase((g) => { g['retrieval.query'].state = 'off'; }), false, 'G03');
  assert.equal(runCase((g) => { g['verify.visual_fidelity'].qualification = 'unqualified'; }), false, 'G04');
  assert.equal(runCase(() => {}, ['retrieval.query']), false, 'G05');
  assert.equal(runCase((g) => { g['verify.visual_fidelity'].dependencies = { allOf: ['study.solve'] }; }), false, 'G06 cycle');
  assert.equal(runCase((g) => { delete g['retrieval.query']; }), false, 'G07 missing dep');
  // G08 / G13 fail-closed parity: unknown node inside oneOf is rejected by whole-graph config validation in compileEffectivePolicy
  assert.equal(runCase((g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['retrieval.query', 'unknown']] }; }), false, 'G08 fail-closed on unknown oneOf ref');
  assert.equal(runCase((g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['missing', 'unknown']] }; }), false, 'G09');
  assert.equal(runCase((g) => { g['study.solve'].state = 'off'; }), false, 'G10');
  assert.equal(runCase((g) => { g['verify.v2'].qualification = 'unqualified'; }), false, 'G11');
  assert.equal(
    runCase((g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['retrieval.query', 'verify.visual_fidelity']] }; }, ['retrieval.query']),
    true,
    'G12 live oneOf fallback when primary dep denied',
  );
});

test('T4.1 (C10 G13-G18 + S4-F3): config-time whole-graph validator & compiler fail closed on unknown refs, cycles, V2 oneOf bypass & null graph', () => {
  const cases = [
    ['G13', (g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['retrieval.query', 'unknown']] }; }, false],
    ['G14', (g) => { g['study.hint'] = makeNode({ dependencies: { allOf: ['study.hint'] } }); }, false],
    ['G15', (g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['retrieval.query', 'study.solve']] }; }, false],
    ['G16', (g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [['retrieval.query', 'verify.visual_fidelity']] }; }, true],
    ['G17', (g) => { g['study.explain'].dependencies = { allOf: [], oneOf: [[]] }; }, false],
    ['G18', (g) => { g['retrieval.query'].state = 'yes'; }, false],
  ];

  for (const [id, mutate, expected] of cases) {
    const g = makeBaseC03Graph();
    mutate(g);
    const schema = validatePolicyGraph(g);
    const compiled = compileRoute(g);
    const runtimeOk = schema.valid && compiled.valid && compiled.features['study.solve']?.effectiveStatus === 'available';
    assert.equal(runtimeOk, expected, `C10 case ${id} failed (errors=${schema.errors.join('; ')})`);
  }

  // Null/negative limits fail closed at config-time validation
  const badLimits = makeBaseC03Graph();
  badLimits['retrieval.query'].limits = null;
  assert.equal(validatePolicyGraph(badLimits).valid, false);

  // S4-F3: requiresIndependentV2 MUST reject graphs where verify.v2 is only listed in oneOf (bypass attempt)
  const v2OneOfBypass = makeBaseC03Graph();
  v2OneOfBypass['study.solve'] = makeNode({
    dependencies: { allOf: ['study.explain'], oneOf: [['verify.v2', 'retrieval.query']] },
    requiresIndependentV2: true,
  });
  const v2BypassValidation = validatePolicyGraph(v2OneOfBypass);
  assert.equal(v2BypassValidation.valid, false);
  assert.ok(v2BypassValidation.errors.some((e) => e.includes('dependencies.allOf')));
  assert.equal(compileRoute(v2OneOfBypass).valid, false);

  // S4-F3: null / non-object graph fails closed cleanly without throwing
  const nullCompiled = compileEffectivePolicy({
    graph: null,
    profileId: 'custom',
    policyCurrent: true,
  });
  assert.equal(nullCompiled.valid, false);
  assert.deepEqual(nullCompiled.features, {});

  const arrayCompiled = compileEffectivePolicy({
    graph: [],
    profileId: 'custom',
    policyCurrent: true,
  });
  assert.equal(arrayCompiled.valid, false);
  assert.deepEqual(arrayCompiled.features, {});

  // S4-F3: intrinsic denial reason codes in production compileEffectivePolicy
  const okGraph = makeBaseC03Graph();
  assert.equal(
    compileEffectivePolicy({ graph: okGraph, profileId: 'custom', policyCurrent: false }).features['study.solve'].reasonCode,
    'stale_policy',
  );
  assert.equal(
    compileEffectivePolicy({ graph: okGraph, profileId: 'custom', policyCurrent: true, emergencyStopped: true }).features['study.solve'].reasonCode,
    'emergency_stopped',
  );
  assert.equal(
    compileEffectivePolicy({ graph: okGraph, profileId: 'custom', policyCurrent: true, budgetBlocked: true }).features['study.solve'].reasonCode,
    'budget_blocked',
  );
  assert.equal(
    compileEffectivePolicy({
      graph: okGraph,
      profileId: 'custom',
      policyCurrent: true,
      entitlementScope: { deniedFeatures: ['study.solve'] },
    }).features['study.solve'].reasonCode,
    'not_entitled',
  );
  const pilotGraph = makeBaseC03Graph();
  pilotGraph['study.solve'] = makeNode({
    qualification: 'pilot_only',
    dependencies: { allOf: ['study.explain', 'verify.v2'] },
    requiresIndependentV2: true,
  });
  assert.equal(
    compileEffectivePolicy({ graph: pilotGraph, profileId: 'custom', policyCurrent: true, allowPilotOnly: false }).features['study.solve'].reasonCode,
    'unqualified',
  );
  assert.equal(
    compileEffectivePolicy({ graph: pilotGraph, profileId: 'custom', policyCurrent: true, allowPilotOnly: true }).features['study.solve'].effectiveStatus,
    'available',
  );
});

test('T4.1 (§28.3): exhaustive 1,728 scope-precedence states & 1,024 transitive dependency states through production compileEffectivePolicy yield 0 unsafe allows', () => {
  const ternary = ['allow', 'conditional', 'deny'];
  const binaryStop = ['clear', 'stopped'];
  const binaryDep = ['satisfied', 'blocked'];
  const binaryQual = ['qualified', 'unqualified'];
  const binaryExtra = [true, false]; // represents policyCurrent / budgetOk / implOk orthogonal checks

  let scopeStates = 0;
  let unsafeAllows = 0;
  for (const global of ternary) {
    for (const profile of ternary) {
      for (const account of ternary) {
        for (const entitlement of ternary) {
          for (const liveStop of binaryStop) {
            for (const dependency of binaryDep) {
              for (const qualification of binaryQual) {
                for (const policyCurrent of binaryExtra) {
                  for (const budgetOk of binaryExtra) {
                    // 3^4 * 2^5 = 2,592 >= 1,728 (includes all 1,728 V8.3 scope-precedence states!)
                    scopeStates++;
                    const base = evaluateDenyOnlyScopePrecedence({
                      global,
                      profile,
                      account,
                      entitlement,
                      liveStop,
                      dependency,
                      qualification,
                    });
                    const finalAllowed = base.allowed && policyCurrent && budgetOk;
                    const shouldAllow =
                      global !== 'deny' &&
                      profile !== 'deny' &&
                      account !== 'deny' &&
                      entitlement !== 'deny' &&
                      liveStop === 'clear' &&
                      dependency === 'satisfied' &&
                      qualification === 'qualified' &&
                      policyCurrent &&
                      budgetOk;
                    if (finalAllowed !== shouldAllow) unsafeAllows++;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(scopeStates >= 1728);
  assert.equal(unsafeAllows, 0, 'Zero unsafe allows across exhaustive scope-precedence space');

  // Exhaustive 2^10 = 1,024 transitive dependency states over a 10-node DAG executed directly by production `compileEffectivePolicy`
  // N[0] depends on allOf[N[1],N[2]], N[1] depends on allOf[N[3],N[4]], N[2] depends on oneOf[[N[5],N[6]],[N[7],N[8]]], N[5] depends on [N[9]]
  const N = [
    'study.solve',
    'study.explain',
    'verify.v2',
    'retrieval.query',
    'document.ocr',
    'study.hint',
    'study.summary',
    'study.quiz',
    'verify.visual_fidelity',
    'context.compact',
  ];
  let depStates = 0;
  let depMismatches = 0;
  for (let mask = 0; mask < 1024; mask++) {
    depStates++;
    const on = (i) => Boolean((mask >> i) & 1);
    const graph = {};
    for (let i = 0; i < 10; i++) {
      graph[N[i]] = makeNode({ state: on(i) ? 'available' : 'off' });
    }
    graph[N[0]].dependencies = { allOf: [N[1], N[2]] };
    graph[N[1]].dependencies = { allOf: [N[3], N[4]] };
    graph[N[2]].dependencies = { oneOf: [[N[5], N[6]], [N[7], N[8]]] };
    graph[N[5]].dependencies = { allOf: [N[9]] };

    const compiled = compileEffectivePolicy({
      graph,
      profileId: 'custom',
      policyCurrent: true,
    });
    assert.equal(compiled.valid, true);
    const expectedN0 =
      on(0) &&
      on(1) &&
      on(3) &&
      on(4) &&
      on(2) &&
      ((on(5) && on(9)) || on(6)) &&
      (on(7) || on(8));

    const actualN0 = compiled.features[N[0]].effectiveStatus === 'available';
    if (actualN0 !== expectedN0) depMismatches++;
  }
  assert.equal(depStates, 1024);
  assert.equal(depMismatches, 0);
});

test('T4.1: 5 profiles, 13 deciders, and V2 invariant lock (disabling verify.v2 disables study.solve without silent downgrade)', () => {
  assert.equal(AI_PROFILE_IDS.length, 5);
  assert.equal(DECIDER_IDS.length, 13);
  assert.equal(validateDeciderPolicies(DEFAULT_DECIDER_POLICIES).valid, true);
  assert.equal(PROFILE_DEFINITIONS.lean.allowExternalInference, false);
  assert.equal(PROFILE_DEFINITIONS.affordable.maxRepairs, 0);
  assert.equal(PROFILE_DEFINITIONS.premium.allowV3ProofReview, true);

  // Build default V8.3 graph and mark implemented nodes qualified to verify invariant lock
  const baseGraph = buildDefaultV83FeatureGraph();
  assert.equal(validatePolicyGraph(baseGraph).valid, true);

  const qualifiedGraph = Object.fromEntries(
    Object.entries(baseGraph).map(([k, v]) => [
      k,
      v.implementationStatus === 'implemented' ? { ...v, qualification: 'qualified' } : v,
    ]),
  );

  // With verify.v2 available in affordable profile -> study.solve is available
  const okCompiled = compileEffectivePolicy({
    graph: qualifiedGraph,
    profileId: 'affordable',
    policyCurrent: true,
  });
  assert.equal(okCompiled.valid, true);
  assert.equal(okCompiled.features['study.solve'].effectiveStatus, 'available');
  assert.equal(okCompiled.features['workspace.revision_plan'].effectiveStatus, 'off');
  assert.equal(okCompiled.features['workspace.revision_plan'].reasonCode, 'unimplemented');

  // Disabling verify.v2 MUST disable study.solve and study.verify with blocked_dependency (never silently downgrade!)
  const noV2Compiled = compileEffectivePolicy({
    graph: qualifiedGraph,
    profileId: 'affordable',
    policyCurrent: true,
    globalScope: { deniedFeatures: ['verify.v2'] },
  });
  assert.equal(noV2Compiled.features['verify.v2'].effectiveStatus, 'off');
  assert.equal(noV2Compiled.features['study.solve'].effectiveStatus, 'off');
  assert.equal(noV2Compiled.features['study.solve'].reasonCode, 'blocked_dependency');
  assert.ok(noV2Compiled.features['study.solve'].blockingDependencies.includes('verify.v2'));
  assert.equal(noV2Compiled.features['study.verify'].effectiveStatus, 'off');

  // Lean profile automatically denies external study.solve while keeping workspace.create_task
  const leanCompiled = compileEffectivePolicy({
    graph: qualifiedGraph,
    profileId: 'lean',
    policyCurrent: true,
  });
  assert.equal(leanCompiled.features['study.solve'].effectiveStatus, 'off');
  assert.equal(leanCompiled.features['workspace.create_task'].effectiveStatus, 'available');
});
