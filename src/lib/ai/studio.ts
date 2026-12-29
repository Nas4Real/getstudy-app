import {
  AI_PROFILE_IDS,
  validateDeciderPolicies,
  validatePolicyGraph,
} from './policy-compiler.ts';

const APPROVED_BUILTIN_SKILL_IDS = new Set<string>(['course_explainer_v1', 'general_tutor_v1']);
const ROUTING_ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type AdminRole = 'owner' | 'config_editor' | 'evaluator' | 'observer';
export type AdminPermission =
  | 'ai.config.read'
  | 'ai.config.edit'
  | 'ai.config.publish'
  | 'ai.endpoint.approve'
  | 'ai.usage.aggregate.read'
  | 'ai.usage.account.read'
  | 'ai.usage.export'
  | 'ai.budget.manage'
  | 'ai.reconcile'
  | 'ai.emergency.disable'
  | 'ai.eval.record'
  | 'ai.release.approve';

export interface StudioConfigPayload {
  readonly schemaVersion: 'ai-studio-config-v1';
  readonly routing: {
    readonly routineTutorEndpointId: string | null;
    readonly routineTutorBackupEndpointId: string | null;
    readonly escalationTutorEndpointId?: string | null;
    readonly escalationTutorBackupEndpointId?: string | null;
  };
  readonly retrieval: {
    readonly embeddingSpaceId: 'e5-small-v1';
    readonly denseFallbackEnabled: boolean;
    readonly rrfK: number;
    readonly maxEvidenceSpans: number;
  };
  readonly prompts: {
    readonly courseExplainerVersion: string;
  };
  readonly skills: {
    readonly enabledBuiltins: readonly string[];
  };
  readonly cachePolicy: {
    readonly privateResponseCacheEnabled: false;
    readonly retrievalEpochCacheEnabled: boolean;
  };
  readonly deferredCapabilities: {
    readonly accountWritesEnabled: false;
    readonly deepRouteEnabled: false;
    readonly visualRouteEnabled: false;
    readonly voiceEnabled: false;
    readonly memoryEnabled: false;
  };
  readonly v83Policy?: {
    readonly activeProfile: 'lean' | 'affordable' | 'premium' | 'adaptive' | 'custom';
    readonly deciders?: unknown;
    readonly featureGraph?: unknown;
  };
}

export class StudioPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StudioPolicyError';
  }
}

export const ADMIN_ROLE_PERMISSIONS: Readonly<Record<AdminRole, readonly AdminPermission[]>> = {
  owner: [
    'ai.config.read',
    'ai.config.edit',
    'ai.config.publish',
    'ai.endpoint.approve',
    'ai.usage.aggregate.read',
    'ai.usage.account.read',
    'ai.usage.export',
    'ai.budget.manage',
    'ai.reconcile',
    'ai.emergency.disable',
  ],
  config_editor: ['ai.config.read', 'ai.config.edit', 'ai.usage.aggregate.read'],
  evaluator: ['ai.config.read', 'ai.usage.aggregate.read', 'ai.eval.record', 'ai.release.approve'],
  observer: ['ai.config.read', 'ai.usage.aggregate.read'],
};

const SENSITIVE_AUDIT_KEY_RE =
  /(secret|key|token|password|auth|bearer|cookie|credential|prompt|quote|content|transcript|body|email|ip_?address|client_?ip|\bip\b|full_?name|admin_?note|fingerprint|location|webhook_?url)/i;
const NON_PRINTABLE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const FORMULA_PREFIX_RE = /^[\s\x00-\x1f\x7f]*[=+\-@\t\r\n]/;
const SEMICOLON_FORMULA_RE = /;([\s"]*[=+\-@])/g;

function isTrimmedNonEmpty(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLen &&
    value.trim() === value &&
    !value.includes('\0')
  );
}

export function canRolePerform(role: string, permission: AdminPermission): boolean {
  if (typeof role !== 'string' || !Object.hasOwn(ADMIN_ROLE_PERMISSIONS, role)) {
    return false;
  }
  const perms = ADMIN_ROLE_PERMISSIONS[role as AdminRole];
  return perms.includes(permission);
}

export function validateStudioConfig(raw: unknown): { readonly valid: boolean; readonly errors: readonly string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StudioPolicyError('studio config must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (obj.schemaVersion !== 'ai-studio-config-v1') {
    errors.push('schemaVersion must be ai-studio-config-v1');
  }

  // Routing
  const routing = obj.routing;
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
    errors.push('routing object required');
  } else {
    const r = routing as Record<string, unknown>;
    const primary = r.routineTutorEndpointId;
    const backup = r.routineTutorBackupEndpointId;
    const escPrimary = r.escalationTutorEndpointId;
    const escBackup = r.escalationTutorBackupEndpointId;
    if (primary !== null && (!isTrimmedNonEmpty(primary, 128) || !ROUTING_ENDPOINT_ID_RE.test(primary))) {
      errors.push('routing.routineTutorEndpointId must be null or a valid endpoint ID');
    }
    if (backup !== null && (!isTrimmedNonEmpty(backup, 128) || !ROUTING_ENDPOINT_ID_RE.test(backup))) {
      errors.push('routing.routineTutorBackupEndpointId must be null or a valid endpoint ID');
    }
    if (backup !== null && primary === null) {
      errors.push('routing.routineTutorBackupEndpointId cannot be set without a primary endpoint');
    }
    if (backup !== null && primary !== null && backup === primary) {
      errors.push('routing.routineTutorBackupEndpointId must differ from primary endpoint');
    }
    if (
      escPrimary !== undefined &&
      escPrimary !== null &&
      (!isTrimmedNonEmpty(escPrimary, 128) || !ROUTING_ENDPOINT_ID_RE.test(escPrimary))
    ) {
      errors.push('routing.escalationTutorEndpointId must be null or a valid endpoint ID');
    }
    if (
      escBackup !== undefined &&
      escBackup !== null &&
      (!isTrimmedNonEmpty(escBackup, 128) || !ROUTING_ENDPOINT_ID_RE.test(escBackup))
    ) {
      errors.push('routing.escalationTutorBackupEndpointId must be null or a valid endpoint ID');
    }
    if (escBackup !== undefined && escBackup !== null && (escPrimary === undefined || escPrimary === null)) {
      errors.push('routing.escalationTutorBackupEndpointId cannot be set without an escalation primary endpoint');
    }
    if (
      typeof escBackup === 'string' &&
      typeof escPrimary === 'string' &&
      escBackup === escPrimary
    ) {
      errors.push('routing.escalationTutorBackupEndpointId must differ from escalation primary endpoint');
    }
  }

  // Retrieval
  const retrieval = obj.retrieval;
  if (!retrieval || typeof retrieval !== 'object' || Array.isArray(retrieval)) {
    errors.push('retrieval object required');
  } else {
    const ret = retrieval as Record<string, unknown>;
    if (ret.embeddingSpaceId !== 'e5-small-v1') {
      errors.push('retrieval.embeddingSpaceId must be pinned e5-small-v1');
    }
    if (typeof ret.denseFallbackEnabled !== 'boolean') {
      errors.push('retrieval.denseFallbackEnabled must be boolean');
    }
    if (typeof ret.rrfK !== 'number' || !Number.isSafeInteger(ret.rrfK) || ret.rrfK < 1 || ret.rrfK > 200) {
      errors.push('retrieval.rrfK must be an integer between 1 and 200');
    }
    if (
      typeof ret.maxEvidenceSpans !== 'number' ||
      !Number.isSafeInteger(ret.maxEvidenceSpans) ||
      ret.maxEvidenceSpans < 1 ||
      ret.maxEvidenceSpans > 12
    ) {
      errors.push('retrieval.maxEvidenceSpans must be an integer between 1 and 12');
    }
  }

  // Prompts
  const prompts = obj.prompts;
  if (!prompts || typeof prompts !== 'object' || Array.isArray(prompts)) {
    errors.push('prompts object required');
  } else {
    const p = prompts as Record<string, unknown>;
    if (!isTrimmedNonEmpty(p.courseExplainerVersion, 32)) {
      errors.push('prompts.courseExplainerVersion must be a non-empty version string');
    }
  }

  // Skills
  const skills = obj.skills;
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) {
    errors.push('skills object required');
  } else {
    const s = skills as Record<string, unknown>;
    if (!Array.isArray(s.enabledBuiltins) || s.enabledBuiltins.length < 1 || s.enabledBuiltins.length > 4) {
      errors.push('skills.enabledBuiltins must contain 1 to 4 approved built-in skills');
    } else {
      const seenSkills = new Set<string>();
      for (const skillId of s.enabledBuiltins) {
        if (typeof skillId !== 'string' || !APPROVED_BUILTIN_SKILL_IDS.has(skillId)) {
          errors.push(`skills.enabledBuiltins contains unapproved skill: ${String(skillId)}`);
        } else if (seenSkills.has(skillId)) {
          errors.push(`skills.enabledBuiltins contains duplicate skill: ${skillId}`);
        } else {
          seenSkills.add(skillId);
        }
      }
      if (!seenSkills.has('course_explainer_v1')) {
        errors.push('skills.enabledBuiltins must include course_explainer_v1');
      }
    }
  }

  // Cache policy: private response cache MUST remain disabled under V3.1.1
  const cachePolicy = obj.cachePolicy;
  if (!cachePolicy || typeof cachePolicy !== 'object' || Array.isArray(cachePolicy)) {
    errors.push('cachePolicy object required');
  } else {
    const c = cachePolicy as Record<string, unknown>;
    if (c.privateResponseCacheEnabled !== false) {
      errors.push('cachePolicy.privateResponseCacheEnabled must remain false');
    }
    if (typeof c.retrievalEpochCacheEnabled !== 'boolean') {
      errors.push('cachePolicy.retrievalEpochCacheEnabled must be boolean');
    }
  }

  // Deferred capabilities cannot be activated via admin config before their release gates
  const deferred = obj.deferredCapabilities;
  if (!deferred || typeof deferred !== 'object' || Array.isArray(deferred)) {
    errors.push('deferredCapabilities object required');
  } else {
    const d = deferred as Record<string, unknown>;
    for (const flag of ['accountWritesEnabled', 'deepRouteEnabled', 'visualRouteEnabled', 'voiceEnabled', 'memoryEnabled']) {
      if (d[flag] !== false) {
        errors.push(`deferred capability ${flag} must remain false in MVP`);
      }
    }
  }

  // Optional V8.3 policy extension block (Sprint 4 T4.1/T4.7): validated strictly when present
  if (obj.v83Policy !== undefined) {
    if (!obj.v83Policy || typeof obj.v83Policy !== 'object' || Array.isArray(obj.v83Policy)) {
      errors.push('v83Policy must be an object when provided');
    } else {
      const p = obj.v83Policy as Record<string, unknown>;
      if (typeof p.activeProfile !== 'string' || !(AI_PROFILE_IDS as readonly string[]).includes(p.activeProfile)) {
        errors.push('v83Policy.activeProfile must be one of lean|affordable|premium|adaptive|custom');
      }
      if (
        p.activeProfile === 'adaptive' &&
        routing &&
        typeof routing === 'object' &&
        !Array.isArray(routing) &&
        (routing as Record<string, unknown>).routineTutorEndpointId !== null &&
        typeof (routing as Record<string, unknown>).escalationTutorEndpointId !== 'string'
      ) {
        errors.push('adaptive profile requires routing.escalationTutorEndpointId');
      }
      if (p.deciders !== undefined) {
        const dRes = validateDeciderPolicies(p.deciders);
        if (!dRes.valid) errors.push(...dRes.errors.map((e) => `v83Policy.${e}`));
      }
      if (p.featureGraph !== undefined) {
        const gRes = validatePolicyGraph(p.featureGraph);
        if (!gRes.valid) errors.push(...gRes.errors.map((e) => `v83Policy.featureGraph: ${e}`));
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  // Strip non-printable ASCII control chars so leading \x01-\x1f cannot bypass formula prefix detection (#31, #32).
  let text = String(value).replace(NON_PRINTABLE_CTRL_RE, '');
  let mustQuote = false;
  if (SEMICOLON_FORMULA_RE.test(text)) {
    text = text.replace(SEMICOLON_FORMULA_RE, ";'$1");
    mustQuote = true;
  }
  if (FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
    mustQuote = true;
  }
  if (mustQuote || /[",\r\n\t;]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function sanitizeAuditDetails(value: unknown, depth = 0): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return sanitizeValue(value, depth) as Record<string, unknown>;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(item => sanitizeValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_AUDIT_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = sanitizeValue(val, depth + 1);
    }
  }
  return out;
}
