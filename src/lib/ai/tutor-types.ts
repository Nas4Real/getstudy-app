/**
 * Pure zero-dependency DTOs shared across client components, workspace adapters,
 * and server AI runtime modules. Keeping this leaf free of Node.js or database
 * imports prevents circular imports and server-to-client bundle leaks.
 */

export type ClaimProvenance = 'source' | 'general' | 'derived' | 'account_receipt';
export type CalloutVariant = 'tip' | 'warning' | 'note';

export interface VerifiedCitation {
  readonly spanId: string;
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly representationId?: string;
  readonly representationDigest?: string;
  readonly page: number;
  readonly quote: string;
  readonly start: number;
  readonly end: number;
  readonly sourceSha256: string;
  readonly quoteSha256: string;
  readonly parser: string;
}

export interface ValidatedTextBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'text_block';
  readonly provenance: ClaimProvenance;
  readonly text: string;
  readonly citations: readonly VerifiedCitation[];
  readonly snapshotSha256?: string;
}

export interface ValidatedFormulaBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'formula_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly latex: string;
  readonly units?: string;
  readonly verified: false;
  readonly citations: readonly VerifiedCitation[];
}

export interface ValidatedStepsBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'steps_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly steps: readonly string[];
  readonly verified: false;
  readonly citations: readonly VerifiedCitation[];
}

export interface ValidatedCalloutBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'callout_block';
  readonly provenance: ClaimProvenance;
  readonly variant: CalloutVariant;
  readonly title: string;
  readonly text: string;
  readonly citations: readonly VerifiedCitation[];
  readonly snapshotSha256?: string;
}

export type ValidatedTutorBlock =
  | ValidatedTextBlock
  | ValidatedFormulaBlock
  | ValidatedStepsBlock
  | ValidatedCalloutBlock;

export type PublicFallbackReason =
  | 'ai_disabled'
  | 'budget_limit'
  | 'verification_fallback'
  | 'no_evidence'
  | 'temporarily_unavailable';

export type VerificationBadgeScope =
  | 'none'
  | 'v1_arithmetic_only'
  | 'v2_independently_checked';

export interface ScopedVerificationSummary {
  readonly passed: boolean;
  readonly scope?: VerificationBadgeScope;
  readonly verifiedFormulaCount: number;
  readonly verifiedStepCount: number;
}

export function formatScopedVerificationLabel(verification: ScopedVerificationSummary): string {
  const formulas = Math.max(0, Math.trunc(verification.verifiedFormulaCount || 0));
  const steps = Math.max(0, Math.trunc(verification.verifiedStepCount || 0));
  if (verification.scope === 'v2_independently_checked' && verification.passed) {
    return `Independently checked · ${formulas} formulas · ${steps} steps`;
  }
  if (formulas + steps > 0) {
    return `Course-cited draft · V1 arithmetic checks only (${formulas} formulas · ${steps} steps · not proof-verified)`;
  }
  return 'Course-cited draft · No automated math/proof check';
}

export type AskGenerationResult =
  | {
      readonly mode: 'generated';
      readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence';
      readonly modelRevision: string;
      readonly provider: string;
      readonly usedBackup: boolean;
      readonly blocks: readonly ValidatedTutorBlock[];
      readonly abstentionReason?: string | null;
      readonly verification: ScopedVerificationSummary;
    }
  | {
      readonly mode: 'fallback_excerpts_only';
      readonly reason: PublicFallbackReason;
      readonly idempotencyConflict?: boolean;
      readonly authorizationRevoked?: boolean;
      readonly authorizationRevokedReason?: string;
      readonly evidenceTruncated?: boolean;
      readonly droppedCitationCount?: number;
    };
