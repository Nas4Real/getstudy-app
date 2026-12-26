import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

const FORBIDDEN_STUDENT_IMPORT_RE =
  /(?:assistant(?:Generation|Model|Embeddings)|studio-api|studio-http|\/studio\/.+)\.ts$/;
const GATEWAY_FILE_RE = /(?:^|\/)openrouter-gateway\.ts$/;
const APPROVED_GATEWAY_ROUTER_RE = /^src\/lib\/ai\/(?:model-router|runtime-ledger)\.ts$/;

const ADMIN_ROUTE_RE = /^src\/app\/(?:api\/)?admin(?:\/|$)/;

const REQUIRED_ASSISTANT_ENTRIES = [
  'src/app/api/assistant/ask/route.ts',
  'src/pages/api/assistant/sources/[documentId]/versions/[sourceVersion].ts',
];

const REQUIRED_MIGRATIONS = [
  '20261212041002_course_ai_evidence.sql',
  '20261212102913_course_ai_publication.sql',
  '20261212105918_course_ai_index_control.sql',
  '20261212140724_course_ai_retention.sql',
  '20261212142231_course_ai_run_lifecycle.sql',
  '20261212143935_course_ai_uploads.sql',
  '20261212220330_course_ai_upload_guards.sql',
  '20261212221455_course_ai_account_export.sql',
  '20261212222946_course_ai_export_publication.sql',
  '20261213010500_course_ai_l2_lexical_refinement.sql',
  '20261213020000_course_ai_ledger.sql',
  '20261213030000_course_ai_account_reads.sql',
  '20261213040000_course_ai_studio.sql',
  '20261213124443_course_ai_runtime_guards.sql',
  '20261213150000_course_ai_studio_rpc_wrappers.sql',
  '20261213160000_course_ai_studio_operations.sql',
  '20261213170000_course_ai_studio_eval_approvals.sql',
  '20261213180000_flashcards.sql',
  '20261213190000_course_ai_l2_multilabel_passages.sql',
  '20261213200000_course_ai_l2_compound_identifiers.sql',
  '20261213210000_course_ai_studio_analytics.sql',
];

const REQUIRED_PGTAP_SUITES = [
  'course_ai.test.sql',
  'course_ai_lifecycle.test.sql',
  'course_ai_control.test.sql',
  'course_ai_retention.test.sql',
  'course_ai_runs.test.sql',
  'course_ai_uploads.test.sql',
  'course_ai_account_export.test.sql',
  'course_ai_l2_lexical.test.sql',
  'course_ai_ledger.test.sql',
  'course_ai_account_reads.test.sql',
  'course_ai_studio.test.sql',
  'course_ai_studio_ops.test.sql',
  'course_ai_studio_eval_approvals.test.sql',
  'course_ai_studio_analytics.test.sql',
  'flashcards.test.sql',
];

export const MANUAL_L4_GATES = Object.freeze([
  Object.freeze({
    id: 'academic_real_eval_200_100',
    status: 'BLOCKED',
    detail:
      'Requires rights-cleared French academic evaluation corpus (60-question dev + 200-answerable / 100-negative labeled set, V3.1.1 Section J) and resolution of the 8/8 lexical paraphrase gap.',
  }),
  Object.freeze({
    id: 'provider_zdr_legal_verification',
    status: 'BLOCKED',
    detail:
      'Requires explicit human verification of OpenRouter / upstream provider Zero Data Retention (ZDR) and no-training terms before any endpoint approval.',
  }),
  Object.freeze({
    id: 'hosted_ci_and_migration',
    status: 'BLOCKED',
    detail:
      'Requires verified hosted GitHub Actions CI pass and controlled hosted Supabase migration rollout.',
  }),
  Object.freeze({
    id: 'independent_backup_restore_drill',
    status: 'BLOCKED',
    detail:
      'Requires off-host immutable deletion journal storage and a real point-in-time backup/restore rehearsal.',
  }),
  Object.freeze({
    id: 'owner_budget_and_launch_approval',
    status: 'BLOCKED',
    detail:
      'Requires explicit owner MFA (aal2) budget cap authorization, endpoint allowlist approval, and independent four-eyes release sign-off.',
  }),
]);

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function checkStudentUiContainment(rootDir = defaultRoot) {
  const tsconfigPath = path.join(rootDir, 'tsconfig.json');
  const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (cfg.error) {
    return { ok: false, scannedFiles: 0, violations: ['tsconfig_unreadable'] };
  }
  const { options } = ts.parseJsonConfigFileContent(cfg.config, ts.sys, rootDir);
  const visited = new Set();
  const visitedRel = new Set();
  const violations = [];

  function scan(filePath, importerRel = null) {
    const normalized = path.resolve(filePath);
    const rel = path.relative(rootDir, normalized).replaceAll('\\', '/');
    if (GATEWAY_FILE_RE.test(rel)) {
      if (!importerRel || !APPROVED_GATEWAY_ROUTER_RE.test(importerRel)) {
        violations.push(rel);
      }
      return;
    }
    if (visited.has(normalized) || normalized.includes(`${path.sep}node_modules${path.sep}`)) return;
    visited.add(normalized);
    visitedRel.add(rel);
    if (FORBIDDEN_STUDENT_IMPORT_RE.test(rel)) {
      violations.push(rel);
      return;
    }
    if (!existsSync(normalized)) return;
    const source = readFileSync(normalized, 'utf8');
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    for (const { fileName } of imports) {
      const target = ts.resolveModuleName(fileName, normalized, options, ts.sys).resolvedModule?.resolvedFileName;
      if (target && !target.endsWith('.d.ts')) scan(target, rel);
    }
  }

  const candidateFiles = [];
  for (const dir of ['src/app', 'src/pages']) {
    const absDir = path.join(rootDir, dir);
    if (!existsSync(absDir)) continue;
    for (const file of ts.sys.readDirectory(absDir, ['.ts', '.tsx'], [], ['**/*.ts', '**/*.tsx'])) {
      const rel = path.relative(rootDir, path.resolve(file)).replaceAll('\\', '/');
      if (ADMIN_ROUTE_RE.test(rel)) continue;
      candidateFiles.push(file);
    }
  }
  const proxyFile = path.join(rootDir, 'src/proxy.ts');
  if (existsSync(proxyFile)) candidateFiles.push(proxyFile);

  for (const file of candidateFiles) {
    scan(file);
  }

  // BUG-10: Scan client components under src/components/** to forbid importing server-only AI runtime modules.
  const FORBIDDEN_CLIENT_SERVER_AI_RE =
    /^src\/lib\/ai\/(?:live-tutor|model-router|openrouter-gateway|runtime-ledger|tutor-output|http|evidence|events|scientific-tools|index-dedup-cache|study-workflows|beta-governance|retrieval-advanced|long-exercise-dag|learning-and-sandbox|studio-api|studio-http|studio\/.+)\.ts$/;
  const componentsDir = path.join(rootDir, 'src/components');
  if (existsSync(componentsDir)) {
    const clientVisited = new Set();
    const scanComponent = (filePath) => {
      const normalized = path.resolve(filePath);
      const rel = path.relative(rootDir, normalized).replaceAll('\\', '/');
      if (normalized.includes(`${path.sep}node_modules${path.sep}`)) return;
      if (FORBIDDEN_CLIENT_SERVER_AI_RE.test(rel)) {
        violations.push(`client_server_ai_leak:${rel}`);
        return;
      }
      if (clientVisited.has(normalized) || !existsSync(normalized)) return;
      clientVisited.add(normalized);
      visitedRel.add(rel);
      const source = readFileSync(normalized, 'utf8');
      const imports = ts.preProcessFile(source, true, true).importedFiles;
      for (const { fileName } of imports) {
        if (fileName === 'node:crypto') {
          violations.push(`client_node_crypto_leak:${rel}`);
          continue;
        }
        const target = ts.resolveModuleName(fileName, normalized, options, ts.sys).resolvedModule?.resolvedFileName;
        if (target && !target.endsWith('.d.ts')) scanComponent(target);
      }
    };
    for (const file of ts.sys.readDirectory(componentsDir, ['.ts', '.tsx'], [], ['**/*.ts', '**/*.tsx'])) {
      scanComponent(file);
    }
  }

  const missingRequiredEntries = REQUIRED_ASSISTANT_ENTRIES.filter((entry) => !visitedRel.has(entry));
  for (const missing of missingRequiredEntries) {
    violations.push(`missing_entry:${missing}`);
  }

  violations.sort();
  return {
    ok: candidateFiles.length > 0 && violations.length === 0,
    scannedFiles: visited.size,
    violations,
  };
}

function stripShellComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function isDisabledIfCondition(rawIfValue) {
  const cond = rawIfValue.replace(/\s+#.*$/, '').trim().toLowerCase();
  return cond === 'false' || cond === '${{ false }}' || cond === '${{false}}';
}

function collectNodeTestScriptsFromCommand(commandText, packageScripts, executed, seenScripts) {
  for (const cmdLine of commandText.split(/[\n;]|&&|\|\|/)) {
    const cleaned = cmdLine.trim();
    if (!cleaned) continue;
    const npmRunMatch = cleaned.match(/(?:^|\s)npm\s+run\s+([a-zA-Z0-9:._-]+)(?:\s|$)/);
    if (npmRunMatch && packageScripts && typeof packageScripts === 'object') {
      const scriptName = npmRunMatch[1];
      const scriptBody = packageScripts[scriptName];
      if (typeof scriptBody === 'string' && !seenScripts.has(scriptName)) {
        seenScripts.add(scriptName);
        collectNodeTestScriptsFromCommand(scriptBody, packageScripts, executed, seenScripts);
      }
    }
    if (!/(?:^|\s)node\s+(?:--[a-z0-9-]+\s+)*--test(?:\s|$)/.test(cleaned)) continue;
    for (const token of cleaned.split(/\s+/)) {
      const unquoted = token.replace(/^['"]|['"]$/g, '');
      const match = unquoted.match(/^scripts\/([a-z0-9._-]+\.mjs)$/);
      if (match) executed.add(match[1]);
    }
  }
}

export function extractActiveNodeTestScripts(ciText, packageScripts = null) {
  const lines = ciText.split(/\r?\n/);
  const jobs = [];
  let inJobs = false;
  let jobsIndent = -1;
  let currentJob = null;
  let inSteps = false;
  let stepsIndent = -1;
  let currentStep = null;
  let inRunBlock = false;
  let runBlockIndent = -1;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;

    if (inRunBlock) {
      if (trimmed === '' || indent > runBlockIndent) {
        if (currentStep && trimmed !== '') currentStep.runLines.push(rawLine);
        continue;
      }
      inRunBlock = false;
      runBlockIndent = -1;
    }

    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (/^jobs\s*:/.test(trimmed)) {
      inJobs = true;
      jobsIndent = indent;
      currentJob = null;
      inSteps = false;
      currentStep = null;
      continue;
    }

    if (inJobs && indent <= jobsIndent) {
      inJobs = false;
      currentJob = null;
      inSteps = false;
      currentStep = null;
      continue;
    }

    if (inJobs && (!currentJob || indent <= currentJob.indent) && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      currentJob = { indent, disabled: false, steps: [] };
      jobs.push(currentJob);
      inSteps = false;
      currentStep = null;
      continue;
    }

    if (inSteps && indent <= stepsIndent && !trimmed.startsWith('-')) {
      inSteps = false;
      currentStep = null;
    }

    if (currentJob && !inSteps && indent > currentJob.indent && /^if\s*:/.test(trimmed)) {
      if (isDisabledIfCondition(trimmed.replace(/^if\s*:\s*/, ''))) {
        currentJob.disabled = true;
      }
      continue;
    }

    if (/^steps\s*:/.test(trimmed)) {
      if (!currentJob) {
        currentJob = { indent: Math.max(0, indent - 2), disabled: false, steps: [] };
        jobs.push(currentJob);
      }
      inSteps = true;
      stepsIndent = indent;
      currentStep = null;
      continue;
    }

    if (!inSteps || !currentJob) continue;

    const itemMatch = rawLine.match(/^(\s*)-\s+(.*)$/);
    if (itemMatch && (!currentStep || indent <= currentStep.indent)) {
      currentStep = { indent, disabled: false, runLines: [] };
      currentJob.steps.push(currentStep);
      const rest = itemMatch[2].trim();
      if (/^if\s*:/.test(rest)) {
        if (isDisabledIfCondition(rest.replace(/^if\s*:\s*/, ''))) {
          currentStep.disabled = true;
        }
      } else if (/^run\s*:/.test(rest)) {
        const rhs = rest.replace(/^run\s*:\s*/, '').trim();
        if (/^[|>][+-]?$/.test(rhs)) {
          inRunBlock = true;
          runBlockIndent = indent;
        } else if (rhs) {
          currentStep.runLines.push(rhs);
        }
      }
      continue;
    }

    if (!currentStep) continue;

    if (/^if\s*:/.test(trimmed)) {
      if (isDisabledIfCondition(trimmed.replace(/^if\s*:\s*/, ''))) {
        currentStep.disabled = true;
      }
      continue;
    }

    if (/^run\s*:/.test(trimmed)) {
      const rhs = trimmed.replace(/^run\s*:\s*/, '').trim();
      if (/^[|>][+-]?$/.test(rhs)) {
        inRunBlock = true;
        runBlockIndent = indent;
      } else if (rhs) {
        currentStep.runLines.push(rhs);
      }
    }
  }

  const executed = new Set();
  for (const job of jobs) {
    if (job.disabled) continue;
    for (const step of job.steps) {
      if (step.disabled) continue;
      // Join backslash line continuations before splitting shell commands
      const joined = step.runLines
        .map((line) => stripShellComment(line))
        .join('\n')
        .replace(/\\\n/g, ' ');
      collectNodeTestScriptsFromCommand(joined, packageScripts, executed, new Set());
    }
  }
  return executed;
}

export function checkCiTestRegistry(rootDir = defaultRoot) {
  const ciPath = path.join(rootDir, '.github/workflows/ci.yml');
  const pkgPath = path.join(rootDir, 'package.json');
  const scriptsDir = path.join(rootDir, 'scripts');
  if (!existsSync(ciPath) || !existsSync(scriptsDir)) {
    return { ok: false, expectedCount: 0, missingFiles: ['ci_or_scripts_missing'] };
  }
  const ciText = readFileSync(ciPath, 'utf8');
  let packageScripts = null;
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null) {
        packageScripts = parsed.scripts;
      }
    } catch {
      packageScripts = null;
    }
  }
  const executed = extractActiveNodeTestScripts(ciText, packageScripts);
  const expectedFiles = readdirSync(scriptsDir)
    .filter(
      (name) =>
        /^test-ai-[a-z0-9-]+\.mjs$/.test(name) ||
        /^test-stage[0-9a-z-]+\.mjs$/.test(name) ||
        name === 'test-staging-isolation.mjs' ||
        name === 'test-workspace-layout.mjs' ||
        name === 'test-zero-pii-canary.mjs',
    )
    .sort();

  const missingFiles = expectedFiles.filter((name) => !executed.has(name));

  return {
    ok: expectedFiles.length > 0 && missingFiles.length === 0,
    expectedCount: expectedFiles.length,
    missingFiles,
  };
}

export function checkRequiredMigrationsAndTests(rootDir = defaultRoot) {
  const migDir = path.join(rootDir, 'supabase/migrations');
  const testDir = path.join(rootDir, 'supabase/tests/database');
  const missingMigrations = REQUIRED_MIGRATIONS.filter((f) => !existsSync(path.join(migDir, f)));
  const missingTests = REQUIRED_PGTAP_SUITES.filter((f) => !existsSync(path.join(testDir, f)));
  return {
    ok: missingMigrations.length === 0 && missingTests.length === 0,
    missingMigrations,
    missingTests,
  };
}

export function buildReadOnlyPostureSql() {
  return [
    'begin transaction read only;',
    'set local statement_timeout = 5000;',
    `do $$
begin
  if inet_server_addr() is not null then
    raise exception 'local_stack_required';
  end if;
end $$;`,
    `select json_build_object(
  'externalInferenceDisabled', coalesce((select disabled from course_ai.emergency_controls where control_key = 'external_inference_disabled'), false),
  'approvedEndpointCount', (select count(*)::int from course_ai.endpoint_approvals where approval_status = 'approved'),
  'activeNonZeroBudgetCount', (
    select count(*)::int from course_ai.budget_policies
    where active = true and (
      global_cap_micro_usd > 0
      or student_pool_micro_usd > 0
      or shared_pool_micro_usd > 0
      or default_account_cap_micro_usd > 0
    )
  ),
  'activeAdminRoleCount', (select count(*)::int from course_ai.admin_roles where active = true),
  'courseAiTableCount', (
    select count(*)::int from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'course_ai' and c.relkind = 'r'
  ),
  'unprotectedCourseAiRlsCount', (
    select count(*)::int from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'course_ai' and c.relkind = 'r' and not c.relrowsecurity
  ),
  'courseAiExposedGrantCount', (
    select count(*)::int from information_schema.role_table_grants
    where table_schema = 'course_ai' and grantee in ('PUBLIC', 'anon', 'authenticated')
  ),
  'flashcardsRlsForced', coalesce((
    select c.relrowsecurity and c.relforcerowsecurity
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'flashcards' and c.relkind = 'r'
  ), false)
)::text;`,
    'rollback;',
  ].join('\n');
}

export function queryLocalDbPosture(targetOverride = undefined) {
  try {
    const target = resolveLocalTestTarget(targetOverride);
    const out = execTargetPsqlSync(target, {
      input: buildReadOnlyPostureSql(),
      flags: ['-XAtq'],
      timeout: 10000,
      maxBuffer: 1024 * 1024,
      minimalEnv: true,
    }).trim();
    const lines = out.split(/\r?\n/).filter((l) => l.startsWith('{'));
    if (lines.length !== 1) return { reachable: false };
    const parsed = JSON.parse(lines[0]);
    return { reachable: true, ...parsed };
  } catch {
    return { reachable: false };
  }
}

function isNonNegativeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function evaluateL4Readiness(observations) {
  if (!observations || typeof observations !== 'object') {
    throw new Error('observations object required');
  }
  const { containment, ciRegistry, migrationsAndTests, dbPosture, nextBuildPresent } = observations;

  const containmentOk =
    Boolean(containment?.ok) &&
    isNonNegativeInt(containment?.scannedFiles) &&
    containment.scannedFiles > 0 &&
    Array.isArray(containment?.violations) &&
    containment.violations.length === 0;

  const ciOk =
    Boolean(ciRegistry?.ok) &&
    isNonNegativeInt(ciRegistry?.expectedCount) &&
    ciRegistry.expectedCount > 0 &&
    Array.isArray(ciRegistry?.missingFiles) &&
    ciRegistry.missingFiles.length === 0;

  const migrationsOk =
    Boolean(migrationsAndTests?.ok) &&
    Array.isArray(migrationsAndTests?.missingMigrations) &&
    migrationsAndTests.missingMigrations.length === 0 &&
    Array.isArray(migrationsAndTests?.missingTests) &&
    migrationsAndTests.missingTests.length === 0;

  const dbReachable = Boolean(dbPosture?.reachable);
  const dbZeroSpendOk =
    dbReachable &&
    dbPosture.externalInferenceDisabled === true &&
    dbPosture.approvedEndpointCount === 0 &&
    dbPosture.activeNonZeroBudgetCount === 0 &&
    dbPosture.activeAdminRoleCount === 0;

  const dbRlsOk =
    dbReachable &&
    isNonNegativeInt(dbPosture.courseAiTableCount) &&
    dbPosture.courseAiTableCount >= 20 &&
    dbPosture.unprotectedCourseAiRlsCount === 0 &&
    dbPosture.courseAiExposedGrantCount === 0 &&
    dbPosture.flashcardsRlsForced === true;

  const buildOk = nextBuildPresent === true;

  const automatedGates = [
    {
      id: 'containment_student_isolation',
      status: containmentOk ? 'PASSED' : 'FAILED',
      detail: containmentOk
        ? `Verified ${containment.scannedFiles} reachable student/assistant modules with 0 forbidden imports.`
        : `Forbidden or unscanned student imports: ${JSON.stringify(containment?.violations ?? ['invalid_observation'])}`,
    },
    {
      id: 'ci_test_registry',
      status: ciOk ? 'PASSED' : 'FAILED',
      detail: ciOk
        ? `All ${ciRegistry.expectedCount} AI and layout Node test suites are registered in .github/workflows/ci.yml.`
        : `Unregistered CI test files: ${JSON.stringify(ciRegistry?.missingFiles ?? ['invalid_observation'])}`,
    },
    {
      id: 'db_schema_migrations_and_pgtap',
      status: migrationsOk ? 'PASSED' : 'FAILED',
      detail: migrationsOk
        ? `All ${REQUIRED_MIGRATIONS.length} core migrations and ${REQUIRED_PGTAP_SUITES.length} pgTAP suites are present.`
        : `Missing migrations/tests: ${JSON.stringify({
            migrations: migrationsAndTests?.missingMigrations ?? ['invalid_observation'],
            tests: migrationsAndTests?.missingTests ?? ['invalid_observation'],
          })}`,
    },
    {
      id: 'db_zero_spend_defaults',
      status: dbZeroSpendOk ? 'PASSED' : 'FAILED',
      detail: dbZeroSpendOk
        ? 'Local Postgres confirms external_inference_disabled=true, 0 approved endpoints, 0 active non-zero budgets, and 0 active test admin roles.'
        : dbReachable
          ? 'Local Postgres violates zero-spend/zero-admin defaults.'
          : 'Local Postgres container unavailable for read-only posture check.',
    },
    {
      id: 'db_rls_and_private_grants',
      status: dbRlsOk ? 'PASSED' : 'FAILED',
      detail: dbRlsOk
        ? `All ${dbPosture.courseAiTableCount} course_ai tables have RLS enabled with 0 public/anon/authenticated grants, and public.flashcards has forced RLS.`
        : dbReachable
          ? 'Database RLS or private course_ai grant posture check failed.'
          : 'Local Postgres container unavailable for RLS posture check.',
    },
  ];

  const manualGates = MANUAL_L4_GATES.map((g) => ({ ...g }));
  const failedAutomated = automatedGates.filter((g) => g.status !== 'PASSED').map((g) => g.id);
  const blockedManual = manualGates.filter((g) => g.status !== 'PASSED').map((g) => g.id);
  const localAutomatedPassed = failedAutomated.length === 0;
  const blockingReasons = [...failedAutomated, ...blockedManual];

  const body = {
    schemaVersion: 'getstudy-l4-readiness-v1',
    provenance: 'local_preflight_only_cannot_certify_production_launch',
    localAutomatedPassed,
    nextBuildPresent: buildOk,
    // Fail closed: local preflight can never certify human/external L4 production gates.
    goNoGo: 'NO_GO',
    automatedGates,
    manualGates,
    blockingReasons,
  };
  const reportSha256 = createHash('sha256').update(canonicalJson(body)).digest('hex');
  return { ...body, reportSha256 };
}

export function runLocalL4Readiness(rootDir = defaultRoot) {
  return evaluateL4Readiness({
    containment: checkStudentUiContainment(rootDir),
    ciRegistry: checkCiTestRegistry(rootDir),
    migrationsAndTests: checkRequiredMigrationsAndTests(rootDir),
    dbPosture: queryLocalDbPosture(),
    nextBuildPresent: existsSync(path.join(rootDir, '.next/BUILD_ID')),
  });
}
