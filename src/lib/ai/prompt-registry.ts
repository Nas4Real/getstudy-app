import { createHash } from 'node:crypto';
import {
  DEFAULT_DECIDER_POLICIES,
  type AiProfileId,
  type DeciderId,
  type DeciderPolicy,
} from './policy-compiler.ts';

/**
 * GetStudy AI V8.3 — Versioned 22-Operation Pre-Prompt / Skill Registry &
 * Immutable Config-Digest Approval Binding (Sprint 4 T4.2 / T4.7 — F05, F45, F46, F65, F67).
 *
 * Registers all 22 V8.3 §04.3 operations with:
 *   - Immutable UTF-8 SHA-256 `promptDigest` bound to template + schemaVersion + allowedTools
 *   - Preserved `course_explainer_v1` built-in skill mapping on `study.explain`
 *   - Fail-closed default `qualification.approved === false` until evaluated
 *   - Canonical full-config SHA-256 binding (`computeStudioConfigDigest`) so ANY prompt,
 *     skill, schema, model, limit, decider, or embedding edit invalidates prior evaluation
 *     approvals (`S01–S19`).
 */

export const V83_OPERATION_IDS = [
  'workspace.intent',
  'workspace.create_task',
  'workspace.refine_task',
  'workspace.decompose_task',
  'workspace.create_session',
  'workspace.create_exam',
  'workspace.create_flashcard',
  'workspace.revision_plan',
  'study.quiz',
  'study.explain',
  'study.hint',
  'study.solve',
  'study.verify',
  'study.summary',
  'document.ocr',
  'retrieval.query',
  'verify.v2',
  'verify.visual_fidelity',
  'verify.v3',
  'context.compact',
  'memory.extract',
  'learning.observe',
] as const;

export type V83OperationId = (typeof V83_OPERATION_IDS)[number];

export interface OperationLimits {
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxImages: number;
  readonly timeoutMs: number;
}

export interface OperationQualification {
  readonly approved: boolean;
  readonly status: 'pending' | 'pilot_only' | 'qualified' | 'revoked';
  readonly evaluatedConfigDigest: string | null;
  readonly dataset: string | null;
}

export interface PrePromptOperationSpec {
  readonly operationId: V83OperationId;
  readonly skillId: string;
  readonly version: string;
  readonly schemaVersion: string;
  readonly systemPromptTemplate: string;
  readonly promptDigest: string;
  readonly allowedContext: readonly string[];
  readonly allowedTools: readonly string[];
  readonly limits: OperationLimits;
  readonly supported: boolean;
  readonly requiresIndependentV2: boolean;
  readonly qualification: OperationQualification;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Deterministic RFC 8259 sorted-key JSON serialization (matching V8.3 `control_replay_v83.py` `digest(o)`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${entries.join(',')}}`;
}

export function computePromptDigest(spec: {
  readonly operationId: string;
  readonly skillId: string;
  readonly version: string;
  readonly schemaVersion: string;
  readonly systemPromptTemplate: string;
  readonly allowedContext: readonly string[];
  readonly allowedTools: readonly string[];
}): string {
  return sha256Hex(
    canonicalJson({
      operationId: spec.operationId,
      skillId: spec.skillId,
      version: spec.version,
      schemaVersion: spec.schemaVersion,
      systemPromptTemplate: spec.systemPromptTemplate,
      allowedContext: [...spec.allowedContext].sort(),
      allowedTools: [...spec.allowedTools].sort(),
    }),
  );
}

/**
 * Computes the canonical SHA-256 digest over ANY Studio draft configuration object
 * (operations, prompt digests, skills, schemas, endpoints, limits, deciders, profiles, embeddings).
 * Any mutation to ANY bound field automatically produces a new digest and invalidates prior approvals.
 */
export function computeStudioConfigDigest(config: unknown): string {
  return sha256Hex(canonicalJson(config));
}

function makeOp(
  operationId: V83OperationId,
  skillId: string,
  schemaVersion: string,
  systemPromptTemplate: string,
  allowedContext: readonly string[],
  allowedTools: readonly string[],
  limits: OperationLimits,
  options: { readonly supported?: boolean; readonly requiresIndependentV2?: boolean } = {},
): PrePromptOperationSpec {
  const version = 'v8.3.0';
  const promptDigest = computePromptDigest({
    operationId,
    skillId,
    version,
    schemaVersion,
    systemPromptTemplate,
    allowedContext,
    allowedTools,
  });
  return Object.freeze({
    operationId,
    skillId,
    version,
    schemaVersion,
    systemPromptTemplate,
    promptDigest,
    allowedContext: Object.freeze([...allowedContext]),
    allowedTools: Object.freeze([...allowedTools]),
    limits: Object.freeze({ ...limits }),
    supported: options.supported ?? true,
    requiresIndependentV2: options.requiresIndependentV2 ?? false,
    qualification: Object.freeze({
      approved: false,
      status: 'pending' as const,
      evaluatedConfigDigest: null,
      dataset: null,
    }),
  });
}

export const V83_PREPROMPT_REGISTRY: Readonly<Record<V83OperationId, PrePromptOperationSpec>> = Object.freeze({
  'workspace.intent': makeOp(
    'workspace.intent',
    'workspace_intent_v1',
    'workspace-intent@1',
    'Classify explicit student workspace commands strictly into supported action intents or unresolved_intent. Never execute writes directly or infer missing dates/subjects.',
    ['user_message', 'subject_list', 'timezone'],
    [],
    { maxInputTokens: 1200, maxOutputTokens: 256, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.create_task': makeOp(
    'workspace.create_task',
    'workspace_create_task_v1',
    'task-proposal@1',
    'Draft a confirm-before-write task proposal with explicit dueDate, subjectId provenance, and priority. Mark missing required fields explicitly instead of guessing.',
    ['user_message', 'subject_list', 'today_date'],
    ['propose_create_task'],
    { maxInputTokens: 1600, maxOutputTokens: 320, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.refine_task': makeOp(
    'workspace.refine_task',
    'workspace_refine_task_v1',
    'refine-task-proposal@1',
    'Draft a confirm-before-write refinement to an existing student task (title, dueDate, priority, description) while preserving targetTaskId and explicit field provenance.',
    ['user_message', 'target_task', 'subject_list', 'today_date'],
    ['propose_refine_task'],
    { maxInputTokens: 2000, maxOutputTokens: 400, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.decompose_task': makeOp(
    'workspace.decompose_task',
    'workspace_decompose_task_v1',
    'decompose-task-proposal@1',
    'Decompose a student task into bounded concrete child tasks, each with an explicit valid dueDate <= parent dueDate and zero silently dropped subtasks.',
    ['user_message', 'target_task', 'subject_list', 'today_date'],
    ['propose_decompose_task'],
    { maxInputTokens: 2400, maxOutputTokens: 600, maxImages: 0, timeoutMs: 10000 },
  ),
  'workspace.create_session': makeOp(
    'workspace.create_session',
    'workspace_create_session_v1',
    'session-proposal@1',
    'Draft a confirm-before-write study session proposal with explicit subjectId, local civil wall-clock bounds, and DST-safe IANA timezone.',
    ['user_message', 'subject_list', 'calendar_summary', 'today_date', 'timezone'],
    ['propose_create_session'],
    { maxInputTokens: 1800, maxOutputTokens: 320, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.create_exam': makeOp(
    'workspace.create_exam',
    'workspace_create_exam_v1',
    'exam-proposal@1',
    'Draft a confirm-before-write exam event proposal (`kind: exam`) with explicit subjectId, start/end timestamps, optional room, and DST-safe timezone.',
    ['user_message', 'subject_list', 'calendar_summary', 'today_date', 'timezone'],
    ['propose_create_exam'],
    { maxInputTokens: 1800, maxOutputTokens: 320, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.create_flashcard': makeOp(
    'workspace.create_flashcard',
    'workspace_create_flashcard_v1',
    'flashcard-proposal@1',
    'Draft a confirm-before-write flashcard proposal preserving verbatim formulas, code separators (|, ::, ->, =>, //), and optional subject/chapter metadata.',
    ['user_message', 'subject_list', 'authorized_course_evidence'],
    ['propose_create_flashcard'],
    { maxInputTokens: 2400, maxOutputTokens: 480, maxImages: 0, timeoutMs: 8000 },
  ),
  'workspace.revision_plan': makeOp(
    'workspace.revision_plan',
    'workspace_revision_plan_v1',
    'revision-plan@1',
    'Draft a multi-session study revision schedule strictly grounded in upcoming exams and real calendar availability (disabled until Sprint 8 qualification).',
    ['user_message', 'subject_list', 'calendar_summary', 'tasks_summary', 'today_date'],
    [],
    { maxInputTokens: 4000, maxOutputTokens: 1200, maxImages: 0, timeoutMs: 15000 },
    { supported: false },
  ),
  'study.quiz': makeOp(
    'study.quiz',
    'study_quiz_v1',
    'study-quiz@1',
    'Generate course-grounded diagnostic quiz questions strictly derived from authorized passages with exact page citations and verifiable answer keys.',
    ['user_message', 'authorized_course_evidence', 'student_preferences'],
    [],
    { maxInputTokens: 6000, maxOutputTokens: 1500, maxImages: 2, timeoutMs: 20000 },
  ),
  'study.explain': makeOp(
    'study.explain',
    'course_explainer_v1',
    'tutor-answer@1',
    'Explain course concepts faithfully using authorized course passages and verbatim citations. Separate source facts from general context and abstain when evidence is insufficient.',
    ['user_message', 'authorized_course_evidence', 'student_preferences'],
    [],
    { maxInputTokens: 6000, maxOutputTokens: 1200, maxImages: 2, timeoutMs: 20000 },
  ),
  'study.hint': makeOp(
    'study.hint',
    'study_hint_v1',
    'study-hint@1',
    'Provide a scaffolded pedagogical hint for the student exercise without revealing the full final answer unless explicitly requested, grounded in authorized course evidence.',
    ['user_message', 'authorized_course_evidence', 'student_preferences'],
    [],
    { maxInputTokens: 5000, maxOutputTokens: 800, maxImages: 2, timeoutMs: 15000 },
  ),
  'study.solve': makeOp(
    'study.solve',
    'scientific_solver_v1',
    'scientific-solution@1',
    'Solve STEM exercises step-by-step directly from upright original page crops and authorized passages. State every assumption, domain condition, and unit explicitly; never fabricate unread values.',
    ['user_message', 'authorized_course_evidence', 'original_upright_crops', 'student_preferences'],
    ['v1_numeric_check'],
    { maxInputTokens: 16000, maxOutputTokens: 8000, maxImages: 4, timeoutMs: 60000 },
    { requiresIndependentV2: true },
  ),
  'study.verify': makeOp(
    'study.verify',
    'student_work_verifier_v1',
    'student-work-audit@1',
    'Audit a student attempt step-by-step against the authorized problem statement and upright original crops, pinpointing the earliest material error without overlooking domain or sign mistakes.',
    ['user_message', 'student_attempt', 'authorized_course_evidence', 'original_upright_crops'],
    ['v1_numeric_check'],
    { maxInputTokens: 16000, maxOutputTokens: 6000, maxImages: 4, timeoutMs: 45000 },
    { requiresIndependentV2: true },
  ),
  'study.summary': makeOp(
    'study.summary',
    'study_summary_v1',
    'study-summary@1',
    'Produce a structured, concise revision sheet grounded exclusively in authorized chapter passages with exact page citations and preserved mathematical notation.',
    ['user_message', 'authorized_course_evidence', 'student_preferences'],
    [],
    { maxInputTokens: 10000, maxOutputTokens: 2000, maxImages: 2, timeoutMs: 25000 },
  ),
  'document.ocr': makeOp(
    'document.ocr',
    'vision_page_indexer_v1',
    'vision-page-index@1',
    'Extract a concise non-authoritative retrieval index (headings, exercise numbers, key equations, figure labels) from an upright scanned/handwritten page image strictly for page location.',
    ['original_upright_crops'],
    [],
    { maxInputTokens: 4000, maxOutputTokens: 600, maxImages: 1, timeoutMs: 20000 },
  ),
  'retrieval.query': makeOp(
    'retrieval.query',
    'retrieval_query_v1',
    'retrieval-query@1',
    'Rewrite ambiguous non-identifier study questions into bounded French/English search terms without altering explicit exercise, theorem, or page identifiers.',
    ['user_message', 'scope_metadata'],
    [],
    { maxInputTokens: 1000, maxOutputTokens: 200, maxImages: 0, timeoutMs: 6000 },
  ),
  'verify.v2': makeOp(
    'verify.v2',
    'independent_critic_v2',
    'critic-report@1',
    'Independently audit the untrusted solver draft inside <untrusted_solver_draft> against authorized evidence and upright original crops. Output strict JSON findings per required obligation; treat minor errors as failures.',
    ['user_message', 'authorized_course_evidence', 'original_upright_crops', 'framed_untrusted_solver_draft', 'required_obligations', 'v1_receipts'],
    [],
    { maxInputTokens: 24000, maxOutputTokens: 5000, maxImages: 4, timeoutMs: 60000 },
  ),
  'verify.visual_fidelity': makeOp(
    'verify.visual_fidelity',
    'visual_fidelity_critic_v1',
    'critic-report@1',
    'Verify every diagram reading, axis value, circuit label, sign, and handwritten formula in <untrusted_solver_draft> directly against the upright original page crop.',
    ['user_message', 'original_upright_crops', 'framed_untrusted_solver_draft', 'required_obligations'],
    [],
    { maxInputTokens: 16000, maxOutputTokens: 3500, maxImages: 4, timeoutMs: 45000 },
  ),
  'verify.v3': makeOp(
    'verify.v3',
    'frontier_proof_reviewer_v3',
    'critic-report@1',
    'Perform deep additive frontier mathematical proof audit on high-risk derivations after V2, verifying quantifiers, boundary cases, convergence, and alternative valid methods.',
    ['user_message', 'authorized_course_evidence', 'original_upright_crops', 'framed_untrusted_solver_draft', 'required_obligations', 'v2_receipts'],
    [],
    { maxInputTokens: 32000, maxOutputTokens: 6000, maxImages: 4, timeoutMs: 90000 },
  ),
  'context.compact': makeOp(
    'context.compact',
    'session_compactor_v1',
    'session-compact@1',
    'Compact older solved exercise turns into a bounded factual state digest while preserving exact open assumptions, equations, and citation anchors without inventing facts.',
    ['session_history_turns'],
    [],
    { maxInputTokens: 12000, maxOutputTokens: 1000, maxImages: 0, timeoutMs: 15000 },
  ),
  'memory.extract': makeOp(
    'memory.extract',
    'memory_extractor_v1',
    'memory-candidate@1',
    'Extract only explicit, student-stated durable study preferences with strict scope and temporal bounds (disabled by default until Sprint 7/8 qualification).',
    ['user_message', 'timezone'],
    [],
    { maxInputTokens: 2000, maxOutputTokens: 400, maxImages: 0, timeoutMs: 10000 },
    { supported: false },
  ),
  'learning.observe': makeOp(
    'learning.observe',
    'learning_observer_v1',
    'learning-observation@1',
    'Summarize explicit verified error patterns for mastery tracking without inferring sensitive traits (disabled by default until Sprint 8/9 qualification).',
    ['verified_attempt_summary'],
    [],
    { maxInputTokens: 3000, maxOutputTokens: 500, maxImages: 0, timeoutMs: 10000 },
    { supported: false },
  ),
});

export function getPrePromptOperation(operationId: string): PrePromptOperationSpec | null {
  if (!Object.prototype.hasOwnProperty.call(V83_PREPROMPT_REGISTRY, operationId)) {
    return null;
  }
  return V83_PREPROMPT_REGISTRY[operationId as V83OperationId];
}

export interface StudioOperationRuntimeBinding {
  readonly operationId: V83OperationId;
  readonly endpointId: string | null;
  readonly backupEndpointId: string | null;
  readonly skillId: string;
  readonly promptVersion: string;
  readonly promptDigest: string;
  readonly schemaVersion: string;
  readonly allowedContext: readonly string[];
  readonly allowedTools: readonly string[];
  readonly reasoningEffort: 'none' | 'low' | 'medium' | 'high';
  readonly limits: OperationLimits;
  readonly fallbackMode: 'excerpts_only' | 'backup_then_excerpts' | 'deny';
}

export interface StudioV83ConfigDraft {
  readonly schemaVersion: 'ai-studio-v83-draft-v1';
  readonly activeProfile: AiProfileId;
  readonly embeddingSpaceId: 'e5-small-v1' | 'nemotron-3.5-embed-1b-v1';
  readonly deciders: Readonly<Record<DeciderId, DeciderPolicy>>;
  readonly operations: Readonly<Record<V83OperationId, StudioOperationRuntimeBinding>>;
  readonly profileOverrides?: Readonly<
    Partial<Record<AiProfileId, Readonly<Partial<Record<V83OperationId, Partial<StudioOperationRuntimeBinding>>>>>>
  >;
  readonly budgetEnvelopeMicroUsd: number;
}

export function createDefaultStudioV83Draft(profile: AiProfileId = 'lean'): StudioV83ConfigDraft {
  const operations = {} as Record<V83OperationId, StudioOperationRuntimeBinding>;
  for (const opId of V83_OPERATION_IDS) {
    const spec = V83_PREPROMPT_REGISTRY[opId];
    operations[opId] = {
      operationId: opId,
      endpointId: null,
      backupEndpointId: null,
      skillId: spec.skillId,
      promptVersion: spec.version,
      promptDigest: spec.promptDigest,
      schemaVersion: spec.schemaVersion,
      allowedContext: [...spec.allowedContext],
      allowedTools: [...spec.allowedTools],
      reasoningEffort: profile === 'lean' ? 'none' : 'low',
      limits: { ...spec.limits },
      fallbackMode: 'excerpts_only',
    };
  }
  return {
    schemaVersion: 'ai-studio-v83-draft-v1',
    activeProfile: profile,
    embeddingSpaceId: 'e5-small-v1',
    deciders: { ...DEFAULT_DECIDER_POLICIES },
    operations,
    budgetEnvelopeMicroUsd: 3000,
  };
}

/**
 * Studio Immutable Draft & Approval Release Gate (V8.3 `control_replay_v83.py` S01–S19):
 * Enforces owner + AAL2 + distinct four-eyes approval + exact config SHA-256 binding
 * + endpoint approval/exactness + whole-graph dependency validity + CAS revision match
 * + protected-prompt lock + live allow state.
 */
export interface StudioPublishGateInput {
  readonly draft: Record<string, unknown>;
  readonly evaluation: {
    readonly configDigest: string;
    readonly dataset: string;
    readonly hardPass: boolean;
    readonly qualificationCurrent: boolean;
  };
  readonly expectedActiveRevision: number;
  readonly activeRevision: number;
  readonly actorRole: string;
  readonly aal2: boolean;
  readonly distinctApproval: boolean;
  readonly endpointApproved: boolean;
  readonly endpointExact: boolean;
  readonly dependenciesValid: boolean;
  readonly liveAllowed: boolean;
  readonly approvedContract: boolean;
  readonly promptEditsProtected: boolean;
  readonly dryRun: boolean;
}

export interface StudioPublishGateResult {
  readonly decision: 'publish' | 'preview' | 'deny';
  readonly computedConfigDigest: string;
  readonly reasons: readonly string[];
}

export function evaluateStudioPublishGate(input: StudioPublishGateInput): StudioPublishGateResult {
  const computedConfigDigest = computeStudioConfigDigest(input.draft);
  const reasons: string[] = [];

  if (input.actorRole !== 'owner') reasons.push('owner_role_required');
  if (!input.aal2) reasons.push('aal2_step_up_required');
  if (!input.distinctApproval) reasons.push('distinct_four_eyes_approval_required');
  if (!input.approvedContract) reasons.push('unapproved_contract');
  if (!input.liveAllowed) reasons.push('live_policy_denied');
  if (!input.endpointApproved) reasons.push('endpoint_not_approved');
  if (!input.endpointExact) reasons.push('endpoint_revision_not_exact');
  if (!input.dependenciesValid) reasons.push('policy_dependencies_invalid');
  if (input.promptEditsProtected) reasons.push('protected_prompt_modification_forbidden');
  if (input.activeRevision !== input.expectedActiveRevision) reasons.push('cas_active_revision_conflict');
  if (!input.evaluation.hardPass) reasons.push('evaluation_hard_pass_required');
  if (!input.evaluation.qualificationCurrent) reasons.push('evaluation_qualification_stale');
  if (input.evaluation.configDigest !== computedConfigDigest) reasons.push('config_digest_mismatch');

  if (reasons.length > 0) {
    return { decision: 'deny', computedConfigDigest, reasons };
  }
  return {
    decision: input.dryRun ? 'preview' : 'publish',
    computedConfigDigest,
    reasons: [],
  };
}

export interface StudioRollbackGateInput {
  readonly actorRole: string;
  readonly aal2: boolean;
  readonly expectedActiveRevision: number;
  readonly activeRevision: number;
  readonly targetEndpointsStillApproved: boolean;
  readonly targetDependenciesValid: boolean;
  readonly liveEmergencyDeniesPreserved: boolean;
}

export function evaluateStudioRollbackGate(
  input: StudioRollbackGateInput,
): { readonly decision: 'rollback' | 'deny'; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (input.actorRole !== 'owner') reasons.push('owner_role_required');
  if (!input.aal2) reasons.push('aal2_step_up_required');
  if (input.activeRevision !== input.expectedActiveRevision) reasons.push('cas_active_revision_conflict');
  if (!input.targetEndpointsStillApproved) reasons.push('target_endpoint_no_longer_approved');
  if (!input.targetDependenciesValid) reasons.push('target_dependencies_invalid');
  if (!input.liveEmergencyDeniesPreserved) reasons.push('live_emergency_denies_must_be_preserved');
  return { decision: reasons.length === 0 ? 'rollback' : 'deny', reasons };
}
