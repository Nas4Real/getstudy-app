import { Temporal } from '@js-temporal/polyfill';

/**
 * GetStudy AI V8.3 — Sprint 8 Phase 3 Learning Intelligence & Expanded STEM Sandbox Contracts
 * (All Gated OFF by Default Until Qualified):
 *   - F50: Calibrated learning observations vs. optional BKT challenger
 *          (strictly separates self-report, assisted hints, unaided success, and delayed transfer;
 *          validates & preserves student manual 0/35/70/100 mastery scale; deduplicates eventIds;
 *          chronologically orders via Temporal.Instant.compare; zero permanent ability/style labels).
 *   - F53: Expanded discipline sandbox supervisor policy (C17, circuits, control, chemistry, mechanics;
 *          individually qualified languages; networkless, no-secret, no generic shell, zero app-server execution;
 *          codepoint-safe UTF-8 output truncation).
 *
 * Pure zero-I/O server module (never imported by browser components).
 */

// ============================================================================
// F50 — Calibrated Learning Observations & Optional BKT Challenger
// ============================================================================

export type ManualMasteryLevel = 0 | 35 | 70 | 100;
const ALLOWED_MANUAL_MASTERY = new Set<number>([0, 35, 70, 100]);

export type LearningObservationKind =
  | 'self_report'
  | 'assisted_hint'
  | 'unaided_attempt'
  | 'delayed_transfer';

export interface LearningObservationEvent {
  readonly eventId: string;
  readonly ownerId: string;
  readonly skillId: string;
  readonly kind: LearningObservationKind;
  readonly correct: boolean;
  readonly observedAtUtc: string;
}

export interface BktParameters {
  readonly pInit: number; // (0, 1)
  readonly pTransit: number; // [0, 1)
  readonly pSlip: number; // (0, 0.5)
  readonly pGuess: number; // (0, 0.5)
}

export interface LearningEvidenceSummary {
  readonly skillId: string;
  /** Preserves student's manual 0/35/70/100 mastery scale untouched (V8.3 F50 invariant). */
  readonly manualMasteryPreserved: ManualMasteryLevel;
  readonly permanentAbilityLabel: null;
  readonly learningStyleLabel: null;
  readonly selfReportCount: number;
  readonly assistedHintCount: number;
  readonly unaidedAttemptCount: number;
  readonly unaidedCorrectCount: number;
  readonly delayedTransferCount: number;
  readonly delayedTransferCorrectCount: number;
  /** Transparent empirical rate on unaided + delayed_transfer ONLY (null if < 1 assessed attempt). */
  readonly transparentUnaidedRate: number | null;
  readonly uncertaintyBand: 'no_assessed_evidence' | 'low_evidence' | 'calibrated';
  /** Optional BKT challenger estimate (null unless bktEnabled === true and >= 1 assessed attempt). */
  readonly bktMasteryProbability: number | null;
}

function isValidBktParams(p: BktParameters): boolean {
  return (
    Number.isFinite(p.pInit) &&
    p.pInit > 0 &&
    p.pInit < 1 &&
    Number.isFinite(p.pTransit) &&
    p.pTransit >= 0 &&
    p.pTransit < 1 &&
    Number.isFinite(p.pSlip) &&
    p.pSlip > 0 &&
    p.pSlip < 0.5 &&
    Number.isFinite(p.pGuess) &&
    p.pGuess > 0 &&
    p.pGuess < 0.5
  );
}

/**
 * Computes separated learning evidence + optional BKT challenger strictly from
 * actual assessed attempts (`unaided_attempt` & `delayed_transfer`).
 * Validates manualMastery (0|35|70|100), deduplicates eventIds, and orders chronologically
 * via Temporal.Instant.compare (S8-R1-F3).
 */
export function evaluateSkillLearningObservations(args: {
  readonly ownerId: string;
  readonly skillId: string;
  readonly manualMastery: ManualMasteryLevel;
  readonly events: readonly LearningObservationEvent[];
  readonly bktEnabled: boolean;
  readonly bktParams?: BktParameters;
}): LearningEvidenceSummary {
  if (!ALLOWED_MANUAL_MASTERY.has(args.manualMastery)) {
    throw new Error(`Invalid manualMastery level (expected 0|35|70|100): ${args.manualMastery}`);
  }
  const bktParams: BktParameters = args.bktParams ?? {
    pInit: 0.25,
    pTransit: 0.15,
    pSlip: 0.1,
    pGuess: 0.2,
  };
  if (args.bktEnabled && !isValidBktParams(bktParams)) {
    throw new Error('Invalid BKT parameters');
  }

  let selfReportCount = 0;
  let assistedHintCount = 0;
  let unaidedAttemptCount = 0;
  let unaidedCorrectCount = 0;
  let delayedTransferCount = 0;
  let delayedTransferCorrectCount = 0;

  const seenEventIds = new Set<string>();
  const assessed: { readonly ev: LearningObservationEvent; readonly instant: Temporal.Instant }[] = [];

  for (const ev of args.events) {
    if (ev.ownerId !== args.ownerId || ev.skillId !== args.skillId) continue;
    const cleanId = typeof ev.eventId === 'string' ? ev.eventId.trim() : '';
    if (!cleanId || typeof ev.correct !== 'boolean' || seenEventIds.has(cleanId)) continue;
    seenEventIds.add(cleanId);

    if (ev.kind === 'self_report') {
      selfReportCount += 1;
    } else if (ev.kind === 'assisted_hint') {
      assistedHintCount += 1;
    } else if (ev.kind === 'unaided_attempt' || ev.kind === 'delayed_transfer') {
      // Strict Temporal.Instant validation (throws fail-closed on malformed timestamp)
      const instant = Temporal.Instant.from(ev.observedAtUtc);
      if (ev.kind === 'unaided_attempt') {
        unaidedAttemptCount += 1;
        if (ev.correct) unaidedCorrectCount += 1;
      } else {
        delayedTransferCount += 1;
        if (ev.correct) delayedTransferCorrectCount += 1;
      }
      assessed.push({ ev: { ...ev, eventId: cleanId }, instant });
    }
  }

  const totalAssessed = unaidedAttemptCount + delayedTransferCount;
  const totalAssessedCorrect = unaidedCorrectCount + delayedTransferCorrectCount;
  const transparentUnaidedRate =
    totalAssessed === 0 ? null : Number((totalAssessedCorrect / totalAssessed).toFixed(4));

  const uncertaintyBand: LearningEvidenceSummary['uncertaintyBand'] =
    totalAssessed === 0
      ? 'no_assessed_evidence'
      : totalAssessed < 3
        ? 'low_evidence'
        : 'calibrated';

  let bktMasteryProbability: number | null = null;
  if (args.bktEnabled && assessed.length > 0) {
    const ordered = [...assessed].sort(
      (a, b) => Temporal.Instant.compare(a.instant, b.instant) || a.ev.eventId.localeCompare(b.ev.eventId),
    );
    let pKnown = bktParams.pInit;
    for (const { ev } of ordered) {
      const pObsGivenKnown = ev.correct ? 1 - bktParams.pSlip : bktParams.pSlip;
      const pObsGivenUnknown = ev.correct ? bktParams.pGuess : 1 - bktParams.pGuess;
      const num = pKnown * pObsGivenKnown;
      const den = num + (1 - pKnown) * pObsGivenUnknown;
      const pPost = den > 0 ? num / den : pKnown;
      pKnown = pPost + (1 - pPost) * bktParams.pTransit;
    }
    bktMasteryProbability = Number(Math.max(0, Math.min(1, pKnown)).toFixed(4));
  }

  return {
    skillId: args.skillId,
    manualMasteryPreserved: args.manualMastery,
    permanentAbilityLabel: null,
    learningStyleLabel: null,
    selfReportCount,
    assistedHintCount,
    unaidedAttemptCount,
    unaidedCorrectCount,
    delayedTransferCount,
    delayedTransferCorrectCount,
    transparentUnaidedRate,
    uncertaintyBand,
    bktMasteryProbability,
  };
}

export function computeBrierScore(
  samples: readonly { readonly predictedProb: number; readonly actualOutcome: 0 | 1 }[],
): number {
  if (samples.length === 0) throw new Error('computeBrierScore requires at least 1 sample');
  let sumSq = 0;
  for (const s of samples) {
    if (
      !Number.isFinite(s.predictedProb) ||
      s.predictedProb < 0 ||
      s.predictedProb > 1 ||
      (s.actualOutcome !== 0 && s.actualOutcome !== 1)
    ) {
      throw new Error('Invalid Brier sample');
    }
    const diff = s.predictedProb - s.actualOutcome;
    sumSq += diff * diff;
  }
  return Number((sumSq / samples.length).toFixed(6));
}

// ============================================================================
// F53 — Expanded Discipline Sandbox Supervisor Policy (Zero App-Server Exec)
// ============================================================================

export type DisciplineSandboxId =
  | 'c17_compile_test'
  | 'circuit_lcapy_ngspice'
  | 'control_python'
  | 'chemistry_stoichiometry'
  | 'mechanics_sympy';

export interface DisciplineSandboxProfile {
  readonly disciplineId: DisciplineSandboxId;
  readonly runtimeVersion: string;
  readonly qualified: boolean; // ALL start false until individually qualified!
  readonly maxCpuMs: number;
  readonly maxWallMs: number;
  readonly maxMemoryMb: number;
  readonly maxOutputBytes: number;
  readonly maxProcesses: number;
}

export const DEFAULT_DISCIPLINE_SANDBOX_PROFILES: Readonly<
  Record<DisciplineSandboxId, DisciplineSandboxProfile>
> = Object.freeze({
  c17_compile_test: {
    disciplineId: 'c17_compile_test',
    runtimeVersion: 'gcc-13-c17-sandbox@v1',
    qualified: false,
    maxCpuMs: 2000,
    maxWallMs: 4000,
    maxMemoryMb: 256,
    maxOutputBytes: 16_384,
    maxProcesses: 16,
  },
  circuit_lcapy_ngspice: {
    disciplineId: 'circuit_lcapy_ngspice',
    runtimeVersion: 'ngspice-43-lcapy@v1',
    qualified: false,
    maxCpuMs: 3000,
    maxWallMs: 5000,
    maxMemoryMb: 256,
    maxOutputBytes: 16_384,
    maxProcesses: 16,
  },
  control_python: {
    disciplineId: 'control_python',
    runtimeVersion: 'python-control-0.10@v1',
    qualified: false,
    maxCpuMs: 2500,
    maxWallMs: 5000,
    maxMemoryMb: 256,
    maxOutputBytes: 16_384,
    maxProcesses: 16,
  },
  chemistry_stoichiometry: {
    disciplineId: 'chemistry_stoichiometry',
    runtimeVersion: 'chempy-sympy@v1',
    qualified: false,
    maxCpuMs: 2000,
    maxWallMs: 4000,
    maxMemoryMb: 256,
    maxOutputBytes: 16_384,
    maxProcesses: 16,
  },
  mechanics_sympy: {
    disciplineId: 'mechanics_sympy',
    runtimeVersion: 'sympy-mechanics@v1',
    qualified: false,
    maxCpuMs: 2500,
    maxWallMs: 5000,
    maxMemoryMb: 256,
    maxOutputBytes: 16_384,
    maxProcesses: 16,
  },
});

export interface DisciplineSandboxRequest {
  readonly disciplineId: DisciplineSandboxId;
  readonly sourceCode: string;
  readonly requestedCpuMs: number;
  readonly requestedWallMs: number;
  readonly requestedMemoryMb: number;
  readonly runInAppServer?: boolean;
  readonly allowNetwork?: boolean;
  readonly genericShellCommand?: string | null;
}

export interface DisciplineSandboxAdmissionResult {
  readonly admitted: boolean;
  readonly executedInAppServer: false;
  readonly networkDisabled: true;
  readonly readOnlyRootFs: true;
  readonly secretsStripped: true;
  readonly reasonCode:
    | 'admitted_isolated_sandbox'
    | 'app_server_execution_forbidden'
    | 'network_access_forbidden'
    | 'generic_shell_forbidden'
    | 'unknown_or_unqualified_discipline'
    | 'invalid_resource_limits'
    | 'forbidden_source_construct';
}

// S8-R1-F4: Hardened common & discipline-specific static construct guards
// (note: real enforcement also runs in the isolated non-root --network none --read-only container!)
const COMMON_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\/bin\/(?:sh|bash|zsh)|powershell|cmd\.exe/i,
];

const C17_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /#\s*include\s*[<"]\s*(?:sys\/[^>"]+|netinet\/[^>"]+|arpa\/[^>"]+|netdb\.h|unistd\.h|fcntl\.h|dlfcn\.h|spawn\.h|syscall\.h|dirent\.h)\s*[>"]/i,
  /\b(?:system|popen|fork|vfork|clone|syscall|posix_spawn|posix_spawnp|execv|execve|execvp|execvpe|execl|execlp|execle|fexecve|dlopen|fopen|freopen|open|openat|getenv|setenv|putenv|__asm__|__asm|asm)\b/i,
];

const PYTHON_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\b(?:from|import)\b[^\n]*\b(?:os|subprocess|socket|urllib|http|requests|ctypes|importlib|pathlib|shutil|sys|pickle|marshal|pty|signal|multiprocessing|builtins)\b/i,
  /\b(?:__import__|__builtins__|__subclasses__|__globals__|__class__|__bases__|__mro__|builtins|eval|exec|compile|open|getattr|setattr|delattr|globals|locals|vars)\b/i,
];

const NGSPICE_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)\s*(?:\.?system|shell)\b/i,
];

const MAX_SOURCE_CHARS = 32_768;

function isValidProfileLimits(profile: DisciplineSandboxProfile): boolean {
  return (
    Number.isSafeInteger(profile.maxCpuMs) &&
    profile.maxCpuMs >= 1 &&
    Number.isSafeInteger(profile.maxWallMs) &&
    profile.maxWallMs >= 1 &&
    Number.isSafeInteger(profile.maxMemoryMb) &&
    profile.maxMemoryMb >= 16 &&
    Number.isSafeInteger(profile.maxOutputBytes) &&
    profile.maxOutputBytes >= 1 &&
    Number.isSafeInteger(profile.maxProcesses) &&
    profile.maxProcesses >= 1
  );
}

export const UNRESTRICTED_DISCIPLINE_SANDBOX_IDS: ReadonlySet<DisciplineSandboxId> = new Set<DisciplineSandboxId>([
  'c17_compile_test',
  'circuit_lcapy_ngspice',
  'control_python',
  'chemistry_stoichiometry',
  'mechanics_sympy',
]);

export function validateDisciplineSandboxRequest(
  req: DisciplineSandboxRequest,
  profiles: Readonly<Record<DisciplineSandboxId, DisciplineSandboxProfile>> = DEFAULT_DISCIPLINE_SANDBOX_PROFILES,
): DisciplineSandboxAdmissionResult {
  const deny = (
    reasonCode: DisciplineSandboxAdmissionResult['reasonCode'],
  ): DisciplineSandboxAdmissionResult => ({
    admitted: false,
    executedInAppServer: false,
    networkDisabled: true,
    readOnlyRootFs: true,
    secretsStripped: true,
    reasonCode,
  });

  if (req.runInAppServer === true) return deny('app_server_execution_forbidden');
  if (req.allowNetwork === true) return deny('network_access_forbidden');
  if (typeof req.genericShellCommand === 'string' && req.genericShellCommand.trim().length > 0) {
    return deny('generic_shell_forbidden');
  }

  // Security v2 (#7, Decision #1): Unrestricted source-code execution modes (C17, ngspice, Python)
  // are server-frozen as qualified=false and CANNOT be unlocked by caller-supplied profile overrides.
  // Only the allowlisted mathematical AST sandbox (scripts/scientific_sandbox.py) is enabled.
  if (UNRESTRICTED_DISCIPLINE_SANDBOX_IDS.has(req.disciplineId)) {
    return deny('unknown_or_unqualified_discipline');
  }

  const profile = Object.prototype.hasOwnProperty.call(profiles, req.disciplineId)
    ? profiles[req.disciplineId]
    : undefined;
  if (!profile || profile.qualified !== true) {
    return deny('unknown_or_unqualified_discipline');
  }
  if (!isValidProfileLimits(profile)) {
    return deny('invalid_resource_limits');
  }

  if (
    !Number.isSafeInteger(req.requestedCpuMs) ||
    !Number.isSafeInteger(req.requestedWallMs) ||
    !Number.isSafeInteger(req.requestedMemoryMb) ||
    req.requestedCpuMs < 1 ||
    req.requestedWallMs < 1 ||
    req.requestedMemoryMb < 16 ||
    req.requestedCpuMs > profile.maxCpuMs ||
    req.requestedWallMs > profile.maxWallMs ||
    req.requestedMemoryMb > profile.maxMemoryMb
  ) {
    return deny('invalid_resource_limits');
  }

  if (
    typeof req.sourceCode !== 'string' ||
    req.sourceCode.trim().length === 0 ||
    req.sourceCode.length > MAX_SOURCE_CHARS ||
    req.sourceCode.includes('\0')
  ) {
    return deny('forbidden_source_construct');
  }

  const patterns: RegExp[] = [...COMMON_FORBIDDEN_PATTERNS];
  if (req.disciplineId === 'c17_compile_test') {
    patterns.push(...C17_FORBIDDEN_PATTERNS);
  } else if (req.disciplineId === 'circuit_lcapy_ngspice') {
    patterns.push(...PYTHON_FORBIDDEN_PATTERNS, ...NGSPICE_FORBIDDEN_PATTERNS);
  } else {
    patterns.push(...PYTHON_FORBIDDEN_PATTERNS);
  }

  for (const pat of patterns) {
    if (pat.test(req.sourceCode)) {
      return deny('forbidden_source_construct');
    }
  }

  return {
    admitted: true,
    executedInAppServer: false,
    networkDisabled: true,
    readOnlyRootFs: true,
    secretsStripped: true,
    reasonCode: 'admitted_isolated_sandbox',
  };
}

/**
 * Codepoint-safe UTF-8 sandbox output sanitizer & truncator (S8-R1-F4):
 * strips NUL/control characters, NEVER splits a multibyte UTF-8 sequence (zero introduced U+FFFD),
 * and guarantees `Buffer.byteLength(result.text, 'utf8') <= maxBytes`.
 */
export function sanitizeDisciplineSandboxOutput(
  raw: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (typeof raw !== 'string') {
    throw new Error('raw output must be a string');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('maxBytes must be a positive safe integer');
  }
  const cleaned = raw.replace(/\0/g, '').replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const buf = Buffer.from(cleaned, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: cleaned, truncated: false };
  }

  // Walk back to a valid UTF-8 codepoint boundary so no multibyte char is truncated mid-sequence
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // If the byte at `end` was the start of a multibyte char that didn't finish before `maxBytes`, `end` is already its start -> slice [0, end)
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}
