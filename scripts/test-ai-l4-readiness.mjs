import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildReadOnlyPostureSql,
  checkCiTestRegistry,
  checkRequiredMigrationsAndTests,
  checkStudentUiContainment,
  evaluateL4Readiness,
  extractActiveNodeTestScripts,
  MANUAL_L4_GATES,
} from './ai-l4-readiness.mjs';

function makePassingObservations() {
  return {
    containment: { ok: true, scannedFiles: 42, violations: [] },
    ciRegistry: { ok: true, expectedCount: 21, missingFiles: [] },
    migrationsAndTests: { ok: true, missingMigrations: [], missingTests: [] },
    dbPosture: {
      reachable: true,
      externalInferenceDisabled: true,
      approvedEndpointCount: 0,
      activeNonZeroBudgetCount: 0,
      activeAdminRoleCount: 0,
      courseAiTableCount: 20,
      unprotectedCourseAiRlsCount: 0,
      courseAiExposedGrantCount: 0,
      flashcardsRlsForced: true,
    },
    nextBuildPresent: true,
  };
}

test('evaluateL4Readiness passes all automated gates deterministically while keeping goNoGo NO_GO', () => {
  const obs = makePassingObservations();
  const r1 = evaluateL4Readiness(obs);
  const r2 = evaluateL4Readiness(obs);

  assert.deepEqual(r1, r2);
  assert.equal(r1.schemaVersion, 'getstudy-l4-readiness-v1');
  assert.equal(r1.provenance, 'local_preflight_only_cannot_certify_production_launch');
  assert.equal(r1.localAutomatedPassed, true);
  assert.equal(r1.nextBuildPresent, true);
  assert.equal(r1.goNoGo, 'NO_GO');
  assert.match(r1.reportSha256, /^[0-9a-f]{64}$/);
  assert.equal(r1.automatedGates.every((g) => g.status === 'PASSED'), true);
  assert.equal(r1.manualGates.length, MANUAL_L4_GATES.length);
  assert.equal(r1.manualGates.every((g) => g.status === 'BLOCKED'), true);
  assert.deepEqual(
    r1.blockingReasons,
    MANUAL_L4_GATES.map((g) => g.id),
  );
});

test('evaluateL4Readiness fails closed on every automated gate violation', () => {
  assert.throws(() => evaluateL4Readiness(null), /observations object required/);

  const cases = [
    ['containment_student_isolation', (o) => { o.containment = { ok: false, scannedFiles: 10, violations: ['src/lib/ai/openrouter-gateway.ts'] }; }],
    ['containment_student_isolation', (o) => { o.containment = { ok: true, scannedFiles: 0, violations: [] }; }],
    ['ci_test_registry', (o) => { o.ciRegistry = { ok: false, expectedCount: 21, missingFiles: ['test-ai-x.mjs'] }; }],
    ['db_schema_migrations_and_pgtap', (o) => { o.migrationsAndTests = { ok: false, missingMigrations: ['m.sql'], missingTests: [] }; }],
    ['db_zero_spend_defaults', (o) => { o.dbPosture.externalInferenceDisabled = false; }],
    ['db_zero_spend_defaults', (o) => { o.dbPosture.approvedEndpointCount = 1; }],
    ['db_zero_spend_defaults', (o) => { o.dbPosture.activeNonZeroBudgetCount = 1; }],
    ['db_zero_spend_defaults', (o) => { o.dbPosture.activeAdminRoleCount = 1; }],
    ['db_zero_spend_defaults', (o) => { o.dbPosture = { reachable: false }; }],
    ['db_rls_and_private_grants', (o) => { o.dbPosture.unprotectedCourseAiRlsCount = 1; }],
    ['db_rls_and_private_grants', (o) => { o.dbPosture.courseAiExposedGrantCount = 1; }],
    ['db_rls_and_private_grants', (o) => { o.dbPosture.courseAiTableCount = 19; }],
    ['db_rls_and_private_grants', (o) => { o.dbPosture.flashcardsRlsForced = false; }],
  ];

  for (const [expectedGateId, mutate] of cases) {
    const obs = makePassingObservations();
    mutate(obs);
    const report = evaluateL4Readiness(obs);
    assert.equal(report.localAutomatedPassed, false, `expected fail for ${expectedGateId}`);
    assert.equal(report.goNoGo, 'NO_GO');
    assert.ok(report.blockingReasons.includes(expectedGateId), `missing ${expectedGateId} in blockingReasons`);
    const gate = report.automatedGates.find((g) => g.id === expectedGateId);
    assert.equal(gate?.status, 'FAILED');
  }
});

test('extractActiveNodeTestScripts ignores YAML comments, shell comments, echo lines, and disabled jobs or steps', () => {
  const yaml = `
jobs:
  offline:
    steps:
      - name: Mention scripts/test-ai-mentioned.mjs in name only
        run: echo scripts/test-ai-echoed.mjs
      - name: Commented out shell command
        run: |
          # node --test scripts/test-ai-commented.mjs
          node --test scripts/test-ai-active.mjs
      - name: Disabled step
        if: false
        run: node --test scripts/test-ai-disabled.mjs
      - name: Disabled expression step
        if: \${{ false }}
        run: node --test scripts/test-ai-disabled-expr.mjs
      # - name: Fully commented YAML step
      #   run: node --test scripts/test-ai-yaml-comment.mjs
  database:
    steps:
      - name: Second active job step
        run: node --test scripts/test-ai-second-job.mjs
  skipped-job:
    if: \${{ false }}
    steps:
      - name: Inside disabled job
        run: node --test scripts/test-ai-disabled-job.mjs
`;
  const active = extractActiveNodeTestScripts(yaml);
  assert.deepEqual([...active].sort(), ['test-ai-active.mjs', 'test-ai-second-job.mjs']);
});

test('checkStudentUiContainment fails closed on transitive forbidden imports from root layout or missing assistant routes', (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'getstudy-l4-contain-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  mkdirSync(path.join(tmp, 'src/app/api/assistant/ask'), { recursive: true });
  mkdirSync(path.join(tmp, 'src/pages/api/assistant/sources/[documentId]/versions'), { recursive: true });
  mkdirSync(path.join(tmp, 'src/app/admin/ai'), { recursive: true });
  mkdirSync(path.join(tmp, 'src/lib/ai'), { recursive: true });

  writeFileSync(
    path.join(tmp, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { moduleResolution: 'bundler', jsx: 'preserve' } }),
  );
  writeFileSync(path.join(tmp, 'src/lib/ai/openrouter-gateway.ts'), 'export const gw = 1;\n');
  writeFileSync(path.join(tmp, 'src/app/admin/ai/page.tsx'), "import '../../../lib/ai/openrouter-gateway';\nexport default function Admin() { return null; }\n");
  writeFileSync(path.join(tmp, 'src/app/api/assistant/ask/route.ts'), 'export const GET = () => null;\n');
  writeFileSync(
    path.join(tmp, 'src/pages/api/assistant/sources/[documentId]/versions/[sourceVersion].ts'),
    'export default function handler() {}\n',
  );
  // Transitive forbidden import from root src/app/layout.tsx -> src/lib/ai/helper.ts -> openrouter-gateway.ts
  writeFileSync(path.join(tmp, 'src/lib/ai/helper.ts'), "export { gw } from './openrouter-gateway';\n");
  writeFileSync(
    path.join(tmp, 'src/app/layout.tsx'),
    "import { gw } from '../lib/ai/helper';\nexport default function Layout() { return gw; }\n",
  );

  const bad = checkStudentUiContainment(tmp);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.includes('src/lib/ai/openrouter-gateway.ts'));

  // Fix root layout; admin import remains allowed and check passes
  writeFileSync(path.join(tmp, 'src/app/layout.tsx'), 'export default function Layout() { return null; }\n');
  const good = checkStudentUiContainment(tmp);
  assert.equal(good.ok, true, JSON.stringify(good));

  // BUG-10: client component under src/components/** importing server-only live-tutor.ts must fail containment
  mkdirSync(path.join(tmp, 'src/components/ai'), { recursive: true });
  writeFileSync(path.join(tmp, 'src/lib/ai/live-tutor.ts'), 'export const serverOnly = true;\n');
  writeFileSync(
    path.join(tmp, 'src/components/ai/LeakyWidget.tsx'),
    "'use client';\nimport { serverOnly } from '../../lib/ai/live-tutor';\nexport const x = serverOnly;\n",
  );
  const leaky = checkStudentUiContainment(tmp);
  assert.equal(leaky.ok, false);
  assert.ok(
    leaky.violations.some((v) => v.includes('src/lib/ai/live-tutor.ts')),
    `expected live-tutor violation, got ${JSON.stringify(leaky.violations)}`,
  );
  rmSync(path.join(tmp, 'src/components/ai/LeakyWidget.tsx'));

  // Missing required assistant entry fails closed even with zero forbidden imports
  rmSync(path.join(tmp, 'src/app/api/assistant/ask/route.ts'));
  const missingEntry = checkStudentUiContainment(tmp);
  assert.equal(missingEntry.ok, false);
  assert.ok(missingEntry.violations.includes('missing_entry:src/app/api/assistant/ask/route.ts'));
});

test('buildReadOnlyPostureSql enforces read-only local-only SQL without writes or commits', () => {
  const sql = buildReadOnlyPostureSql();
  assert.match(sql, /^begin transaction read only;/i);
  assert.match(sql, /set local statement_timeout/i);
  assert.match(sql, /inet_server_addr\(\) is not null/i);
  assert.match(sql, /local_stack_required/);
  assert.match(sql, /rollback;\s*$/i);
  assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|commit)\b/i);
});

test('repository satisfies student/UI containment, CI test registry, and required migrations/pgTAP suites', () => {
  const containment = checkStudentUiContainment();
  assert.equal(containment.ok, true, JSON.stringify(containment));
  assert.ok(containment.scannedFiles >= 20, `expected >= 20 scanned files, got ${containment.scannedFiles}`);
  assert.deepEqual(containment.violations, []);

  const ciRegistry = checkCiTestRegistry();
  assert.equal(ciRegistry.ok, true, JSON.stringify(ciRegistry));
  assert.ok(ciRegistry.expectedCount >= 21, `expected >= 21 registered AI/layout tests, got ${ciRegistry.expectedCount}`);
  assert.deepEqual(ciRegistry.missingFiles, []);

  const migrationsAndTests = checkRequiredMigrationsAndTests();
  assert.equal(migrationsAndTests.ok, true, JSON.stringify(migrationsAndTests));
  assert.deepEqual(migrationsAndTests.missingMigrations, []);
  assert.deepEqual(migrationsAndTests.missingTests, []);
});
