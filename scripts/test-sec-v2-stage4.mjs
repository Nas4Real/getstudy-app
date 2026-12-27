import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildDraftActionProposalFromPrompt,
  extractExplicitMentionedSubjectName,
  parseWorkspaceQuickDraftV83,
} from '../src/lib/ai/proposals/prompt-draft.ts';
import { stripMarkdownJsonFence } from '../src/lib/ai/gateway/transport.ts';
import { verifyArithmeticEqualities } from '../src/lib/ai/verifier/arithmetic.ts';
import { extractStructuralRefs } from '../src/lib/ai/verifier/symbolic.ts';
import { validateSafeLatexInput } from '../src/lib/security/math-render-safety.ts';
import { runScientificSandbox, selectStaleOrphanContainerIds } from '../src/lib/ai/scientific-tools.ts';
import { validateDisciplineSandboxRequest } from '../src/lib/ai/learning-and-sandbox.ts';

const CTX = {
  subjects: [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Mathematics' },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Physique' },
  ],
  todayDate: '2026-12-27',
  timeZone: 'UTC',
};

test('Stage 4 (#8, #24, #33, #34): progressive 1KB -> 4KB -> 16KB -> 64KB O(N) scaling stays linear with zero event-loop stall', () => {
  // Warm up V8 JIT once so parallel test-runner cold-start does not skew the 1KB baseline
  buildDraftActionProposalFromPrompt('add task test', CTX);
  extractExplicitMentionedSubjectName('subject math');
  parseWorkspaceQuickDraftV83('add task test', CTX);
  stripMarkdownJsonFence('```json\nx');
  verifyArithmeticEqualities('x = 1', false);
  extractStructuralRefs('td 1');

  for (const size of [1024, 4096, 16384, 65536]) {
    const spaces = ' '.repeat(size);
    const t0 = performance.now();

    // #8: prompt-draft adversarial payloads
    buildDraftActionProposalFromPrompt(`1${spaces}!`, CTX);
    buildDraftActionProposalFromPrompt(`exam for${spaces}!h`, CTX);
    buildDraftActionProposalFromPrompt(`add task priority${spaces}!`, CTX);
    extractExplicitMentionedSubjectName(`subject${spaces}!`);
    parseWorkspaceQuickDraftV83(`add task${spaces}2026-12-28 priority${spaces}!`, CTX);

    // #24: stripMarkdownJsonFence unclosed fence with N newlines
    const fencePayload = '```json' + '\n'.repeat(size) + 'x';
    assert.equal(stripMarkdownJsonFence(fencePayload), fencePayload);

    // #33: arithmetic verifier stripLeadingProseFromFirstSegment
    verifyArithmeticEqualities(`x${spaces}z = 1`, false);

    // #34: symbolic verifier STRUCTURAL_REF_RE
    extractStructuralRefs(`td${spaces}!`);

    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 150,
      `size=${size}: combined adversarial parsers took ${elapsedMs.toFixed(1)}ms (expected < 150ms O(N))`,
    );
  }
});

test('Stage 4 (A6): 200-case property-based fuzz suite preserves valid FR/AR/EN/math/LaTeX inputs in bounded time', () => {
  const validDraft = buildDraftActionProposalFromPrompt(
    'Add a task to revise Fourier series tomorrow priority high',
    CTX,
  );
  assert.equal(validDraft?.actionKind, 'create_task');
  assert.equal(validDraft?.payload.priority, 'high');

  const validFr = buildDraftActionProposalFromPrompt(
    'Ajoute une séance de révision Physique demain de 14h à 16h',
    CTX,
  );
  assert.equal(validFr?.actionKind, 'create_session');

  const validAr = buildDraftActionProposalFromPrompt(
    'أضف مهمة مراجعة الرياضيات غداً عاجل',
    CTX,
  );
  assert.equal(validAr?.actionKind, 'create_task');

  assert.equal(stripMarkdownJsonFence('```json\n{"ok":true}\n```'), '{"ok":true}');
  assert.ok(extractStructuralRefs('Voir Théorème 3.2 et Exercice n° 4, p. 12').has('theoreme:3.2'));
  assert.ok(extractStructuralRefs('Voir Théorème 3.2 et Exercice n° 4, p. 12').has('exercice:4'));

  // 200 deterministic adversarial/multilingual fuzz cases
  const fragments = [
    '   ',
    '\t\t',
    ': : :',
    'am pm ',
    '---–––',
    '```json\n\n\n',
    'exercice n°   ',
    '\\frac{1}{2} + ',
    'شرح المعادلة ',
    '∀ε>0 ',
    'f: R -> R | ',
    'x = 1 ',
  ];
  const tStart = performance.now();
  for (let i = 0; i < 200; i += 1) {
    let s = '';
    for (let j = 0; j < 25; j += 1) {
      s += fragments[(i * 7 + j * 3) % fragments.length];
    }
    buildDraftActionProposalFromPrompt(s, CTX);
    parseWorkspaceQuickDraftV83(s, CTX);
    stripMarkdownJsonFence(s);
    verifyArithmeticEqualities(s, false);
    extractStructuralRefs(s);
  }
  const fuzzMs = performance.now() - tStart;
  assert.ok(fuzzMs < 500, `200-case fuzz suite took ${fuzzMs.toFixed(1)}ms (expected < 500ms)`);
});

test('Stage 4 (#22): LatexMathEngine re-validates post-normalization expanded output before KaTeX rendering', () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/LatexMathEngine.tsx'),
    'utf8',
  );
  const normIdx = src.indexOf('const normalized = normalizeLatex(math);');
  const postValIdx = src.indexOf('validateSafeLatexInput(normalized)');
  const katexIdx = src.indexOf('katex.renderToString(normalized');
  assert.ok(normIdx > 0 && postValIdx > normIdx && katexIdx > postValIdx, 'must validate normalized string before katex.renderToString');

  // Verify 4,000 'λ' expands to 32,000 chars of '\lambda ' which exceeds MAX_MATH_INPUT_CHARS (4000)
  const raw = 'λ'.repeat(4000);
  assert.equal(validateSafeLatexInput(raw).safe, true);
  assert.equal(validateSafeLatexInput('\\lambda '.repeat(4000)).safe, false);
});

test('Stage 4 (#7, #11, F-05f2f204a1): unrestricted C17/ngspice/Python frozen false; scientific sandbox defaults to Docker and blocks local_python in prod', async () => {
  for (const id of [
    'c17_compile_test',
    'circuit_lcapy_ngspice',
    'control_python',
    'chemistry_stoichiometry',
    'mechanics_sympy',
  ]) {
    const res = validateDisciplineSandboxRequest(
      {
        disciplineId: id,
        sourceCode: 'print(1)',
        requestedCpuMs: 100,
        requestedWallMs: 200,
        requestedMemoryMb: 64,
      },
      {
        c17_compile_test: { disciplineId: 'c17_compile_test', runtimeVersion: 'v1', qualified: true, maxCpuMs: 1000, maxWallMs: 2000, maxMemoryMb: 256, maxOutputBytes: 4096, maxProcesses: 8 },
        circuit_lcapy_ngspice: { disciplineId: 'circuit_lcapy_ngspice', runtimeVersion: 'v1', qualified: true, maxCpuMs: 1000, maxWallMs: 2000, maxMemoryMb: 256, maxOutputBytes: 4096, maxProcesses: 8 },
        control_python: { disciplineId: 'control_python', runtimeVersion: 'v1', qualified: true, maxCpuMs: 1000, maxWallMs: 2000, maxMemoryMb: 256, maxOutputBytes: 4096, maxProcesses: 8 },
        chemistry_stoichiometry: { disciplineId: 'chemistry_stoichiometry', runtimeVersion: 'v1', qualified: true, maxCpuMs: 1000, maxWallMs: 2000, maxMemoryMb: 256, maxOutputBytes: 4096, maxProcesses: 8 },
        mechanics_sympy: { disciplineId: 'mechanics_sympy', runtimeVersion: 'v1', qualified: true, maxCpuMs: 1000, maxWallMs: 2000, maxMemoryMb: 256, maxOutputBytes: 4096, maxProcesses: 8 },
      },
    );
    assert.equal(res.admitted, false, `${id} must stay frozen even with caller qualified=true override`);
    assert.equal(res.reasonCode, 'unknown_or_unqualified_discipline');
  }

  // Verify default mode is docker and local_python is rejected in production/Vercel (#11)
  const prevNodeEnv = process.env.NODE_ENV;
  const prevVercel = process.env.VERCEL;
  try {
    process.env.VERCEL = '1';
    const blockedProd = await runScientificSandbox(
      { kind: 'symbolic_residual', lhs: '1', rhs: '1' },
      { mode: 'local_python' },
    );
    assert.equal(blockedProd.status, 'inconclusive');
    assert.equal(blockedProd.residualSummary, 'local_python_forbidden_in_production');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
  }

  const toolsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/ai/scientific-tools.ts'), 'utf8');
  assert.ok(toolsSrc.includes("const mode = options.mode ?? 'docker'"));
  assert.ok(toolsSrc.includes("'--pull=never'"));
  assert.ok(toolsSrc.includes("'--memory-swap', '256m'"));
  assert.ok(toolsSrc.includes('DOCKER_CONFIG'));
});

test('Stage 4 (Option 1 orphan reaper): reaps exited containers and stale running orphans while keeping healthy young siblings', () => {
  const nowMs = Date.parse('2026-12-27T15:00:00.000Z');
  const inspectOut = [
    'aaaaaaaaaaaa false 2026-12-27T14:59:58.000Z', // stopped/exited -> REAP
    'bbbbbbbbbbbb true 2026-12-27T14:59:20.000Z',  // running 40s >= 30s -> REAP
    'cccccccccccc true 2026-12-27T14:59:55.000Z',  // running 5s < 30s -> KEEP
    'dddddddddddd true invalid-timestamp',         // unparseable startedAt -> REAP fail-safe
    'not-a-hex-id true 2026-12-27T14:00:00.000Z',  // invalid container id -> IGNORE
  ].join('\n');

  const stale = selectStaleOrphanContainerIds(inspectOut, nowMs, 30_000);
  assert.deepEqual(stale, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'dddddddddddd']);
});
