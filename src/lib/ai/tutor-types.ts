/**
 * Pure zero-dependency DTOs shared across client components, workspace adapters,
 * and server AI runtime modules. Keeping this leaf free of Node.js or database
 * imports prevents circular imports and server-to-client bundle leaks.
 */

export type ClaimProvenance = 'source' | 'general' | 'derived' | 'account_receipt';
export type AttributionState =
  | 'source_resolved'
  | 'source_supported'
  | 'translation_unverified'
  | 'computationally_verified'
  | 'independently_verified';
export type TutorSectionRole = 'practice' | 'callout';
export type CalloutVariant = 'tip' | 'warning' | 'note';
export type TableColumnAlign = 'left' | 'center' | 'right';
export type VariationDerivativeMark = '0' | '||' | 'undef' | '';
export type VariationDerivativeSign = '+' | '-' | '0' | 'undef';
export type VariationTrend = 'up' | 'down' | 'const' | 'undef';
export type VariationVerticalAlign = 'top' | 'middle' | 'bottom';
export type PlotSeriesTone = 'primary' | 'secondary' | 'accent' | 'muted';
export type PlotSeriesStyle = 'solid' | 'dashed';
export type PlotAnnotationKind = 'point' | 'vertical_asymptote' | 'horizontal_asymptote';
export type PlotCoordinateTuple = readonly [number, number];

export interface VariationTablePoint {
  readonly x: string;
  readonly derivativeMark?: VariationDerivativeMark;
  readonly discontinuous?: boolean;
  readonly value?: string;
  readonly leftValue?: string;
  readonly rightValue?: string;
  readonly verticalAlign?: VariationVerticalAlign;
}

export interface VariationTableInterval {
  readonly derivativeSign?: VariationDerivativeSign;
  readonly trend: VariationTrend;
}

export interface PlotSeries {
  readonly label: string;
  readonly tone?: PlotSeriesTone;
  readonly style?: PlotSeriesStyle;
  readonly points: readonly (PlotCoordinateTuple | null)[];
}

export interface PlotAnnotation {
  readonly kind: PlotAnnotationKind;
  readonly x?: number;
  readonly y?: number;
  readonly label: string;
}

export interface ValidatedTableBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'table_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly caption?: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly align?: readonly TableColumnAlign[];
  readonly citations: readonly VerifiedCitation[];
  readonly sectionRole?: TutorSectionRole;
  readonly attributionState?: AttributionState;
}

export interface ValidatedVariationTableBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'variation_table_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly title?: string;
  readonly variable: string;
  readonly functionLabel: string;
  readonly derivativeLabel?: string;
  readonly points: readonly VariationTablePoint[];
  readonly intervals: readonly VariationTableInterval[];
  readonly citations: readonly VerifiedCitation[];
}

export interface ValidatedPlotBlock {
  readonly id?: string;
  readonly derivedFrom?: readonly string[];
  readonly type: 'plot_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly title?: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly xDomain: readonly [number, number];
  readonly yDomain: readonly [number, number];
  readonly series: readonly PlotSeries[];
  readonly annotations?: readonly PlotAnnotation[];
  readonly citations: readonly VerifiedCitation[];
}

export interface VerifiedCitation {
  readonly spanId: string;
  readonly microSpanId?: string;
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
  readonly sectionRole?: TutorSectionRole;
  readonly attributionState?: AttributionState;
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
  readonly sectionRole?: TutorSectionRole;
  readonly attributionState?: AttributionState;
}

export type ValidatedTutorBlock =
  | ValidatedTextBlock
  | ValidatedFormulaBlock
  | ValidatedStepsBlock
  | ValidatedCalloutBlock
  | ValidatedTableBlock
  | ValidatedVariationTableBlock
  | ValidatedPlotBlock;

export function formatTutorBlockPlainText(block: ValidatedTutorBlock): string {
  switch (block.type) {
    case 'text_block':
      return block.text;
    case 'formula_block':
      return block.units ? `${block.latex} ${block.units}` : block.latex;
    case 'steps_block':
      return block.steps.join('\n');
    case 'callout_block':
      return `${block.title} ${block.text}`;
    case 'table_block': {
      const lines: string[] = [];
      if (block.caption) lines.push(block.caption);
      lines.push(block.headers.join(' | '));
      for (const row of block.rows) {
        lines.push(row.join(' | '));
      }
      return lines.join('\n');
    }
    case 'variation_table_block': {
      const parts: string[] = [];
      if (block.title) parts.push(block.title);
      parts.push(`${block.variable}: ${block.points.map((p) => p.x).join(', ')}`);
      if (block.derivativeLabel || block.intervals.some((iv) => iv.derivativeSign)) {
        const dLabel = block.derivativeLabel ?? `${block.functionLabel}'`;
        parts.push(
          `${dLabel}: ${block.intervals.map((iv) => iv.derivativeSign ?? '').filter(Boolean).join(', ')}`,
        );
      }
      const valTokens = block.points.map((p) => {
        if (p.discontinuous) {
          return [p.leftValue, '||', p.rightValue].filter(Boolean).join(' ');
        }
        return p.value ?? '';
      });
      parts.push(
        `${block.functionLabel}: ${valTokens.filter(Boolean).join(', ')} (${block.intervals.map((iv) => iv.trend).join(', ')})`,
      );
      return parts.join('\n');
    }
    case 'plot_block': {
      const parts: string[] = [];
      if (block.title) parts.push(block.title);
      parts.push(
        `${block.xLabel} in [${block.xDomain[0]}, ${block.xDomain[1]}], ${block.yLabel} in [${block.yDomain[0]}, ${block.yDomain[1]}]`,
      );
      parts.push(`Series: ${block.series.map((s) => s.label).join(', ')}`);
      if (block.annotations && block.annotations.length > 0) {
        parts.push(`Annotations: ${block.annotations.map((a) => a.label).join(', ')}`);
      }
      return parts.join('\n');
    }
  }
}

export type PublicFallbackReason =
  | 'ai_disabled'
  | 'budget_limit'
  | 'verification_fallback'
  | 'output_format_fallback'
  | 'rate_limited'
  | 'no_evidence'
  | 'temporarily_unavailable';

export type ProviderOutcome = 'ok' | 'http_error' | 'timeout' | 'rate_limited' | 'not_called';
export type FinancialOutcome = 'settled' | 'released' | 'quarantined' | 'not_reserved';
export type ValidationOutcome =
  | 'passed'
  | 'failed_schema'
  | 'failed_citations'
  | 'failed_academic'
  | 'not_reached';
export type StudentOutcome = 'generated_answer' | 'abstained' | 'fallback_excerpts' | 'error';

export interface AskStageRecord {
  readonly stage: string;
  readonly executed: boolean;
  readonly ms: number | null;
  readonly ok: boolean;
}

export type VerificationBadgeScope =
  | 'none'
  | 'v1_arithmetic_only'
  | 'v2_independently_checked';

export type V83VerificationLabel =
  | 'independently_checked'
  | 'partially_checked'
  | 'course_grounded_answer'
  | 'verification_inconclusive';

export interface V83VerificationBadgeInfo {
  readonly labelKey: V83VerificationLabel;
  readonly label: string;
  readonly disclaimer: string;
  readonly tone: 'emerald' | 'sky' | 'zinc' | 'amber';
}

export interface ScopedVerificationSummary {
  readonly passed: boolean;
  readonly scope?: VerificationBadgeScope;
  readonly v83Label?: V83VerificationLabel;
  readonly verifiedFormulaCount: number;
  readonly verifiedStepCount: number;
}

const V83_BADGE_INFO: Readonly<Record<V83VerificationLabel, V83VerificationBadgeInfo>> = {
  independently_checked: {
    labelKey: 'independently_checked',
    label: 'Independently checked',
    disclaimer: 'Specified checks and independent critic completed. Not a guarantee of correctness.',
    tone: 'emerald',
  },
  partially_checked: {
    labelKey: 'partially_checked',
    label: 'Partially checked',
    disclaimer: 'Bounded automated checks ran on parts of this solution, but independent verification did not complete.',
    tone: 'sky',
  },
  course_grounded_answer: {
    labelKey: 'course_grounded_answer',
    label: 'Course-grounded answer',
    disclaimer: 'Grounded in your verified course excerpts with no automated STEM check.',
    tone: 'zinc',
  },
  verification_inconclusive: {
    labelKey: 'verification_inconclusive',
    label: 'Verification inconclusive',
    disclaimer: 'Automated verification could not confirm this answer. Review carefully against your course notes.',
    tone: 'amber',
  },
};

export function getV83VerificationBadgeInfo(label: V83VerificationLabel): V83VerificationBadgeInfo {
  return V83_BADGE_INFO[label] ?? V83_BADGE_INFO.verification_inconclusive;
}

export function deriveV83VerificationLabelFromSummary(
  verification: ScopedVerificationSummary,
): V83VerificationLabel {
  if (verification.v83Label && verification.v83Label in V83_BADGE_INFO) {
    return verification.v83Label;
  }
  const formulas = Math.max(0, Math.trunc(verification.verifiedFormulaCount || 0));
  const steps = Math.max(0, Math.trunc(verification.verifiedStepCount || 0));
  if (verification.scope === 'v2_independently_checked' && verification.passed) {
    return 'independently_checked';
  }
  if (!verification.passed) {
    return 'verification_inconclusive';
  }
  if (formulas + steps > 0 || verification.scope === 'v1_arithmetic_only') {
    return 'partially_checked';
  }
  return 'course_grounded_answer';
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

export type TutorGroundingMode = 'course_grounded' | 'general_no_evidence';

/**
 * Authoritative server/ledger retry disposition (F06 / F10 / A10).
 * The browser NEVER infers billing eligibility from HTTP status codes or timeouts.
 */
export type ServerRetryDisposition =
  | 'proven_unbilled'
  | 'uncertain_replay'
  | 'billed_unrecoverable_new_attempt'
  | 'billed_explicit_new_attempt'
  | 'not_retryable';

export type AskGenerationResult =
  | {
      readonly mode: 'generated';
      readonly groundingMode?: TutorGroundingMode;
      readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence';
      readonly modelRevision: string;
      readonly provider: string;
      readonly usedBackup: boolean;
      readonly blocks: readonly ValidatedTutorBlock[];
      readonly abstentionReason?: string | null;
      readonly verification: ScopedVerificationSummary;
      readonly attributionState?: AttributionState | null;
      readonly truncated?: boolean;
      readonly continueEligible?: boolean;
    }
  | {
      readonly mode: 'fallback_excerpts_only';
      readonly groundingMode?: TutorGroundingMode;
      readonly reason: PublicFallbackReason;
      readonly retryDisposition?: ServerRetryDisposition;
      readonly idempotencyConflict?: boolean;
      readonly authorizationRevoked?: boolean;
      readonly authorizationRevokedReason?: string;
      readonly evidenceTruncated?: boolean;
      readonly droppedCitationCount?: number;
    };
