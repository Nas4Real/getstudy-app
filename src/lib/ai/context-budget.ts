/**
 * GetStudy AI V8.3 — Joint Solver + Critic Serialized Context Fit Preflight (F04 / T2.4).
 *
 * Pure, zero-I/O budget evaluator enforcing:
 *   1. Pre-dispatch joint feasibility across solver AND critic envelopes (never checking
 *      solver and critic fixed prefixes in isolation while ignoring draft + visual media +
 *      serialization overhead + critic output headroom).
 *   2. Exact post-draft serialized revalidation prior to critic dispatch.
 *   3. Fail-closed refusal (`checker_context_exceeded`) with zero silent truncation of
 *      mandatory evidence, original question, assumptions, or obligations.
 */

export interface JointContextPreflightInput {
  /** Total normalized context units required by the solver (prompt + evidence + solver output). */
  readonly solverNeedUnits: number;
  /** Maximum context window capacity of the solver endpoint. */
  readonly solverCapUnits: number;
  /** Critic fixed instructions + original question + mandatory evidence + assumptions + tool receipts. */
  readonly criticFixedUnits: number;
  /** Maximum meaningful visible solver answer budget that the critic must inspect in full. */
  readonly maxVisibleDraftUnits: number;
  /** Visual media units (original page/crop images) required by the critic / visual checker. */
  readonly visualMediaUnits: number;
  /** Reserved output headroom for the critic's structured JSON findings and receipts. */
  readonly criticOutputHeadroomUnits: number;
  /** Optional explicit serialization/framing overhead units for critic dispatch (default 0). */
  readonly serializationOverheadUnits?: number;
  /** Maximum context window capacity of the critic endpoint. */
  readonly criticCapUnits: number;
  /** Optional hard cap on visual media units alone (if endpoint imposes a media-unit ceiling). */
  readonly maxVisualMediaUnits?: number;
}

export type JointContextFailureCode =
  | 'invalid_budget_input'
  | 'solver_context_exceeded'
  | 'critic_fixed_context_exceeded'
  | 'visual_media_budget_exceeded'
  | 'checker_context_exceeded';

export type JointContextPreflightResult =
  | {
      readonly ok: true;
      readonly solverNeedUnits: number;
      readonly solverHeadroomUnits: number;
      readonly criticJointUnits: number;
      readonly criticHeadroomUnits: number;
      readonly visualMediaUnits: number;
      readonly silentTruncationForbidden: true;
    }
  | {
      readonly ok: false;
      readonly code: JointContextFailureCode;
      readonly action: 'reject_invalid' | 'narrow_scope_or_abstain';
      readonly solverNeedUnits: number;
      readonly criticJointUnits: number;
      readonly overflowUnits: number;
      readonly silentTruncationForbidden: true;
    };

export interface PostDraftCriticBudgetInput {
  readonly criticSystemInstructions: string;
  readonly originalQuestion: string;
  readonly mandatoryEvidenceTexts: readonly string[];
  readonly assumptionsText?: string;
  readonly toolReceiptsText?: string;
  readonly visibleDraftText: string;
  readonly visualMediaUnits: number;
  readonly criticOutputHeadroomUnits: number;
  readonly criticCapUnits: number;
  readonly maxVisualMediaUnits?: number;
  /** Optional exact provider tokenizer; defaults to conservative UTF-8 byte ceiling estimator. */
  readonly estimateTextUnits?: (serializedText: string) => number;
}

export type PostDraftCriticBudgetResult =
  | {
      readonly ok: true;
      readonly serializedByteLength: number;
      readonly textUnits: number;
      readonly visualMediaUnits: number;
      readonly totalCriticUnits: number;
      readonly headroomUnits: number;
      readonly silentTruncationForbidden: true;
    }
  | {
      readonly ok: false;
      readonly code: 'invalid_budget_input' | 'visual_media_budget_exceeded' | 'checker_context_exceeded';
      readonly action: 'reject_invalid' | 'narrow_scope_or_abstain';
      readonly serializedByteLength: number;
      readonly textUnits: number;
      readonly totalCriticUnits: number;
      readonly overflowUnits: number;
      readonly silentTruncationForbidden: true;
    };

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isPosSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * Deterministic worst-case fallback unit estimator (1 unit per UTF-8 byte)
 * used when an exact provider tokenizer is not injected. Byte-level BPE tokenizers
 * emit at most 1 token per UTF-8 byte, so this upper bound fails closed even on
 * dense alternating symbols/digits or multi-byte UTF-8 payloads (#23, F-0f4f89d8a0).
 */
export function estimateConservativeTextUnits(text: string): number {
  if (!text) return 0;
  return new TextEncoder().encode(text).length;
}

/**
 * Pre-dispatch joint context feasibility check across solver AND critic envelopes.
 * Rejects any plan where solver fits but critic + draft + visual media + output headroom
 * would exceed the critic cap (preventing post-hoc truncation or wasted solver spend).
 */
export function evaluateJointContextPreflight(
  input: JointContextPreflightInput,
): JointContextPreflightResult {
  const overhead = input.serializationOverheadUnits ?? 0;
  const maxMedia = input.maxVisualMediaUnits;

  if (
    !isNonNegSafeInt(input.solverNeedUnits) ||
    !isPosSafeInt(input.solverCapUnits) ||
    !isNonNegSafeInt(input.criticFixedUnits) ||
    !isNonNegSafeInt(input.maxVisibleDraftUnits) ||
    !isNonNegSafeInt(input.visualMediaUnits) ||
    !isNonNegSafeInt(input.criticOutputHeadroomUnits) ||
    !isNonNegSafeInt(overhead) ||
    !isPosSafeInt(input.criticCapUnits) ||
    (maxMedia !== undefined && !isNonNegSafeInt(maxMedia))
  ) {
    return {
      ok: false,
      code: 'invalid_budget_input',
      action: 'reject_invalid',
      solverNeedUnits: 0,
      criticJointUnits: 0,
      overflowUnits: 0,
      silentTruncationForbidden: true,
    };
  }

  const criticJointUnits =
    input.criticFixedUnits +
    input.maxVisibleDraftUnits +
    input.visualMediaUnits +
    overhead +
    input.criticOutputHeadroomUnits;
  if (!Number.isSafeInteger(criticJointUnits)) {
    return {
      ok: false,
      code: 'invalid_budget_input',
      action: 'reject_invalid',
      solverNeedUnits: 0,
      criticJointUnits: 0,
      overflowUnits: 0,
      silentTruncationForbidden: true,
    };
  }

  if (input.solverNeedUnits > input.solverCapUnits) {
    return {
      ok: false,
      code: 'solver_context_exceeded',
      action: 'narrow_scope_or_abstain',
      solverNeedUnits: input.solverNeedUnits,
      criticJointUnits,
      overflowUnits: input.solverNeedUnits - input.solverCapUnits,
      silentTruncationForbidden: true,
    };
  }

  if (maxMedia !== undefined && input.visualMediaUnits > maxMedia) {
    return {
      ok: false,
      code: 'visual_media_budget_exceeded',
      action: 'narrow_scope_or_abstain',
      solverNeedUnits: input.solverNeedUnits,
      criticJointUnits,
      overflowUnits: input.visualMediaUnits - maxMedia,
      silentTruncationForbidden: true,
    };
  }

  if (input.criticFixedUnits > input.criticCapUnits) {
    return {
      ok: false,
      code: 'critic_fixed_context_exceeded',
      action: 'narrow_scope_or_abstain',
      solverNeedUnits: input.solverNeedUnits,
      criticJointUnits,
      overflowUnits: input.criticFixedUnits - input.criticCapUnits,
      silentTruncationForbidden: true,
    };
  }

  if (criticJointUnits > input.criticCapUnits) {
    return {
      ok: false,
      code: 'checker_context_exceeded',
      action: 'narrow_scope_or_abstain',
      solverNeedUnits: input.solverNeedUnits,
      criticJointUnits,
      overflowUnits: criticJointUnits - input.criticCapUnits,
      silentTruncationForbidden: true,
    };
  }

  return {
    ok: true,
    solverNeedUnits: input.solverNeedUnits,
    solverHeadroomUnits: input.solverCapUnits - input.solverNeedUnits,
    criticJointUnits,
    criticHeadroomUnits: input.criticCapUnits - criticJointUnits,
    visualMediaUnits: input.visualMediaUnits,
    silentTruncationForbidden: true,
  };
}

/**
 * Exact post-draft serialized revalidation prior to critic dispatch.
 * Serializes the exact JSON payload (instructions + original question + all mandatory evidence +
 * assumptions + tool receipts + entire visible solver draft) with zero truncation and rejects
 * oversized drafts cleanly (`checker_context_exceeded`).
 */
export function revalidatePostDraftCriticBudget(
  input: PostDraftCriticBudgetInput,
): PostDraftCriticBudgetResult {
  if (
    typeof input.criticSystemInstructions !== 'string' ||
    typeof input.originalQuestion !== 'string' ||
    !Array.isArray(input.mandatoryEvidenceTexts) ||
    !input.mandatoryEvidenceTexts.every((s) => typeof s === 'string') ||
    typeof input.visibleDraftText !== 'string' ||
    (input.assumptionsText !== undefined && typeof input.assumptionsText !== 'string') ||
    (input.toolReceiptsText !== undefined && typeof input.toolReceiptsText !== 'string') ||
    !isNonNegSafeInt(input.visualMediaUnits) ||
    !isNonNegSafeInt(input.criticOutputHeadroomUnits) ||
    !isPosSafeInt(input.criticCapUnits) ||
    (input.maxVisualMediaUnits !== undefined && !isNonNegSafeInt(input.maxVisualMediaUnits))
  ) {
    return {
      ok: false,
      code: 'invalid_budget_input',
      action: 'reject_invalid',
      serializedByteLength: 0,
      textUnits: 0,
      totalCriticUnits: 0,
      overflowUnits: 0,
      silentTruncationForbidden: true,
    };
  }

  const serializedPayload = JSON.stringify({
    system: input.criticSystemInstructions,
    question: input.originalQuestion,
    evidence: input.mandatoryEvidenceTexts,
    assumptions: input.assumptionsText ?? '',
    toolReceipts: input.toolReceiptsText ?? '',
    visibleDraft: input.visibleDraftText,
  });

  const serializedByteLength = new TextEncoder().encode(serializedPayload).length;
  const estimator = input.estimateTextUnits ?? estimateConservativeTextUnits;
  const textUnits = estimator(serializedPayload);
  if (!isNonNegSafeInt(textUnits)) {
    return {
      ok: false,
      code: 'invalid_budget_input',
      action: 'reject_invalid',
      serializedByteLength,
      textUnits: 0,
      totalCriticUnits: 0,
      overflowUnits: 0,
      silentTruncationForbidden: true,
    };
  }

  const totalCriticUnits = textUnits + input.visualMediaUnits + input.criticOutputHeadroomUnits;

  if (input.maxVisualMediaUnits !== undefined && input.visualMediaUnits > input.maxVisualMediaUnits) {
    return {
      ok: false,
      code: 'visual_media_budget_exceeded',
      action: 'narrow_scope_or_abstain',
      serializedByteLength,
      textUnits,
      totalCriticUnits,
      overflowUnits: input.visualMediaUnits - input.maxVisualMediaUnits,
      silentTruncationForbidden: true,
    };
  }

  if (totalCriticUnits > input.criticCapUnits) {
    return {
      ok: false,
      code: 'checker_context_exceeded',
      action: 'narrow_scope_or_abstain',
      serializedByteLength,
      textUnits,
      totalCriticUnits,
      overflowUnits: totalCriticUnits - input.criticCapUnits,
      silentTruncationForbidden: true,
    };
  }

  return {
    ok: true,
    serializedByteLength,
    textUnits,
    visualMediaUnits: input.visualMediaUnits,
    totalCriticUnits,
    headroomUnits: input.criticCapUnits - totalCriticUnits,
    silentTruncationForbidden: true,
  };
}
