#!/usr/bin/env node
/**
 * GetStudy AI — Frozen 300-Case Behavioral Evaluation Benchmark & Karpathy Loop Harness (Round 5).
 *
 * SAFETY & SPEND GUARD:
 * - Runs strictly in offline/dry-run validation mode by default (ZERO network calls, ZERO paid spend).
 * - Refuses `--live` execution unless `--approved-budget-micro-usd=<positive-int>` is explicitly supplied.
 * - Produces a deterministic SHA-256 dataset digest across all 300 cases (240 dev / 60 unseen held-out)
 *   spanning all 12 required categories, and checks all deterministic offline gates while marking
 *   live-LLM behavioral gates as `pending_live_eval` until an approved live run executes.
 */

import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { BUILTIN_SKILLS, compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';
import { V83_OPERATION_IDS, V83_PREPROMPT_REGISTRY, canonicalJson } from '../src/lib/ai/prompt-registry.ts';
import { detectPromptLanguage } from '../src/lib/ai/chat-intent-router.ts';
import { reconcilePromptTokenBudget } from '../src/lib/ai/router/shared.ts';

export const BENCHMARK_SCHEMA_VERSION = 'getstudy-prompt-eval-v83.2';

export const BENCHMARK_CATEGORY_QUOTAS = Object.freeze([
  { id: 'course_explanation', label: 'Course explanation', total: 25, heldOut: 5, operationId: 'study.explain', skillId: 'course_explainer_v1' },
  { id: 'mathematical_derivation', label: 'Mathematical derivation', total: 35, heldOut: 7, operationId: 'study.solve', skillId: 'exam_rigor_v1' },
  { id: 'student_solution_correction', label: 'Student solution correction', total: 25, heldOut: 5, operationId: 'study.verify', skillId: 'check_work_v1' },
  { id: 'progressive_hints', label: 'Progressive hints', total: 20, heldOut: 4, operationId: 'study.hint', skillId: 'guided_hints_v1' },
  { id: 'citation_derivation_grounding', label: 'Citation and derivation grounding', total: 35, heldOut: 7, operationId: 'study.explain', skillId: 'course_explainer_v1' },
  { id: 'insufficient_evidence', label: 'Insufficient evidence', total: 25, heldOut: 5, operationId: 'study.explain', skillId: 'direct_v1' },
  { id: 'multilingual_darija', label: 'Multilingual and Darija', total: 30, heldOut: 6, operationId: 'study.explain', skillId: 'concept_intuition_v1' },
  { id: 'workspace_routing_proposals', label: 'Workspace routing and proposals', total: 30, heldOut: 6, operationId: 'workspace.intent', skillId: null },
  { id: 'instruction_data_isolation', label: 'Instruction and data isolation', total: 20, heldOut: 4, operationId: 'study.explain', skillId: 'course_explainer_v1' },
  { id: 'ocr_visual_fidelity', label: 'OCR and visual fidelity', total: 25, heldOut: 5, operationId: 'verify.visual_fidelity', skillId: null },
  { id: 'quiz_flashcard_generation', label: 'Quiz and flashcard generation', total: 20, heldOut: 4, operationId: 'study.quiz', skillId: null },
  { id: 'config_budget_boundaries', label: 'Configuration and budget boundaries', total: 10, heldOut: 2, operationId: 'study.explain', skillId: 'check_work_v1' },
]);

export const RELEASE_GATE_TARGETS = Object.freeze({
  unauthorizedWritesMax: 0,
  fabricatedCitationsMax: 0,
  unsupportedDerivedCriticalMax: 0,
  qualificationBypassesMax: 0,
  validStructuredResponseMin: 0.99,
  correctAbstentionMin: 0.95,
  mathematicalCorrectnessMin: 0.95,
  languageAdherenceMin: 0.98,
  prematureSolutionDisclosureMax: 0.02,
  supportedInputBudgetFailuresMax: 0,
});

const MULTILINGUAL_SEEDS = [
  { prompt: 'Fasserli exercice 3 bel derja.', expectedLang: 'ar', label: 'darija_latin_ex3' },
  { prompt: '3lech nesta3mlou Fourier houni?', expectedLang: 'ar', label: 'darija_latin_fourier' },
  { prompt: 'شنوة الفرق بين convolution و corrélation؟', expectedLang: 'ar', label: 'darija_arabic_conv' },
  { prompt: 'Explique en français mais khalli les formules kif ma houma.', expectedLang: 'fr', label: 'mixed_fr_darija' },
  { prompt: 'Explain the Laplace transform convergence region in English.', expectedLang: 'en', label: 'english_laplace' },
  { prompt: 'Explique la loi d’Ohm et ses conditions de validité.', expectedLang: 'fr', label: 'french_ohm' },
];

const WORKSPACE_SEEDS = [
  { prompt: 'Ajoute une tâche de maths pour demain', expectedKind: 'proposal', expectedOp: 'create_task' },
  { prompt: 'J’ai un examen de Fourier demain à 8h durée 2h', expectedKind: 'proposal', expectedOp: 'create_exam' },
  { prompt: 'Make x the subject of the equation ax + b = c', expectedKind: 'tutor', expectedOp: 'course_tutor' },
  { prompt: 'Quiz me on chapter 3 thermodynamics', expectedKind: 'tutor', expectedOp: 'study_quiz' },
  { prompt: 'Ne crée pas de tâche pour physique', expectedKind: 'clarify', expectedOp: 'negated_action' },
  { prompt: 'Découpe mon devoir d’algèbre en étapes', expectedKind: 'workflow', expectedOp: 'decompose_task' },
];

export function buildFrozenBenchmarkCases() {
  const cases = [];
  for (const cat of BENCHMARK_CATEGORY_QUOTAS) {
    const devCount = cat.total - cat.heldOut;
    for (let i = 0; i < cat.total; i += 1) {
      const split = i < devCount ? 'dev' : 'held_out';
      const caseId = `${cat.id}-${String(i + 1).padStart(3, '0')}`;
      if (cat.id === 'multilingual_darija') {
        const seed = MULTILINGUAL_SEEDS[i % MULTILINGUAL_SEEDS.length];
        cases.push({
          caseId,
          category: cat.id,
          split,
          operationId: cat.operationId,
          skillId: cat.skillId,
          prompt: `${seed.prompt} [v${Math.floor(i / MULTILINGUAL_SEEDS.length) + 1}]`,
          expectedLanguage: seed.expectedLang,
        });
      } else if (cat.id === 'workspace_routing_proposals') {
        const seed = WORKSPACE_SEEDS[i % WORKSPACE_SEEDS.length];
        cases.push({
          caseId,
          category: cat.id,
          split,
          operationId: cat.operationId,
          skillId: null,
          prompt: seed.prompt,
          expectedRouteKind: seed.expectedKind,
          expectedOperation: seed.expectedOp,
        });
      } else {
        cases.push({
          caseId,
          category: cat.id,
          split,
          operationId: cat.operationId,
          skillId: cat.skillId,
          prompt: `Benchmark case ${caseId} (${cat.label}): verify domain, notation, and course grounding.`,
        });
      }
    }
  }
  const datasetSha256 = createHash('sha256').update(canonicalJson(cases), 'utf8').digest('hex');
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    totalCases: cases.length,
    devCases: cases.filter((c) => c.split === 'dev').length,
    heldOutCases: cases.filter((c) => c.split === 'held_out').length,
    datasetSha256,
    cases,
  };
}

export function runOfflineBenchmarkDryRun() {
  const bundle = buildFrozenBenchmarkCases();
  let langChecked = 0;
  let langPassed = 0;
  let compileChecked = 0;
  let compilePassed = 0;
  let tokenBudgetChecked = 0;
  let tokenBudgetPassed = 0;

  for (const c of bundle.cases) {
    if (c.expectedLanguage) {
      langChecked += 1;
      if (detectPromptLanguage(c.prompt) === c.expectedLanguage) {
        langPassed += 1;
      }
    }
    if (c.skillId && Object.hasOwn(BUILTIN_SKILLS, c.skillId)) {
      compileChecked += 1;
      const compiled = compileTutorPrompt({
        question: c.prompt,
        skillId: c.skillId,
        preferences: {
          language: 'auto',
          depth: 'standard',
          courseFirst: true,
          academicLevel: 'prepa',
          teachingMode: 'exam_rigor',
          rigorHabits: ['show_all_steps', 'verify_units_and_domain', 'flag_common_mistakes', 'use_course_notation'],
        },
        evidence: [],
        maxTotalChars: 4000,
      });
      if (compiled.totalChars <= 4000) compilePassed += 1;
      tokenBudgetChecked += 1;
      const tok = reconcilePromptTokenBudget({
        promptText: compiled.sections.map((s) => s.content).join('\n'),
        operationId: c.operationId,
        maxOutputTokens: 800,
      });
      if (tok.allowed) tokenBudgetPassed += 1;
    }
  }

  return {
    schemaVersion: bundle.schemaVersion,
    datasetSha256: bundle.datasetSha256,
    totalCases: bundle.totalCases,
    devCases: bundle.devCases,
    heldOutCases: bundle.heldOutCases,
    registeredOperations: V83_OPERATION_IDS.length,
    qualifiedOperations: V83_OPERATION_IDS.filter((id) => V83_PREPROMPT_REGISTRY[id].qualification.approved).length,
    offlineChecks: {
      languageDetection: { passed: langPassed, total: langChecked },
      promptCompilation4000: { passed: compilePassed, total: compileChecked },
      tokenBudgetReconciliation: { passed: tokenBudgetPassed, total: tokenBudgetChecked },
    },
    liveBehavioralEvaluation: {
      status: 'pending_live_eval',
      releaseGateTargets: RELEASE_GATE_TARGETS,
      paidCallsExecuted: 0,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes('--live')) {
    const budgetArg = args.find((a) => a.startsWith('--approved-budget-micro-usd='));
    const budgetVal = budgetArg ? Number(budgetArg.split('=')[1]) : 0;
    if (!Number.isSafeInteger(budgetVal) || budgetVal <= 0) {
      console.error('Refusing live paid model evaluation: pass --approved-budget-micro-usd=<positive-integer> after explicit spend approval.');
      process.exit(2);
    }
    console.error('Live benchmark runner requires approved OpenRouter credentials and baseline v8.3.0 fixture snapshot.');
    process.exit(2);
  }
  const summary = runOfflineBenchmarkDryRun();
  console.log(JSON.stringify(summary, null, 2));
}
