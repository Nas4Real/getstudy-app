import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { corpusSha256, runLocalMultiModeEvalOnCorpus, runLocalSqlEvalOnCorpus } from './ai-l2-eval.mjs';
import {
  buildInheritedTargetEnv,
  execTargetPsqlSync,
  resolveLocalTestTarget,
} from './local-test-target.mjs';
import { projectAccountSnapshot } from '../src/lib/ai/account-reads.ts';

const target = resolveLocalTestTarget();

test('CLI rag-eval executes cleanly against live local Postgres and satisfies hard L2 safety invariants', () => {
  const result = spawnSync(process.execPath, ['scripts/getstudy-ai.mjs', 'rag-eval'], {
    encoding: 'utf8',
    timeout: 20000,
    env: buildInheritedTargetEnv(target, { ...process.env, OPENROUTER_API_KEY: 'NEVER_PRINT_THIS' }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '', 'rag-eval should not leak raw psql notices or docker stderr');
  assert.doesNotMatch(result.stdout + result.stderr, /NEVER_PRINT_THIS/);

  const report = JSON.parse(result.stdout);
  const corpus = JSON.parse(readFileSync('scripts/ai-l2-dev-corpus.json', 'utf8'));

  assert.equal(report.schemaVersion, 'getstudy-l2-eval-report-v1');
  assert.equal(report.provenance, 'synthetic_dev_only_not_release_certification');
  assert.equal(report.split, 'dev_synthetic');
  assert.equal(report.locked_holdout, false);
  assert.equal(report.corpusSha256, corpusSha256(corpus));
  assert.equal(report.summary.totalQueries, 30);

  // Hard retrieval safety invariants must hold with zero tolerance
  assert.equal(report.summary.exactIdentifierConfusions, 0);
  assert.equal(report.summary.wrongPageCount, 0);
  assert.equal(report.summary.negativeFalsePositiveCount, 0);
  assert.equal(report.summary.negativeRejectionRate, 1);

  // E3 regression floor guards (frozen synthetic dev corpus)
  assert.equal(report.summary.macroRecallAt6, 1, `unexpected recall regression: ${report.summary.macroRecallAt6}`);
  assert.equal(report.summary.macroMrr, 1, `unexpected MRR regression: ${report.summary.macroMrr}`);
  assert.equal(report.summary.macroNdcgAt6, 1, `unexpected nDCG regression: ${report.summary.macroNdcgAt6}`);
  assert.equal(report.summary.ambiguousClarifyAccuracy, 1, `unexpected clarify regression: ${report.summary.ambiguousClarifyAccuracy}`);
});

test('live local Postgres chunks pages longer than 1,000 codepoints and retrieves terms past offset 1,000', () => {
  const filler = 'Introduction générale aux sciences fondamentales. '.repeat(24); // > 1,100 chars
  assert.ok(filler.length > 1100);
  const corpus = {
    schemaVersion: 'getstudy-l2-dev-corpus-v1',
    provenance: 'synthetic_dev_only_not_release_certification',
    split: 'dev_synthetic',
    locked_holdout: false,
    courses: [
      {
        id: 'chunking-course',
        title: 'Test découpage',
        pages: [
          {
            page: 1,
            label: 'Page 1',
            text: filler + ' La phosphorylation oxydative mitochondriale synthétise ATP.',
          },
          {
            page: 2,
            label: 'Page 2',
            text: 'Page de contrôle sans le terme recherché.',
          },
        ],
      },
    ],
    queries: [
      {
        id: 'chunk2-hit',
        courseId: 'chunking-course',
        category: 'french_lexical',
        question: 'phosphorylation oxydative mitochondriale',
        expectedOutcome: 'excerpts',
        expectedPages: [1],
      },
      {
        id: 'chunk2-neg',
        courseId: 'chunking-course',
        category: 'negative_distractor',
        question: 'supraconductivité quantique',
        expectedOutcome: 'no_evidence',
        expectedPages: [],
      },
    ],
  };

  const report = runLocalSqlEvalOnCorpus(corpus);
  assert.equal(report.summary.macroRecallAt6, 1);
  assert.equal(report.summary.macroMrr, 1);
  assert.equal(report.summary.wrongPageCount, 0);
  assert.equal(report.summary.negativeFalsePositiveCount, 0);
  assert.deepEqual(report.failures, []);
});

test('rolled-back L2 evaluation leaves zero temp tables or persistent rows in local Postgres', () => {
  const output = execTargetPsqlSync(target, {
    flags: ['-XAtq'],
    command: "select count(*) from pg_tables where tablename in ('l2_pages','l2_passages','l2_queries')",
    timeout: 10000,
  });
  assert.equal(output.trim(), '0');
});

test('live Postgres read_my_tasks and read_my_schedule JSON round-trip matches TypeScript projectAccountSnapshot SHA-256 (L3S2-1)', () => {
  const sql = `
    begin;
    insert into auth.users (id, created_at, is_anonymous)
      values ('1f111111-1111-4111-8111-111111111111', now(), false);
    insert into auth.sessions (id, user_id, not_after)
      values ('1f222222-2222-4222-8222-222222222222', '1f111111-1111-4111-8111-111111111111', now() + interval '1 hour');
    insert into public.subjects (id, owner_id, name, color)
      values ('1f333333-3333-4333-8333-333333333333', '1f111111-1111-4111-8111-111111111111', 'Physique', '#3B82F6');
    insert into public.tasks (id, owner_id, subject_id, title, due_date, priority, completed)
      values ('1f444444-4444-4444-8444-444444444444', '1f111111-1111-4111-8111-111111111111', '1f333333-3333-4333-8333-333333333333', 'TD Optique', '2026-12-16', 'high', false);
    insert into public.calendar_events (id, owner_id, subject_id, kind, title, starts_at, ends_at, time_zone, room)
      values ('1f555555-5555-4555-8555-555555555555', '1f111111-1111-4111-8111-111111111111', '1f333333-3333-4333-8333-333333333333', 'university', 'TD Optique', '2026-12-15T10:00:00Z', '2026-12-15T12:00:00Z', 'Europe/Paris', 'Salle 12');
    set local role authenticated;
    set local request.jwt.claims = '{"sub":"1f111111-1111-4111-8111-111111111111","session_id":"1f222222-2222-4222-8222-222222222222","role":"authenticated"}';
    select '__TASKS__' || course_ai.read_my_tasks(false, 25)::text;
    select '__SCHED__' || course_ai.read_my_schedule('2026-12-14T00:00:00Z', '2026-12-20T00:00:00Z', 25)::text;
    select '__DENIED__' || (public.course_ai_fixture_read('tasks') is null)::text;
    reset role;
    update auth.users set raw_app_meta_data='{"getstudy_ai_fixture":true}'::jsonb
      where id='1f111111-1111-4111-8111-111111111111';
    set local role authenticated;
    select '__LIVE__' || public.course_ai_fixture_read('tasks')::text;
    select '__WINDOW__' || public.course_ai_fixture_read('schedule','2026-12-14T00:00:00Z','2026-12-20T00:00:00Z')::text;
    reset role;
    update course_ai.emergency_controls set disabled=true where control_key='global_ai_disabled';
    set local role authenticated;
    select '__PAUSED__' || (public.course_ai_fixture_read('tasks') is null)::text;
    rollback;
  `;
  const out = execTargetPsqlSync(target, {
    input: sql,
    flags: ['-XAtq'],
    timeout: 10000,
  });
  const lines = out.split(/\r?\n/);
  assert.ok(lines.includes('__DENIED__true'));
  assert.ok(lines.includes('__PAUSED__true'));
  for (const label of ['__LIVE__','__WINDOW__']) {
    const row = lines.find(l => l.startsWith(label));
    assert.equal(projectAccountSnapshot(JSON.parse(row.slice(label.length))).items[0].title, 'TD Optique');
  }
  const tasksLine = lines.find(l => l.startsWith('__TASKS__'));
  const schedLine = lines.find(l => l.startsWith('__SCHED__'));
  assert.ok(tasksLine && schedLine, 'expected both live Postgres JSON snapshots');

  const tasksSnap = projectAccountSnapshot(JSON.parse(tasksLine.slice('__TASKS__'.length)));
  assert.equal(tasksSnap.kind, 'tasks');
  assert.equal(tasksSnap.items.length, 1);
  assert.equal(tasksSnap.items[0].title, 'TD Optique');

  const schedSnap = projectAccountSnapshot(JSON.parse(schedLine.slice('__SCHED__'.length)));
  assert.equal(schedSnap.kind, 'schedule');
  assert.equal(schedSnap.items.length, 1);
  assert.equal(schedSnap.items[0].title, 'TD Optique');
});

test('E4 synthetic paraphrases replay against SQL only, without loading an encoder', t=>{
  const base = JSON.parse(readFileSync('scripts/ai-l2-dev-corpus.json','utf8'));
  const queries = JSON.parse(readFileSync('scripts/ai-l2-paraphrases.json','utf8'));
  const report = runLocalSqlEvalOnCorpus({...base, queries});
  assert.equal(report.summary.answerableTotal,8);
  assert.equal(report.summary.negativeTotal,2);
  assert.equal(report.summary.negativeFalsePositiveCount,0);
  assert.equal(report.summary.wrongPageCount,0);
  t.diagnostic(JSON.stringify({mode:'lexical_only', ...report.summary}));
});

test('F1 multi-mode paraphrase eval separates lexical, pinned local hybrid, and encoder-unavailable outcomes', (t) => {
  const base = JSON.parse(readFileSync('scripts/ai-l2-dev-corpus.json', 'utf8'));
  const queries = JSON.parse(readFileSync('scripts/ai-l2-paraphrases.json', 'utf8'));
  const paraCorpus = { ...base, queries };
  const result = runLocalMultiModeEvalOnCorpus(paraCorpus);

  assert.equal(result.corpusSha256, corpusSha256(paraCorpus));
  // 1. Lexical-only mode stays visible and safe
  assert.equal(result.lexical.status, 'tested');
  assert.equal(result.lexical.report.summary.answerableTotal, 8);
  assert.equal(result.lexical.report.summary.negativeTotal, 2);
  assert.equal(result.lexical.report.summary.negativeFalsePositiveCount, 0);
  assert.equal(result.lexical.report.summary.wrongPageCount, 0);

  // 2. Encoder-unavailable mode explicitly marks hybrid as untested (never silently passes)
  assert.equal(result.encoderUnavailable.status, 'untested');
  assert.equal(result.encoderUnavailable.encoderAvailable, false);
  assert.equal(result.encoderUnavailable.report, null);

  // 3. Real pinned E5 hybrid mode when local offline cache/image is present, otherwise explicitly untested
  assert.equal(result.hybrid.model, 'intfloat/multilingual-e5-small');
  assert.equal(result.hybrid.revision, '614241f622f53c4eeff9890bdc4f31cfecc418b3');
  if (result.hybrid.status === 'tested') {
    assert.equal(result.hybrid.encoderAvailable, true);
    assert.ok(result.hybrid.latencyMs > 0);
    assert.ok(
      result.hybrid.report.summary.answerablePassed >= 6,
      `expected >= 6/8 hybrid paraphrases passed, got ${result.hybrid.report.summary.answerablePassed}`,
    );
    assert.equal(result.hybrid.report.summary.negativeFalsePositiveCount, 0);
  } else {
    assert.equal(result.hybrid.status, 'untested');
    assert.equal(result.hybrid.report, null);
  }

  t.diagnostic(
    JSON.stringify({
      corpusSha256: result.corpusSha256,
      lexical: { latencyMs: result.lexical.latencyMs, ...result.lexical.report.summary },
      hybrid: {
        status: result.hybrid.status,
        model: result.hybrid.model,
        revision: result.hybrid.revision,
        latencyMs: result.hybrid.latencyMs,
        summary: result.hybrid.report?.summary ?? null,
      },
      encoderUnavailable: {
        status: result.encoderUnavailable.status,
        reason: result.encoderUnavailable.reason,
      },
    }),
  );
});

test('CLI eval-digest emits deterministic, secret-free Studio governance attestation payload', () => {
  const env = buildInheritedTargetEnv(target, { ...process.env, OPENROUTER_API_KEY: 'NEVER_PRINT_THIS' });
  const r1 = spawnSync(process.execPath, ['scripts/getstudy-ai.mjs', 'eval-digest'], { encoding: 'utf8', timeout: 20000, env });
  const r2 = spawnSync(process.execPath, ['scripts/getstudy-ai.mjs', 'eval-digest'], { encoding: 'utf8', timeout: 20000, env });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r1.stderr, '');
  assert.doesNotMatch(r1.stdout + r1.stderr, /NEVER_PRINT_THIS/);

  const d1 = JSON.parse(r1.stdout);
  const d2 = JSON.parse(r2.stdout);
  assert.deepEqual(d1, d2);
  assert.equal(d1.schemaVersion, 'getstudy-studio-eval-digest-v1');
  assert.equal(d1.provenance, 'synthetic_dev_only_not_release_certification');
  assert.equal(d1.lockedHoldout, false);
  assert.equal(d1.corpusId, 'fr-dev-30');
  assert.equal(d1.scorerVersion, 'strict-pages-v2');
  assert.match(d1.corpusDigest, /^[0-9a-f]{64}$/);
  assert.match(d1.reportDigest, /^[0-9a-f]{64}$/);
  assert.equal(d1.passed, true);
  assert.equal(d1.metrics.totalCases, 30);
  assert.equal(d1.metrics.passedCases, 30);
  assert.equal(d1.metrics.wrongTopPages, 0);
  assert.equal(d1.metrics.extraPages, 0);
  assert.equal(d1.metrics.falseRefusals, 0);
  assert.equal(d1.metrics.negativeTotal, 6);
  assert.equal(d1.metrics.negativeRejected, 6);
});

test('CLI l4-readiness verifies local Postgres posture cleanly and keeps goNoGo NO_GO', () => {
  const env = buildInheritedTargetEnv(target, { ...process.env, OPENROUTER_API_KEY: 'NEVER_PRINT_THIS' });
  const r1 = spawnSync(process.execPath, ['scripts/getstudy-ai.mjs', 'l4-readiness'], { encoding: 'utf8', timeout: 25000, env });
  const r2 = spawnSync(process.execPath, ['scripts/getstudy-ai.mjs', 'l4-readiness'], { encoding: 'utf8', timeout: 25000, env });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r1.stderr, '');
  assert.doesNotMatch(r1.stdout + r1.stderr, /NEVER_PRINT_THIS/);

  const rep1 = JSON.parse(r1.stdout);
  const rep2 = JSON.parse(r2.stdout);
  assert.deepEqual(rep1, rep2);
  assert.equal(rep1.schemaVersion, 'getstudy-l4-readiness-v1');
  assert.equal(rep1.provenance, 'local_preflight_only_cannot_certify_production_launch');
  assert.equal(rep1.localAutomatedPassed, true);
  assert.equal(rep1.goNoGo, 'NO_GO');
  assert.match(rep1.reportSha256, /^[0-9a-f]{64}$/);
  assert.equal(rep1.automatedGates.length, 5);
  assert.equal(rep1.automatedGates.every((g) => g.status === 'PASSED'), true);
  assert.equal(rep1.manualGates.length, 5);
  assert.equal(rep1.manualGates.every((g) => g.status === 'BLOCKED'), true);
});
