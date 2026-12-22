import {
  AI_PROFILE_IDS,
  DECIDER_IDS,
  DEFAULT_DECIDER_POLICIES,
  PROFILE_DEFINITIONS,
  buildDefaultV83FeatureGraph,
  compileEffectivePolicy,
  type AiProfileId,
  type CompiledFeaturePolicy,
  type DeciderPolicy,
  type PolicyFeatureGraph,
} from '../../lib/ai/policy-compiler.ts';
import {
  V83_CANDIDATE_MODEL_TEMPLATES,
  evaluateModelVerificationGate,
  type V83CandidateModelTemplate,
} from '../../lib/ai/studio-models.ts';
import {
  computeCompletePlanDiff,
  computeProviderFundingBreakdown,
  type BillablePlanLeaf,
  type CompletePlanDiffResult,
} from '../../lib/ai/cost-engine.ts';

/**
 * Pure browser-safe (zero node:crypto, zero server-AI runtime imports) view-model helpers
 * for AI Studio V8.3 5-hub control center (Profiles, Layers, Prompts/Skills, Models, Latency & Spend).
 */

export interface StudioFeatureSwitchCard {
  readonly featureId: string;
  readonly effectiveStatus: 'available' | 'off';
  readonly switchDisabled: boolean;
  readonly reasonCode: CompiledFeaturePolicy['reasonCode'];
  readonly blockingDependencies: readonly string[];
  readonly label: string;
}

export interface StudioCandidateModelCard {
  readonly templateId: string;
  readonly label: string;
  readonly role: V83CandidateModelTemplate['role'];
  readonly modelRevision: string;
  readonly provider: string;
  readonly selectable: boolean;
  readonly qualification: V83CandidateModelTemplate['qualification'];
  readonly blockingReasons: readonly string[];
}

export interface StudioProfileSummaryView {
  readonly profileId: AiProfileId;
  readonly label: string;
  readonly description: string;
  readonly availableFeatureCount: number;
  readonly disabledFeatureCount: number;
  readonly featureSwitches: readonly StudioFeatureSwitchCard[];
  readonly deciders: readonly DeciderPolicy[];
  readonly candidateModels: readonly StudioCandidateModelCard[];
}

export interface OperationBlueprint {
  readonly operationId: string;
  readonly stageId: 'understand' | 'read' | 'solve' | 'verify' | 'actions';
  readonly title: string;
  readonly summary: string;
  readonly defaultModel: string;
  readonly defaultFallbacks: readonly string[];
  readonly defaultSkill: string;
  readonly availableSkills: readonly string[];
  readonly defaultPrompt: string;
  readonly estLatencyMs: number;
  readonly estMicroUsd: bigint;
  readonly defaultMaxOutputTokens: number;
  readonly defaultReasoning: 'none' | 'low' | 'medium' | 'high';
  readonly requiresV2?: boolean;
}

export interface StudioStageDef {
  readonly id: 'understand' | 'read' | 'solve' | 'verify' | 'actions';
  readonly stepNumber: number;
  readonly title: string;
  readonly goal: string;
  readonly deciderIds: readonly string[];
}

export const STUDIO_STAGES: readonly StudioStageDef[] = [
  {
    id: 'understand',
    stepNumber: 1,
    title: 'Understand Request',
    goal: 'Detects what you want, matches your subject, and keeps long chats focused.',
    deciderIds: ['intent', 'scope', 'difficulty_risk', 'memory_extract_use'],
  },
  {
    id: 'read',
    stepNumber: 2,
    title: 'Read & Search Courses',
    goal: 'Reads PDFs or diagrams and pulls exact course passages to cite.',
    deciderIds: ['read_extract', 'retrieve', 'rerank_recover'],
  },
  {
    id: 'solve',
    stepNumber: 3,
    title: 'Explain, Quiz, or Solve',
    goal: 'Runs the right study mode and model for explanations, hints, quizzes, or STEM solving.',
    deciderIds: ['skill', 'model', 'long_job'],
  },
  {
    id: 'verify',
    stepNumber: 4,
    title: 'Independent Verification',
    goal: 'Cross-checks math, diagrams, and proofs with a separate model family before answering.',
    deciderIds: ['verify', 'repair'],
  },
  {
    id: 'actions',
    stepNumber: 5,
    title: 'Workspace Actions',
    goal: 'Drafts tasks, study sessions, exams, and flashcards for your one-click approval.',
    deciderIds: ['tools'],
  },
];

export const STUDIO_MODEL_POOL: readonly {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly roleHint: string;
}[] = [
  { id: 'local-deterministic', label: 'Local Engine ($0)', family: 'local', roleHint: 'Zero-cost rules & local FTS' },
  { id: 'qwen4-35b-a3b', label: 'Qwen4 35B A3B', family: 'qwen', roleHint: 'Affordable multimodal STEM solver' },
  { id: 'deepseek-v4-1-flash', label: 'DeepSeek V4.1 Flash', family: 'deepseek', roleHint: 'Fast solver & independent V2 critic' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', family: 'google', roleHint: 'Frontier V3 proof verifier' },
  { id: 'gemini-2-5-flash', label: 'Gemini 2.5 Flash', family: 'google', roleHint: 'Fast routine tutor & explainer' },
  { id: 'gpt-4-1-mini', label: 'GPT-4.1 Mini', family: 'openai', roleHint: 'Strict JSON & structured drafting' },
  { id: 'mistral-small-3-1', label: 'Mistral Small 3.1 24B', family: 'mistral', roleHint: 'EU-hosted French/EN tutor' },
  { id: 'nemotron-3-5-embed', label: 'Nemotron 3.5 Multimodal', family: 'nvidia', roleHint: 'Visual & diagram embeddings' },
];

export const STUDIO_AVAILABLE_SKILLS: readonly string[] = [
  'course-explainer',
  'exercise-solver',
  'hint-tutor',
  'student-work-review',
  'quiz-generator',
  'summary',
  'document-transcriber',
  'query-rewriter',
  'independent-reviewer-v2',
  'crop-fidelity-review',
  'proof-review-v3',
  'context-compactor',
  'extract-action-intent',
  'create-task',
  'refine-task',
  'decompose-task',
  'create-session',
  'create-exam',
  'flashcard-generator',
  'revision-planner',
  'preference-extractor',
  'learning-evidence',
];

export const OPERATION_BLUEPRINTS: readonly OperationBlueprint[] = [
  // Stage 01: Understand
  {
    operationId: 'workspace.intent',
    stageId: 'understand',
    title: 'Action Detection',
    summary: 'Recognizes when you ask to create or edit tasks, sessions, exams, or flashcards.',
    defaultModel: 'local-deterministic',
    defaultFallbacks: ['gpt-4-1-mini'],
    defaultSkill: 'extract-action-intent',
    availableSkills: ['extract-action-intent'],
    defaultPrompt: 'Decide explicit action versus question, negation, or hypothetical. Extract requested operations with exact evidence spans. Never trigger actions from keywords alone.',
    estLatencyMs: 35,
    estMicroUsd: 0n,
    defaultMaxOutputTokens: 200,
    defaultReasoning: 'none',
  },
  {
    operationId: 'context.compact',
    stageId: 'understand',
    title: 'Long Chat Compaction',
    summary: 'Summarizes long chats to keep answers sharp, fast, and low-cost.',
    defaultModel: 'mistral-small-3-1',
    defaultFallbacks: ['gemini-2-5-flash'],
    defaultSkill: 'context-compactor',
    availableSkills: ['context-compactor'],
    defaultPrompt: 'Summarize only active relevant history while preserving source IDs, assumptions, unresolved issues, and verified status. Never upgrade unverified claims.',
    estLatencyMs: 260,
    estMicroUsd: 90n,
    defaultMaxOutputTokens: 500,
    defaultReasoning: 'none',
  },
  {
    operationId: 'memory.extract',
    stageId: 'understand',
    title: 'Study Preferences',
    summary: 'Remembers your preferred explanation style with instant privacy reset.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['mistral-small-3-1'],
    defaultSkill: 'preference-extractor',
    availableSkills: ['preference-extractor'],
    defaultPrompt: 'Extract explicit self-preference proposals with exact source span and scope. Reject third-party, quoted, hypothetical, or sensitive traits.',
    estLatencyMs: 180,
    estMicroUsd: 60n,
    defaultMaxOutputTokens: 250,
    defaultReasoning: 'none',
  },
  // Stage 02: Read & Search
  {
    operationId: 'retrieval.query',
    stageId: 'read',
    title: 'Course Evidence Search',
    summary: 'Searches your indexed PDFs and notes to pull exact citations.',
    defaultModel: 'local-deterministic',
    defaultFallbacks: ['nemotron-3-5-embed'],
    defaultSkill: 'query-rewriter',
    availableSkills: ['query-rewriter'],
    defaultPrompt: 'Produce bounded search queries retaining exact identifiers, math signs, constraints, and active subject scope without inventing sources.',
    estLatencyMs: 110,
    estMicroUsd: 0n,
    defaultMaxOutputTokens: 180,
    defaultReasoning: 'none',
  },
  {
    operationId: 'document.ocr',
    stageId: 'read',
    title: 'PDF & Diagram Reading',
    summary: 'Reads scanned equations, handwriting, tables, circuits, and graphs.',
    defaultModel: 'qwen4-35b-a3b',
    defaultFallbacks: ['gemini-2-5-flash'],
    defaultSkill: 'document-transcriber',
    availableSkills: ['document-transcriber'],
    defaultPrompt: 'Transcribe observed text, math, code, and geometry verbatim. Mark ambiguous symbols explicitly and never solve or silently alter the source.',
    estLatencyMs: 480,
    estMicroUsd: 210n,
    defaultMaxOutputTokens: 1200,
    defaultReasoning: 'low',
  },
  // Stage 03: Explain, Quiz, or Solve
  {
    operationId: 'study.explain',
    stageId: 'solve',
    title: 'Concept Explanations',
    summary: 'Explains theorems and chapters grounded in your own course notes.',
    defaultModel: 'gemini-2-5-flash',
    defaultFallbacks: ['qwen4-35b-a3b', 'mistral-small-3-1'],
    defaultSkill: 'course-explainer',
    availableSkills: ['course-explainer', 'summary'],
    defaultPrompt: 'Use the selected course notation, method, and exact cited evidence matched to the student level and language. Label any external supplement clearly.',
    estLatencyMs: 620,
    estMicroUsd: 180n,
    defaultMaxOutputTokens: 1400,
    defaultReasoning: 'low',
  },
  {
    operationId: 'study.hint',
    stageId: 'solve',
    title: 'Guided Hints',
    summary: 'Gives progressive next-step nudges without spoiling the full solution.',
    defaultModel: 'gemini-2-5-flash',
    defaultFallbacks: ['mistral-small-3-1'],
    defaultSkill: 'hint-tutor',
    availableSkills: ['hint-tutor', 'course-explainer'],
    defaultPrompt: 'Provide one clear next step rather than the full solution. Preserve the active mode and invite the student attempt before revealing the proof.',
    estLatencyMs: 420,
    estMicroUsd: 110n,
    defaultMaxOutputTokens: 500,
    defaultReasoning: 'low',
  },
  {
    operationId: 'study.summary',
    stageId: 'solve',
    title: 'Chapter Summaries',
    summary: 'Condenses chapters into key takeaways, conditions, and formula sheets.',
    defaultModel: 'gemini-2-5-flash',
    defaultFallbacks: ['mistral-small-3-1'],
    defaultSkill: 'summary',
    availableSkills: ['summary', 'course-explainer'],
    defaultPrompt: 'Cover requested concepts, hypotheses, and formulas from the selected source while preserving exact notation and flagging uncertain OCR.',
    estLatencyMs: 680,
    estMicroUsd: 200n,
    defaultMaxOutputTokens: 1600,
    defaultReasoning: 'low',
  },
  {
    operationId: 'study.quiz',
    stageId: 'solve',
    title: 'Practice Quizzes',
    summary: 'Creates exam-style recall questions with verified answer rubrics.',
    defaultModel: 'qwen4-35b-a3b',
    defaultFallbacks: ['gpt-4-1-mini'],
    defaultSkill: 'quiz-generator',
    availableSkills: ['quiz-generator'],
    defaultPrompt: 'Generate scoped questions matched to difficulty with a verified answer rubric and valid alternatives. Hide answers until requested in exam mode.',
    estLatencyMs: 740,
    estMicroUsd: 260n,
    defaultMaxOutputTokens: 1500,
    defaultReasoning: 'low',
  },
  {
    operationId: 'study.solve',
    stageId: 'solve',
    title: 'Checked STEM Solver',
    summary: 'Solves math, physics, and chemistry step-by-step with mandatory V2 verification.',
    defaultModel: 'qwen4-35b-a3b',
    defaultFallbacks: ['deepseek-v4-1-flash'],
    defaultSkill: 'exercise-solver',
    availableSkills: ['exercise-solver', 'course-explainer'],
    defaultPrompt: 'Identify every required part, domain, assumption, and unit. Derive ordered steps using source conventions and bounded checks; never self-certify accuracy.',
    estLatencyMs: 920,
    estMicroUsd: 450n,
    defaultMaxOutputTokens: 2400,
    defaultReasoning: 'medium',
    requiresV2: true,
  },
  {
    operationId: 'study.verify',
    stageId: 'solve',
    title: 'Check My Work',
    summary: 'Reviews your attempted solution line-by-line and pinpoints the earliest mistake.',
    defaultModel: 'qwen4-35b-a3b',
    defaultFallbacks: ['deepseek-v4-1-flash'],
    defaultSkill: 'student-work-review',
    availableSkills: ['student-work-review', 'exercise-solver'],
    defaultPrompt: 'Compare the student attempt against the original problem, pinpoint the earliest material error, accept valid alternative methods, and state checked scope.',
    estLatencyMs: 780,
    estMicroUsd: 340n,
    defaultMaxOutputTokens: 1600,
    defaultReasoning: 'medium',
    requiresV2: true,
  },
  // Stage 04: Independent Verification
  {
    operationId: 'verify.v2',
    stageId: 'verify',
    title: 'Independent V2 Check',
    summary: 'Verifies calculations and proof steps using a separate model family.',
    defaultModel: 'deepseek-v4-1-flash',
    defaultFallbacks: ['gpt-4-1-mini'],
    defaultSkill: 'independent-reviewer-v2',
    availableSkills: ['independent-reviewer-v2'],
    defaultPrompt: 'Independently audit the full draft against the original question, obligations, and cited evidence. Flag any uncovered part or earliest material error.',
    estLatencyMs: 540,
    estMicroUsd: 320n,
    defaultMaxOutputTokens: 700,
    defaultReasoning: 'medium',
  },
  {
    operationId: 'verify.visual_fidelity',
    stageId: 'verify',
    title: 'Visual Figure Check',
    summary: 'Confirms numbers and labels read from diagrams match the original image crop.',
    defaultModel: 'deepseek-v4-1-flash',
    defaultFallbacks: ['gemini-2-5-flash'],
    defaultSkill: 'crop-fidelity-review',
    availableSkills: ['crop-fidelity-review'],
    defaultPrompt: 'Compare the original image crop directly against the claimed transcription, axes, and topology. Preserve uncertain symbols without guessing.',
    estLatencyMs: 410,
    estMicroUsd: 180n,
    defaultMaxOutputTokens: 500,
    defaultReasoning: 'low',
  },
  {
    operationId: 'verify.v3',
    stageId: 'verify',
    title: 'Deep Proof Audit (V3)',
    summary: 'Escalates hard or disputed STEM proofs to a frontier verifier (Premium/Adaptive).',
    defaultModel: 'gemini-4-hydrogen',
    defaultFallbacks: ['deepseek-v4-1-flash'],
    defaultSkill: 'proof-review-v3',
    availableSkills: ['proof-review-v3'],
    defaultPrompt: 'Perform a targeted independent proof review on unresolved disputed steps without replacing V2 or over-claiming completeness beyond evidence.',
    estLatencyMs: 1450,
    estMicroUsd: 2400n,
    defaultMaxOutputTokens: 1200,
    defaultReasoning: 'high',
  },
  // Stage 05: Workspace Actions
  {
    operationId: 'workspace.create_task',
    stageId: 'actions',
    title: 'Create Tasks',
    summary: 'Drafts new study tasks for explicit one-click confirmation.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['local-deterministic'],
    defaultSkill: 'create-task',
    availableSkills: ['create-task'],
    defaultPrompt: 'Draft one concise verb-led academic title with explicit subject, due date, and priority. Mark missing required fields instead of fabricating dates.',
    estLatencyMs: 210,
    estMicroUsd: 55n,
    defaultMaxOutputTokens: 300,
    defaultReasoning: 'none',
  },
  {
    operationId: 'workspace.refine_task',
    stageId: 'actions',
    title: 'Refine Tasks',
    summary: 'Cleans up task titles and details without silent edits.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['local-deterministic'],
    defaultSkill: 'refine-task',
    availableSkills: ['refine-task'],
    defaultPrompt: 'Improve readability and remove conversational filler while preserving qualifiers, subject, due date, and priority. Show exact before/after diff.',
    estLatencyMs: 190,
    estMicroUsd: 50n,
    defaultMaxOutputTokens: 300,
    defaultReasoning: 'none',
  },
  {
    operationId: 'workspace.decompose_task',
    stageId: 'actions',
    title: 'Break Down Tasks',
    summary: 'Splits large assignments into small ordered subtasks.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['gemini-2-5-flash'],
    defaultSkill: 'decompose-task',
    availableSkills: ['decompose-task'],
    defaultPrompt: 'Propose small non-overlapping actionable subtasks in dependency order without inventing exercises or deadlines.',
    estLatencyMs: 290,
    estMicroUsd: 75n,
    defaultMaxOutputTokens: 450,
    defaultReasoning: 'none',
  },
  {
    operationId: 'workspace.create_session',
    stageId: 'actions',
    title: 'Schedule Sessions',
    summary: 'Proposes calendar revision blocks around your classes and exams.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['local-deterministic'],
    defaultSkill: 'create-session',
    availableSkills: ['create-session'],
    defaultPrompt: 'Extract subject, session kind, civil date, and duration. Ask when schedule or subject is missing; backend resolves time and checks conflicts.',
    estLatencyMs: 220,
    estMicroUsd: 60n,
    defaultMaxOutputTokens: 320,
    defaultReasoning: 'none',
  },
  {
    operationId: 'workspace.create_exam',
    stageId: 'actions',
    title: 'Add Exams',
    summary: 'Drafts exam entries with subject, date, coefficient, and allowed materials.',
    defaultModel: 'gpt-4-1-mini',
    defaultFallbacks: ['local-deterministic'],
    defaultSkill: 'create-exam',
    availableSkills: ['create-exam'],
    defaultPrompt: 'Extract requested exam events only when explicit; distinguish exam prep tasks from actual exams and leave unknown fields missing.',
    estLatencyMs: 210,
    estMicroUsd: 55n,
    defaultMaxOutputTokens: 320,
    defaultReasoning: 'none',
  },
  {
    operationId: 'workspace.create_flashcard',
    stageId: 'actions',
    title: 'Generate Flashcards',
    summary: 'Creates spaced-repetition flashcards with formulas from your notes.',
    defaultModel: 'gemini-2-5-flash',
    defaultFallbacks: ['gpt-4-1-mini'],
    defaultSkill: 'flashcard-generator',
    availableSkills: ['flashcard-generator'],
    defaultPrompt: 'Preserve user-supplied formulas verbatim or generate atomic cited Q/A pairs from authorized course notes without inventing theorems.',
    estLatencyMs: 410,
    estMicroUsd: 120n,
    defaultMaxOutputTokens: 700,
    defaultReasoning: 'low',
  },
  {
    operationId: 'workspace.revision_plan',
    stageId: 'actions',
    title: 'Revision Planner',
    summary: 'Builds an adaptive exam countdown plan from your calendar and tasks.',
    defaultModel: 'qwen4-35b-a3b',
    defaultFallbacks: ['gemini-2-5-flash'],
    defaultSkill: 'revision-planner',
    availableSkills: ['revision-planner'],
    defaultPrompt: 'Read fresh availability, deadlines, and subjects to propose a bounded revision plan with rationale and conflict checks. Never auto-write.',
    estLatencyMs: 640,
    estMicroUsd: 210n,
    defaultMaxOutputTokens: 1100,
    defaultReasoning: 'low',
  },
  {
    operationId: 'learning.observe',
    stageId: 'actions',
    title: 'Mastery Insights',
    summary: 'Tracks weak chapters from verified practice without permanent labels.',
    defaultModel: 'mistral-small-3-1',
    defaultFallbacks: ['local-deterministic'],
    defaultSkill: 'learning-evidence',
    availableSkills: ['learning-evidence'],
    defaultPrompt: 'Extract observable rubric evidence distinguishing unaided attempts from assisted work. Never infer grades or permanent ability labels.',
    estLatencyMs: 170,
    estMicroUsd: 45n,
    defaultMaxOutputTokens: 240,
    defaultReasoning: 'none',
  },
];

export const OPERATION_BLUEPRINT_MAP: ReadonlyMap<string, OperationBlueprint> = new Map(
  OPERATION_BLUEPRINTS.map(op => [op.operationId, op] as const),
);

/**
 * Computes clean per-layer and total estimated latency (ms) and per-question cost (BigInt micro-USD)
 * for any set of active operation IDs. Representative single-turn critical path uses the max
 * operation in each active stage so totals reflect realistic end-to-end turn latency.
 */
export function computeProfileLatencyAndCost(activeFeatureIds: ReadonlySet<string>): {
  readonly totalLatencyMs: number;
  readonly totalMicroUsd: bigint;
  readonly perStage: ReadonlyArray<{
    readonly stageId: StudioStageDef['id'];
    readonly stepNumber: number;
    readonly title: string;
    readonly latencyMs: number;
    readonly microUsd: bigint;
    readonly activeCount: number;
    readonly totalCount: number;
  }>;
} {
  const perStage = STUDIO_STAGES.map(stage => {
    const ops = OPERATION_BLUEPRINTS.filter(op => op.stageId === stage.id);
    const activeOps = ops.filter(op => activeFeatureIds.has(op.operationId));
    // Realistic turn executes up to 1 primary op per stage on the critical path (e.g. explain OR solve, plus V2 verify)
    const stageLatencyMs =
      activeOps.length === 0
        ? 0
        : stage.id === 'verify'
          ? activeOps.reduce((sum, op) => sum + op.estLatencyMs, 0)
          : Math.max(...activeOps.map(op => op.estLatencyMs));
    const stageMicroUsd =
      activeOps.length === 0
        ? 0n
        : stage.id === 'verify'
          ? activeOps.reduce((sum, op) => sum + op.estMicroUsd, 0n)
          : activeOps.reduce((max, op) => (op.estMicroUsd > max ? op.estMicroUsd : max), 0n);

    return {
      stageId: stage.id,
      stepNumber: stage.stepNumber,
      title: stage.title,
      latencyMs: stageLatencyMs,
      microUsd: stageMicroUsd,
      activeCount: activeOps.length,
      totalCount: ops.length,
    };
  });

  const totalLatencyMs = perStage.reduce((sum, s) => sum + s.latencyMs, 0);
  const totalMicroUsd = perStage.reduce((sum, s) => sum + s.microUsd, 0n);

  return { totalLatencyMs, totalMicroUsd, perStage };
}

export function formatLatencyMs(ms: number): string {
  if (ms <= 0) return '0ms';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2).replace(/0$/, '')}s`;
}

export function buildStudioV83ProfileView(args: {
  readonly profileId: AiProfileId;
  readonly nowIsoUtc: string;
  readonly graph?: PolicyFeatureGraph;
  readonly policyCurrent?: boolean;
  readonly emergencyStopped?: boolean;
  readonly allowPilotOnly?: boolean;
}): StudioProfileSummaryView {
  const graph = args.graph ?? buildDefaultV83FeatureGraph();
  const compiled = compileEffectivePolicy({
    graph,
    profileId: args.profileId,
    policyCurrent: args.policyCurrent ?? true,
    emergencyStopped: args.emergencyStopped ?? false,
    allowPilotOnly: args.allowPilotOnly ?? false,
  });

  const featureSwitches: StudioFeatureSwitchCard[] = Object.values(compiled.features).map((f) => ({
    featureId: f.featureId,
    effectiveStatus: f.effectiveStatus,
    switchDisabled: f.effectiveStatus !== 'available',
    reasonCode: f.reasonCode,
    blockingDependencies: f.blockingDependencies,
    label: f.featureId,
  }));

  const candidateModels: StudioCandidateModelCard[] = V83_CANDIDATE_MODEL_TEMPLATES.map((tpl) => {
    const gate = evaluateModelVerificationGate(tpl, args.nowIsoUtc, {
      allowPilotOnly: args.allowPilotOnly,
    });
    return {
      templateId: tpl.templateId,
      label: tpl.label,
      role: tpl.role,
      modelRevision: tpl.modelRevision,
      provider: tpl.provider,
      selectable: gate.selectable,
      qualification: tpl.qualification,
      blockingReasons: gate.reasons,
    };
  });

  const def = PROFILE_DEFINITIONS[args.profileId];
  return {
    profileId: args.profileId,
    label: def.label,
    description: def.description,
    availableFeatureCount: featureSwitches.filter((s) => s.effectiveStatus === 'available').length,
    disabledFeatureCount: featureSwitches.filter((s) => s.effectiveStatus !== 'available').length,
    featureSwitches,
    deciders: DECIDER_IDS.map((id) => DEFAULT_DECIDER_POLICIES[id]),
    candidateModels,
  };
}

export function buildAllStudioV83ProfileViews(nowIsoUtc: string): readonly StudioProfileSummaryView[] {
  return AI_PROFILE_IDS.map((profileId) => buildStudioV83ProfileView({ profileId, nowIsoUtc }));
}

export { AI_PROFILE_IDS, PROFILE_DEFINITIONS, type AiProfileId, type BillablePlanLeaf };

export function formatMicroUsdBigInt(microUsd: bigint): string {
  const neg = microUsd < 0n;
  const abs = neg ? -microUsd : microUsd;
  const dollars = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0');
  return `${neg ? '-' : ''}$${dollars.toString()}.${frac}`;
}

export const DEFAULT_STUDIO_PREVIEW_LEAVES: readonly BillablePlanLeaf[] = Object.freeze([
  {
    leafId: 'leaf.solver.affordable_qwen',
    stageKind: 'solver',
    microUsd: 450n,
    activeWhenAllFlags: ['study.solve'],
  },
  {
    leafId: 'leaf.critic.independent_v2',
    stageKind: 'critic_v2',
    microUsd: 320n,
    activeWhenAllFlags: ['verify.v2'],
  },
  {
    leafId: 'leaf.ocr.multimodal_page',
    stageKind: 'visual_crop',
    microUsd: 210n,
    activeWhenAllFlags: ['document.ocr'],
  },
  {
    leafId: 'leaf.verify.visual_fidelity',
    stageKind: 'visual_crop',
    microUsd: 180n,
    activeWhenAllFlags: ['verify.visual_fidelity'],
  },
  {
    leafId: 'leaf.verify.v3_proof_review',
    stageKind: 'v3',
    microUsd: 2400n,
    activeWhenAllFlags: ['verify.v3'],
  },
  {
    leafId: 'leaf.context.compact',
    stageKind: 'rerank',
    microUsd: 90n,
    activeWhenAllFlags: ['context.compact'],
  },
]);

export function buildStudioProfilePlanFlags(
  view: StudioProfileSummaryView,
): Readonly<Record<string, boolean>> {
  const flags: Record<string, boolean> = {};
  for (const sw of view.featureSwitches) {
    flags[sw.featureId] = sw.effectiveStatus === 'available';
  }
  return flags;
}

export function buildSimulatedQualifiedV83Graph(): PolicyFeatureGraph {
  const base = buildDefaultV83FeatureGraph();
  const out: Record<string, PolicyFeatureGraph[string]> = {};
  for (const [id, node] of Object.entries(base)) {
    out[id] =
      node.implementationStatus === 'implemented'
        ? { ...node, qualification: 'qualified' }
        : node;
  }
  return out;
}

export function previewStudioPlanCostDiff(
  leaves: readonly BillablePlanLeaf[],
  baselineFlags: Readonly<Record<string, boolean>>,
  candidateFlags: Readonly<Record<string, boolean>>,
  fundingFeeBps: 550 | 800 = 550,
): {
  readonly diff: CompletePlanDiffResult;
  readonly baselineFunding: ReturnType<typeof computeProviderFundingBreakdown>;
  readonly candidateFunding: ReturnType<typeof computeProviderFundingBreakdown>;
} {
  const diff = computeCompletePlanDiff(leaves, baselineFlags, candidateFlags);
  return {
    diff,
    baselineFunding: computeProviderFundingBreakdown(diff.baselineMicroUsd, fundingFeeBps),
    candidateFunding: computeProviderFundingBreakdown(diff.candidateMicroUsd, fundingFeeBps),
  };
}
