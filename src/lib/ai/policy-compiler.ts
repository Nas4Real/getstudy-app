/**
 * GetStudy AI V8.3 — Deny-Only Effective-Policy Compiler, 5 Profiles & 13 Deciders
 * (Sprint 4 T4.1 / T4.7 — F03, F65, F66).
 *
 * Pure zero-I/O deep module enforcing:
 *   1. Whole-graph config-time validation (C10): rejects unknown references,
 *      schema violations, empty oneOf groups, and cycles ANYWHERE in the graph
 *      including inactive `one_of` branches.
 *   2. Runtime deny-only intersection (C03 + §28.3):
 *        global ∩ profile ∩ account/cohort ∩ entitlement ∩ live_stop ∩ transitive_dependency_closure
 *      with deterministic reason codes and zero silent downgrades (disabling
 *      `verify.v2` disables every dependent checked route).
 *   3. Typed definitions for all 5 V8.3 AI Profiles (`lean`, `affordable`,
 *      `premium`, `adaptive`, `custom`) and all 13 intelligent deciders.
 */

export const AI_PROFILE_IDS = ['lean', 'affordable', 'premium', 'adaptive', 'custom'] as const;
export type AiProfileId = (typeof AI_PROFILE_IDS)[number];

// Server-owned invariants (#25, X-888941900a): callers cannot strip verify.v2 from mandatory-V2
// checked scientific operations or mark deferred/unsupported operations as implemented.
const SERVER_MANDATORY_V2_OPERATIONS = new Set<string>(['study.solve', 'study.verify']);
const SERVER_UNSUPPORTED_OPERATIONS = new Set<string>([
  'workspace.revision_plan',
  'memory.extract',
  'learning.observe',
]);

export const DECIDER_IDS = [
  'intent',
  'scope',
  'difficulty_risk',
  'skill',
  'model',
  'read_extract',
  'retrieve',
  'rerank_recover',
  'verify',
  'repair',
  'memory_extract_use',
  'tools',
  'long_job',
] as const;
export type DeciderId = (typeof DECIDER_IDS)[number];

export type DeciderMode = 'deterministic_first' | 'model_assisted' | 'disabled';

export interface DeciderPolicy {
  readonly deciderId: DeciderId;
  readonly enabled: boolean;
  readonly mode: DeciderMode;
  readonly threshold: number; // 0..1 calibrated confidence/risk cutoff
  readonly maxEscalations: number; // bounded integer >= 0
}

export interface ProfilePolicyDefinition {
  readonly profileId: AiProfileId;
  readonly label: string;
  readonly description: string;
  readonly allowExternalInference: boolean;
  readonly allowVisionSolver: boolean;
  readonly allowIndependentV2Critic: boolean;
  readonly allowV3ProofReview: boolean;
  readonly allowVisualEmbeddings: boolean;
  readonly maxRepairs: 0 | 1;
  readonly defaultReasoningEffort: 'none' | 'low' | 'medium' | 'high';
  readonly allowedFeatures: readonly string[];
}

export const DEFAULT_DECIDER_POLICIES: Readonly<Record<DeciderId, DeciderPolicy>> = Object.freeze({
  intent: { deciderId: 'intent', enabled: true, mode: 'deterministic_first', threshold: 0.85, maxEscalations: 1 },
  scope: { deciderId: 'scope', enabled: true, mode: 'deterministic_first', threshold: 0.8, maxEscalations: 0 },
  difficulty_risk: { deciderId: 'difficulty_risk', enabled: true, mode: 'deterministic_first', threshold: 0.7, maxEscalations: 1 },
  skill: { deciderId: 'skill', enabled: true, mode: 'deterministic_first', threshold: 0.85, maxEscalations: 0 },
  model: { deciderId: 'model', enabled: true, mode: 'deterministic_first', threshold: 0.75, maxEscalations: 1 },
  read_extract: { deciderId: 'read_extract', enabled: true, mode: 'deterministic_first', threshold: 0.9, maxEscalations: 1 },
  retrieve: { deciderId: 'retrieve', enabled: true, mode: 'deterministic_first', threshold: 0.82, maxEscalations: 1 },
  rerank_recover: { deciderId: 'rerank_recover', enabled: true, mode: 'deterministic_first', threshold: 0.75, maxEscalations: 1 },
  verify: { deciderId: 'verify', enabled: true, mode: 'deterministic_first', threshold: 0.95, maxEscalations: 1 },
  repair: { deciderId: 'repair', enabled: true, mode: 'deterministic_first', threshold: 0.9, maxEscalations: 1 },
  memory_extract_use: { deciderId: 'memory_extract_use', enabled: false, mode: 'disabled', threshold: 0.95, maxEscalations: 0 },
  tools: { deciderId: 'tools', enabled: true, mode: 'deterministic_first', threshold: 0.9, maxEscalations: 0 },
  long_job: { deciderId: 'long_job', enabled: true, mode: 'deterministic_first', threshold: 0.8, maxEscalations: 0 },
});

export const PROFILE_DEFINITIONS: Readonly<Record<AiProfileId, ProfilePolicyDefinition>> = Object.freeze({
  lean: {
    profileId: 'lean',
    label: 'Lean (Local-First)',
    description: 'Zero external paid inference; deterministic retrieval, narrow workspace grammar, and verified excerpts only.',
    allowExternalInference: false,
    allowVisionSolver: false,
    allowIndependentV2Critic: false,
    allowV3ProofReview: false,
    allowVisualEmbeddings: false,
    maxRepairs: 0,
    defaultReasoningEffort: 'none',
    allowedFeatures: [
      'retrieval.query',
      'workspace.intent',
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'study.explain',
    ],
  },
  affordable: {
    profileId: 'affordable',
    label: 'Affordable AI',
    description: 'Phase 0B verified multimodal solver (Qwen4 35B) + independent V2/visual critic (DeepSeek V4.1 Flash); repair=0 default.',
    allowExternalInference: true,
    allowVisionSolver: true,
    allowIndependentV2Critic: true,
    allowV3ProofReview: false,
    allowVisualEmbeddings: false,
    maxRepairs: 0,
    defaultReasoningEffort: 'low',
    allowedFeatures: [
      'retrieval.query',
      'document.ocr',
      'workspace.intent',
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'study.explain',
      'study.hint',
      'study.solve',
      'study.verify',
      'study.summary',
      'study.quiz',
      'verify.v2',
      'verify.visual_fidelity',
      'context.compact',
    ],
  },
  premium: {
    profileId: 'premium',
    label: 'Premium AI',
    description: 'Adds bounded 1-shot repair+recheck, selective V3 frontier escalation (Gemini 4 Hydrogen), and visual embeddings.',
    allowExternalInference: true,
    allowVisionSolver: true,
    allowIndependentV2Critic: true,
    allowV3ProofReview: true,
    allowVisualEmbeddings: true,
    maxRepairs: 1,
    defaultReasoningEffort: 'medium',
    allowedFeatures: [
      'retrieval.query',
      'document.ocr',
      'workspace.intent',
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'study.explain',
      'study.hint',
      'study.solve',
      'study.verify',
      'study.summary',
      'study.quiz',
      'verify.v2',
      'verify.visual_fidelity',
      'verify.v3',
      'context.compact',
      'memory.extract',
      'learning.observe',
    ],
  },
  adaptive: {
    profileId: 'adaptive',
    label: 'Adaptive AI',
    description: 'Difficulty/risk decider routes routine queries through Affordable and escalates hard proofs to Premium within caps.',
    allowExternalInference: true,
    allowVisionSolver: true,
    allowIndependentV2Critic: true,
    allowV3ProofReview: true,
    allowVisualEmbeddings: true,
    maxRepairs: 1,
    defaultReasoningEffort: 'low',
    allowedFeatures: [
      'retrieval.query',
      'document.ocr',
      'workspace.intent',
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'study.explain',
      'study.hint',
      'study.solve',
      'study.verify',
      'study.summary',
      'study.quiz',
      'verify.v2',
      'verify.visual_fidelity',
      'verify.v3',
      'context.compact',
      'memory.extract',
      'learning.observe',
    ],
  },
  custom: {
    profileId: 'custom',
    label: 'Custom Studio Profile',
    description: 'Admin-authored profile strictly bounded by deny-only policy intersection and independent V2 invariant locks.',
    allowExternalInference: true,
    allowVisionSolver: true,
    allowIndependentV2Critic: true,
    allowV3ProofReview: true,
    allowVisualEmbeddings: true,
    maxRepairs: 1,
    defaultReasoningEffort: 'low',
    allowedFeatures: [
      'retrieval.query',
      'document.ocr',
      'workspace.intent',
      'workspace.create_task',
      'workspace.refine_task',
      'workspace.decompose_task',
      'workspace.create_session',
      'workspace.create_exam',
      'workspace.create_flashcard',
      'workspace.revision_plan',
      'study.explain',
      'study.hint',
      'study.solve',
      'study.verify',
      'study.summary',
      'study.quiz',
      'verify.v2',
      'verify.visual_fidelity',
      'verify.v3',
      'context.compact',
      'memory.extract',
      'learning.observe',
    ],
  },
});

export type FeatureConfigState = 'off' | 'conditional' | 'available';
export type FeatureImplementationStatus = 'unimplemented' | 'implemented';
export type FeatureQualificationStatus = 'unqualified' | 'pilot_only' | 'qualified';

export type PolicyReasonCode =
  | 'available'
  | 'blocked_dependency'
  | 'unqualified'
  | 'unimplemented'
  | 'not_entitled'
  | 'budget_blocked'
  | 'emergency_stopped'
  | 'stale_policy'
  | 'disabled_by_scope'
  | 'invalid_limits';

export interface PolicyFeatureDependencies {
  readonly allOf?: readonly string[];
  readonly oneOf?: readonly (readonly string[])[];
}

export interface PolicyFeatureNode {
  readonly state: FeatureConfigState;
  readonly implementationStatus: FeatureImplementationStatus;
  readonly qualification: FeatureQualificationStatus;
  readonly dependencies?: PolicyFeatureDependencies;
  readonly limits?: Readonly<Record<string, number | null | undefined>> | null;
  readonly requiresIndependentV2?: boolean;
}

export type PolicyFeatureGraph = Readonly<Record<string, PolicyFeatureNode>>;

export interface GraphValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

const VALID_STATES = new Set<string>(['off', 'conditional', 'available']);
const VALID_IMPL = new Set<string>(['unimplemented', 'implemented']);
const VALID_QUAL = new Set<string>(['unqualified', 'pilot_only', 'qualified']);
const ALLOWED_NODE_KEYS = new Set<string>([
  'state',
  'implementationStatus',
  'qualification',
  'dependencies',
  'limits',
  'requiresIndependentV2',
]);
const ALLOWED_DEP_KEYS = new Set<string>(['allOf', 'oneOf']);

export function validateDeciderPolicies(raw: unknown): { readonly valid: boolean; readonly errors: readonly string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['deciders must be an object keyed by DeciderId'] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const allowedModes = new Set<string>(['deterministic_first', 'model_assisted', 'disabled']);

  for (const key of Object.keys(obj)) {
    if (!(DECIDER_IDS as readonly string[]).includes(key)) {
      errors.push(`unknown decider: ${key}`);
    }
  }
  for (const id of DECIDER_IDS) {
    if (!Object.prototype.hasOwnProperty.call(obj, id)) {
      errors.push(`missing required decider: ${id}`);
      continue;
    }
    const entry = obj[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`decider ${id} must be an object`);
      continue;
    }
    const d = entry as Record<string, unknown>;
    if (d.deciderId !== id) {
      errors.push(`decider ${id} deciderId mismatch`);
    }
    if (typeof d.enabled !== 'boolean') {
      errors.push(`decider ${id}.enabled must be boolean`);
    }
    if (typeof d.mode !== 'string' || !allowedModes.has(d.mode)) {
      errors.push(`decider ${id}.mode invalid`);
    }
    if (typeof d.threshold !== 'number' || !Number.isFinite(d.threshold) || d.threshold < 0 || d.threshold > 1) {
      errors.push(`decider ${id}.threshold must be finite number in [0, 1]`);
    }
    if (
      typeof d.maxEscalations !== 'number' ||
      !Number.isSafeInteger(d.maxEscalations) ||
      d.maxEscalations < 0 ||
      d.maxEscalations > 5
    ) {
      errors.push(`decider ${id}.maxEscalations must be integer in [0, 5]`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Config-time whole-graph validator (V8.3 C10):
 * Inspects EVERY node and EVERY edge — including inactive `oneOf` branches —
 * rejecting unknown references, schema errors, null/invalid limits, empty `oneOf`
 * groups, and cycles anywhere in the graph.
 */
export function validatePolicyGraph(rawGraph: unknown): GraphValidationResult {
  if (!rawGraph || typeof rawGraph !== 'object' || Array.isArray(rawGraph)) {
    return { valid: false, errors: ['policy graph must be an object'] };
  }
  const graph = rawGraph as Record<string, unknown>;
  const nodeIds = Object.keys(graph);
  if (nodeIds.length === 0) {
    return { valid: false, errors: ['policy graph must contain at least one feature node'] };
  }
  const errors: string[] = [];
  const edges = new Map<string, string[]>();

  for (const id of nodeIds) {
    const rawNode = graph[id];
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
      errors.push(`node ${id} must be an object`);
      continue;
    }
    const node = rawNode as Record<string, unknown>;
    for (const k of Object.keys(node)) {
      if (!ALLOWED_NODE_KEYS.has(k)) {
        errors.push(`node ${id} has unknown property: ${k}`);
      }
    }
    if (typeof node.state !== 'string' || !VALID_STATES.has(node.state)) {
      errors.push(`node ${id}.state must be off|conditional|available`);
    }
    if (typeof node.implementationStatus !== 'string' || !VALID_IMPL.has(node.implementationStatus)) {
      errors.push(`node ${id}.implementationStatus must be unimplemented|implemented`);
    }
    if (typeof node.qualification !== 'string' || !VALID_QUAL.has(node.qualification)) {
      errors.push(`node ${id}.qualification must be unqualified|pilot_only|qualified`);
    }
    if (node.requiresIndependentV2 !== undefined && typeof node.requiresIndependentV2 !== 'boolean') {
      errors.push(`node ${id}.requiresIndependentV2 must be boolean`);
    }

    // Limits validation: if limits is null or contains null/non-finite/negative values, fail closed!
    if (node.limits === null) {
      errors.push(`node ${id}.limits cannot be null`);
    } else if (node.limits !== undefined) {
      if (typeof node.limits !== 'object' || Array.isArray(node.limits)) {
        errors.push(`node ${id}.limits must be a numeric map`);
      } else {
        for (const [lk, lv] of Object.entries(node.limits as Record<string, unknown>)) {
          if (typeof lv !== 'number' || !Number.isFinite(lv) || lv < 0) {
            errors.push(`node ${id}.limits.${lk} must be a non-negative finite number`);
          }
        }
      }
    }

    const nodeDeps: string[] = [];
    const allOfDeps: string[] = [];
    if (node.dependencies !== undefined) {
      if (!node.dependencies || typeof node.dependencies !== 'object' || Array.isArray(node.dependencies)) {
        errors.push(`node ${id}.dependencies must be an object`);
      } else {
        const deps = node.dependencies as Record<string, unknown>;
        for (const dk of Object.keys(deps)) {
          if (!ALLOWED_DEP_KEYS.has(dk)) {
            errors.push(`node ${id}.dependencies has unknown key: ${dk}`);
          }
        }
        if (deps.allOf !== undefined) {
          if (!Array.isArray(deps.allOf)) {
            errors.push(`node ${id}.dependencies.allOf must be an array`);
          } else {
            for (const target of deps.allOf) {
              if (typeof target !== 'string' || !Object.prototype.hasOwnProperty.call(graph, target)) {
                errors.push(`node ${id}.dependencies.allOf references unknown node: ${String(target)}`);
              } else {
                allOfDeps.push(target);
                nodeDeps.push(target);
              }
            }
          }
        }
        if (deps.oneOf !== undefined) {
          if (!Array.isArray(deps.oneOf)) {
            errors.push(`node ${id}.dependencies.oneOf must be an array of alternative arrays`);
          } else {
            for (const group of deps.oneOf) {
              if (!Array.isArray(group) || group.length === 0) {
                errors.push(`node ${id}.dependencies.oneOf contains an empty or invalid alternative group`);
              } else {
                for (const target of group) {
                  if (typeof target !== 'string' || !Object.prototype.hasOwnProperty.call(graph, target)) {
                    errors.push(`node ${id}.dependencies.oneOf references unknown node: ${String(target)}`);
                  } else {
                    nodeDeps.push(target);
                  }
                }
              }
            }
          }
        }
      }
    }

    // Server-owned invariant lock (#25, X-888941900a):
    // 1. Deferred unsupported operations can NEVER be marked implemented in config graphs.
    if (SERVER_UNSUPPORTED_OPERATIONS.has(id) && node.implementationStatus === 'implemented') {
      errors.push(`node ${id} is unsupported in server registry and cannot be marked implemented`);
    }

    // 2. Mandatory-V2 checked operations (study.solve, study.verify) CANNOT set requiresIndependentV2=false
    //    and MUST list 'verify.v2' in dependencies.allOf.
    const mustRequireV2 = node.requiresIndependentV2 === true || SERVER_MANDATORY_V2_OPERATIONS.has(id);
    if (SERVER_MANDATORY_V2_OPERATIONS.has(id) && node.requiresIndependentV2 === false) {
      errors.push(`node ${id} is mandatory-V2 and cannot set requiresIndependentV2=false`);
    }
    if (mustRequireV2) {
      if (!Object.prototype.hasOwnProperty.call(graph, 'verify.v2')) {
        errors.push(`node ${id} requiresIndependentV2 but graph lacks verify.v2`);
      } else if (!allOfDeps.includes('verify.v2')) {
        errors.push(`node ${id} requiresIndependentV2 but verify.v2 is not listed in dependencies.allOf`);
      }
    }

    edges.set(id, nodeDeps);
  }

  // Whole-graph 3-color DFS cycle detection (catches cycles in inactive oneOf branches too!).
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (u: string): void => {
    color.set(u, 1);
    for (const v of edges.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        errors.push(`dependency cycle detected involving ${u} -> ${v}`);
      } else if (c === 0) {
        dfs(v);
      }
    }
    color.set(u, 2);
  };
  for (const id of nodeIds) {
    if ((color.get(id) ?? 0) === 0) {
      dfs(id);
    }
  }

  return { valid: errors.length === 0, errors };
}

export interface ScopeLayerPolicy {
  readonly allowedFeatures?: ReadonlySet<string> | readonly string[] | null;
  readonly deniedFeatures?: ReadonlySet<string> | readonly string[] | null;
}

export interface CompileEffectivePolicyInput {
  readonly graph: PolicyFeatureGraph;
  readonly profileId: AiProfileId;
  readonly policyCurrent: boolean;
  readonly emergencyStopped?: boolean;
  readonly emergencyStoppedFeatures?: ReadonlySet<string> | readonly string[];
  readonly budgetBlocked?: boolean;
  readonly budgetBlockedFeatures?: ReadonlySet<string> | readonly string[];
  readonly globalScope?: ScopeLayerPolicy;
  readonly profileScope?: ScopeLayerPolicy;
  readonly accountOrCohortScope?: ScopeLayerPolicy;
  readonly entitlementScope?: ScopeLayerPolicy;
  /** If true, allows `pilot_only` qualification (e.g. non-student internal eval); production default is false. */
  readonly allowPilotOnly?: boolean;
}

export interface CompiledFeaturePolicy {
  readonly featureId: string;
  readonly effectiveStatus: 'available' | 'off';
  readonly reasonCode: PolicyReasonCode;
  readonly blockingDependencies: readonly string[];
}

export interface CompiledEffectivePolicy {
  readonly valid: boolean;
  readonly graphErrors: readonly string[];
  readonly profileId: AiProfileId;
  readonly features: Readonly<Record<string, CompiledFeaturePolicy>>;
}

function toSet(v: ReadonlySet<string> | readonly string[] | null | undefined): ReadonlySet<string> | null {
  if (v === null || v === undefined) return null;
  return v instanceof Set ? v : new Set(v);
}

function isScopeAllowed(featureId: string, layer: ScopeLayerPolicy | undefined): boolean {
  if (!layer) return true;
  const denied = toSet(layer.deniedFeatures);
  if (denied && denied.has(featureId)) return false;
  const allowed = toSet(layer.allowedFeatures);
  if (allowed !== null && !allowed.has(featureId)) return false;
  return true;
}

/**
 * Runtime Deny-Only Effective-Policy Compiler (V8.3 §03 / §05 / §28.3 / C03):
 *   effective = global ∩ profile ∩ account/cohort ∩ entitlement ∩ live_stop ∩ transitive_dependency_closure
 * Never promotes an off/unimplemented/unqualified/denied feature to available.
 */
export function compileEffectivePolicy(input: CompileEffectivePolicyInput): CompiledEffectivePolicy {
  const graphCheck = validatePolicyGraph(input.graph);
  const features: Record<string, CompiledFeaturePolicy> = {};

  if (!graphCheck.valid) {
    if (input.graph && typeof input.graph === 'object' && !Array.isArray(input.graph)) {
      for (const id of Object.keys(input.graph)) {
        features[id] = {
          featureId: id,
          effectiveStatus: 'off',
          reasonCode: 'blocked_dependency',
          blockingDependencies: ['invalid_policy_graph'],
        };
      }
    }
    return {
      valid: false,
      graphErrors: graphCheck.errors,
      profileId: input.profileId,
      features,
    };
  }

  const profileDef = Object.prototype.hasOwnProperty.call(PROFILE_DEFINITIONS, input.profileId)
    ? PROFILE_DEFINITIONS[input.profileId]
    : null;
  const emergencySet = toSet(input.emergencyStoppedFeatures) ?? new Set<string>();
  const budgetSet = toSet(input.budgetBlockedFeatures) ?? new Set<string>();
  const allowPilotOnly = input.allowPilotOnly === true;

  // Step 1: Intrinsic + deny-only scope intersection per node (before transitive dependencies).
  const intrinsicStatus = new Map<string, { readonly ok: boolean; readonly reason: PolicyReasonCode }>();
  for (const [id, node] of Object.entries(input.graph)) {
    if (!input.policyCurrent) {
      intrinsicStatus.set(id, { ok: false, reason: 'stale_policy' });
      continue;
    }
    if (input.emergencyStopped === true || emergencySet.has(id)) {
      intrinsicStatus.set(id, { ok: false, reason: 'emergency_stopped' });
      continue;
    }
    if (node.implementationStatus !== 'implemented' || SERVER_UNSUPPORTED_OPERATIONS.has(id)) {
      intrinsicStatus.set(id, { ok: false, reason: 'unimplemented' });
      continue;
    }
    const qualOk =
      node.qualification === 'qualified' || (allowPilotOnly && node.qualification === 'pilot_only');
    if (!qualOk) {
      intrinsicStatus.set(id, { ok: false, reason: 'unqualified' });
      continue;
    }
    if (node.state === 'off') {
      intrinsicStatus.set(id, { ok: false, reason: 'disabled_by_scope' });
      continue;
    }
    if (node.limits === null) {
      intrinsicStatus.set(id, { ok: false, reason: 'invalid_limits' });
      continue;
    }
    if (!profileDef || !profileDef.allowedFeatures.includes(id)) {
      intrinsicStatus.set(id, { ok: false, reason: 'disabled_by_scope' });
      continue;
    }
    if (!isScopeAllowed(id, input.globalScope)) {
      intrinsicStatus.set(id, { ok: false, reason: 'disabled_by_scope' });
      continue;
    }
    if (!isScopeAllowed(id, input.profileScope)) {
      intrinsicStatus.set(id, { ok: false, reason: 'disabled_by_scope' });
      continue;
    }
    if (!isScopeAllowed(id, input.accountOrCohortScope)) {
      intrinsicStatus.set(id, { ok: false, reason: 'disabled_by_scope' });
      continue;
    }
    if (!isScopeAllowed(id, input.entitlementScope)) {
      intrinsicStatus.set(id, { ok: false, reason: 'not_entitled' });
      continue;
    }
    if (input.budgetBlocked === true || budgetSet.has(id)) {
      intrinsicStatus.set(id, { ok: false, reason: 'budget_blocked' });
      continue;
    }
    intrinsicStatus.set(id, { ok: true, reason: 'available' });
  }

  // Step 2: Memoized transitive dependency closure (cycle-safe, allOf AND every oneOf group).
  const resolved = new Map<string, CompiledFeaturePolicy>();
  const resolveNode = (id: string, stack: Set<string>): CompiledFeaturePolicy => {
    const cached = resolved.get(id);
    if (cached) return cached;

    const intrinsic = intrinsicStatus.get(id);
    const node = Object.prototype.hasOwnProperty.call(input.graph, id) ? input.graph[id] : undefined;
    if (!node || !intrinsic) {
      return {
        featureId: id,
        effectiveStatus: 'off',
        reasonCode: 'blocked_dependency',
        blockingDependencies: [id],
      };
    }
    if (stack.has(id)) {
      return {
        featureId: id,
        effectiveStatus: 'off',
        reasonCode: 'blocked_dependency',
        blockingDependencies: [`cycle:${id}`],
      };
    }
    if (!intrinsic.ok) {
      const out: CompiledFeaturePolicy = {
        featureId: id,
        effectiveStatus: 'off',
        reasonCode: intrinsic.reason,
        blockingDependencies: [],
      };
      resolved.set(id, out);
      return out;
    }

    const nextStack = new Set(stack);
    nextStack.add(id);
    const blockers: string[] = [];

    for (const depId of node.dependencies?.allOf ?? []) {
      const depRes = resolveNode(depId, nextStack);
      if (depRes.effectiveStatus !== 'available') {
        blockers.push(depId);
      }
    }
    for (const group of node.dependencies?.oneOf ?? []) {
      const anyAvailable = group.some((depId) => resolveNode(depId, nextStack).effectiveStatus === 'available');
      if (!anyAvailable) {
        blockers.push(`oneOf(${group.join('|')})`);
      }
    }

    // Server-owned invariant lock: mandatory-V2 operations ALWAYS require verify.v2 effectively available (#25).
    if (node.requiresIndependentV2 === true || SERVER_MANDATORY_V2_OPERATIONS.has(id)) {
      const v2 = resolveNode('verify.v2', nextStack);
      if (v2.effectiveStatus !== 'available' && !blockers.includes('verify.v2')) {
        blockers.push('verify.v2');
      }
    }

    const out: CompiledFeaturePolicy =
      blockers.length === 0
        ? { featureId: id, effectiveStatus: 'available', reasonCode: 'available', blockingDependencies: [] }
        : {
            featureId: id,
            effectiveStatus: 'off',
            reasonCode: 'blocked_dependency',
            blockingDependencies: blockers,
          };
    resolved.set(id, out);
    return out;
  };

  for (const id of Object.keys(input.graph)) {
    features[id] = resolveNode(id, new Set<string>());
  }

  return {
    valid: true,
    graphErrors: [],
    profileId: input.profileId,
    features,
  };
}

/**
 * Pure deny-only scope-precedence evaluator matching V8.3 §28.3 (1,728 states):
 * Every scope layer (`global`, `profile`, `account`, `entitlement`, `liveStop`, `dependency`)
 * can only preserve or restrict (`off`/`deny` always wins; `available` only when ALL permit).
 */
export type TernaryScopeFlag = 'allow' | 'conditional' | 'deny';

export function evaluateDenyOnlyScopePrecedence(layers: {
  readonly global: TernaryScopeFlag;
  readonly profile: TernaryScopeFlag;
  readonly account: TernaryScopeFlag;
  readonly entitlement: TernaryScopeFlag;
  readonly liveStop: 'clear' | 'stopped';
  readonly dependency: 'satisfied' | 'blocked';
  readonly qualification: 'qualified' | 'unqualified';
}): { readonly allowed: boolean; readonly reasonCode: PolicyReasonCode } {
  if (layers.liveStop === 'stopped') return { allowed: false, reasonCode: 'emergency_stopped' };
  if (layers.qualification === 'unqualified') return { allowed: false, reasonCode: 'unqualified' };
  if (layers.dependency === 'blocked') return { allowed: false, reasonCode: 'blocked_dependency' };
  if (layers.global === 'deny' || layers.profile === 'deny' || layers.account === 'deny') {
    return { allowed: false, reasonCode: 'disabled_by_scope' };
  }
  if (layers.entitlement === 'deny') return { allowed: false, reasonCode: 'not_entitled' };
  return { allowed: true, reasonCode: 'available' };
}

/**
 * Builds the canonical V8.3 feature & 22-operation dependency graph.
 * Checked scientific operations (`study.solve`, `study.verify`) declare mandatory
 * `requiresIndependentV2: true` and `allOf: ['verify.v2']`, so disabling `verify.v2`
 * automatically disables dependent checked routes without silent downgrade.
 * Unimplemented operations (`workspace.revision_plan`, `memory.extract`, `learning.observe`)
 * default to `implementationStatus: 'unimplemented'`, `qualification: 'unqualified'`.
 */
export function buildDefaultV83FeatureGraph(): PolicyFeatureGraph {
  const implUnqual = (deps?: PolicyFeatureDependencies, requiresV2 = false): PolicyFeatureNode => ({
    state: 'available',
    implementationStatus: 'implemented',
    qualification: 'unqualified',
    ...(deps ? { dependencies: deps } : {}),
    ...(requiresV2 ? { requiresIndependentV2: true } : {}),
    limits: { maxCallsPerTurn: 2 },
  });
  const unimpl = (deps?: PolicyFeatureDependencies): PolicyFeatureNode => ({
    state: 'off',
    implementationStatus: 'unimplemented',
    qualification: 'unqualified',
    ...(deps ? { dependencies: deps } : {}),
    limits: { maxCallsPerTurn: 0 },
  });

  return {
    'retrieval.query': implUnqual(),
    'document.ocr': implUnqual(),
    'verify.v2': implUnqual(),
    'verify.visual_fidelity': implUnqual({ allOf: ['verify.v2'] }),
    'verify.v3': implUnqual({ allOf: ['verify.v2'] }),
    'context.compact': implUnqual(),
    'workspace.intent': implUnqual(),
    'workspace.create_task': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.refine_task': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.decompose_task': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.create_session': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.create_exam': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.create_flashcard': implUnqual({ allOf: ['workspace.intent'] }),
    'workspace.revision_plan': unimpl({ allOf: ['workspace.intent'] }),
    'study.explain': implUnqual({ allOf: ['retrieval.query'] }),
    'study.hint': implUnqual({ allOf: ['retrieval.query'] }),
    'study.summary': implUnqual({ allOf: ['retrieval.query'] }),
    'study.quiz': implUnqual({ allOf: ['retrieval.query'] }),
    'study.solve': implUnqual({ allOf: ['retrieval.query', 'verify.v2'] }, true),
    'study.verify': implUnqual({ allOf: ['retrieval.query', 'verify.v2'] }, true),
    'memory.extract': unimpl(),
    'learning.observe': unimpl(),
  };
}
