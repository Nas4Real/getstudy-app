import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import { extractLatexMathExpressions } from './semantic-normalizer.ts';
import type {
  ValidatedTutorBlock,
  ValidatedTutorProjection,
} from './tutor-output.ts';
import type { AttributionState } from './tutor-types.ts';
import {
  evaluateArithmeticExpression,
  normalizeLatexToAscii,
  verifyArithmeticEqualities,
  type ArithmeticCheckRecord,
} from './verifier/arithmetic.ts';
import {
  containsCourseSpecificClaim,
  countSetOverlap,
  detectContrastiveDefinitionSwap,
  detectCrossLanguageMismatch,
  detectDomainOrConditionAmputation,
  detectNegationContradiction,
  extractContentStems,
  extractMathSymbolsAndNumbers,
  extractSimpleBinaryEquations,
  extractStructuralRefs,
  getBlockPlainText,
  hasOperatorContradiction,
  setsIntersect,
  verifyCitationIntegrity,
} from './verifier/symbolic.ts';

export {
  evaluateArithmeticExpression,
  normalizeLatexToAscii,
  verifyArithmeticEqualities,
  type ArithmeticCheckRecord,
};

export type AcademicIssueCode =
  | 'citation_integrity_mismatch'
  | 'arithmetic_contradiction'
  | 'formula_contradiction'
  | 'ungrounded_source_formula'
  | 'ungrounded_source_claim'
  | 'negation_contradiction'
  | 'condition_amputation'
  | 'definition_swap_contradiction'
  | 'unverified_course_claim_in_general'
  | 'fabricated_identifier_reference'
  | 'course_first_ungrounded'
  | 'general_mode_source_block_forbidden';

export interface AcademicVerificationIssue {
  readonly blockIndex: number;
  readonly code: AcademicIssueCode;
  readonly severity: 'reject' | 'warning';
  readonly detail: string;
}

export interface BlockVerificationSummary {
  readonly blockIndex: number;
  readonly type: ValidatedTutorBlock['type'];
  readonly provenance: ValidatedTutorBlock['provenance'];
  readonly verdict:
    | 'verified_arithmetic'
    | 'supported'
    | 'translation_unverified'
    | 'unverified'
    | 'rejected';
  readonly attributionState?: AttributionState;
  readonly verifiedByServer: boolean;
  readonly arithmeticChecks: readonly ArithmeticCheckRecord[];
  readonly issues: readonly AcademicVerificationIssue[];
}

export interface VerifyAcademicAnswerOptions {
  readonly courseFirst?: boolean;
  readonly question?: string;
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
}

export interface AcademicVerificationReport {
  readonly passed: boolean;
  readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence' | 'validation_failed';
  readonly failureCode: AcademicIssueCode | 'all_blocks_rejected' | null;
  readonly attributionState: AttributionState | null;
  readonly verifiedBlocks: readonly ValidatedTutorBlock[];
  readonly rejectedBlockCount: number;
  readonly verifiedFormulaCount: number;
  readonly verifiedStepCount: number;
  readonly checkedArithmeticCount: number;
  readonly groundedBlockCount: number;
  readonly blockReports: readonly BlockVerificationSummary[];
  readonly issues: readonly AcademicVerificationIssue[];
}

/**
 * Deterministic academic answer & citation verifier layered on top of `validateTutorDraft`.
 *
 * Enforces:
 * 1. Cryptographic & safe-integer codepoint-offset integrity of every citation against canonical spans.
 * 2. Pure recursive-descent numeric arithmetic verification (incl. French decimal commas & transitive chains).
 * 3. Symbolic formula contradiction (operator, operand-order, sign-flip) & variable grounding for `source` formulas.
 * 4. Structural reference verification (blocking fabricated FR/EN Exercise/Theorem/Chapter/Page numbers).
 * 5. Claim-vs-citation stem/symbol overlap verification for `source` claims.
 * 6. `courseFirst` grounding requirement when authorized course spans are present.
 */
export function verifyAcademicAnswer(
  projection: ValidatedTutorProjection,
  canonicalSpans: readonly CanonicalEvidenceSpan[],
  options: VerifyAcademicAnswerOptions = {},
): AcademicVerificationReport {
  const spanMap = new Map<string, CanonicalEvidenceSpan>();
  for (const span of canonicalSpans) {
    validateSpan(span);
    if (spanMap.has(span.id)) {
      throw new Error(`duplicate canonical span id: ${span.id}`);
    }
    spanMap.set(span.id, span);
  }
  if (options.groundingMode === 'general_no_evidence' && spanMap.size > 0) {
    throw new Error('general_no_evidence mode cannot include canonical spans');
  }

  if (projection.status === 'no_evidence' || projection.status === 'insufficient_evidence') {
    return {
      passed: true,
      status: projection.status,
      failureCode: null,
      attributionState: null,
      verifiedBlocks: [],
      rejectedBlockCount: projection.rejectedBlockCount,
      verifiedFormulaCount: 0,
      verifiedStepCount: 0,
      checkedArithmeticCount: 0,
      groundedBlockCount: 0,
      blockReports: [],
      issues: [],
    };
  }

  if (projection.status === 'validation_failed' || projection.blocks.length === 0) {
    return {
      passed: false,
      status: 'validation_failed',
      failureCode: 'all_blocks_rejected',
      attributionState: null,
      verifiedBlocks: [],
      rejectedBlockCount: projection.rejectedBlockCount,
      verifiedFormulaCount: 0,
      verifiedStepCount: 0,
      checkedArithmeticCount: 0,
      groundedBlockCount: 0,
      blockReports: [],
      issues: [],
    };
  }

  const questionRefs = options.question ? extractStructuralRefs(options.question) : new Set<string>();
  const verifiedBlocks: ValidatedTutorBlock[] = [];
  const blockReports: BlockVerificationSummary[] = [];
  const allIssues: AcademicVerificationIssue[] = [];
  let rejectedExtra = 0;
  let verifiedFormulaCount = 0;
  let verifiedStepCount = 0;
  let checkedArithmeticCount = 0;
  let groundedBlockCount = 0;

  for (let i = 0; i < projection.blocks.length; i += 1) {
    const block = projection.blocks[i];
    const blockIssues: AcademicVerificationIssue[] = [];

    // 0. General Mode structural provenance invariant: only provenance='general' with 0 citations and no derivedFrom allowed.
    if (
      options.groundingMode === 'general_no_evidence' &&
      (block.provenance !== 'general' ||
        block.citations.length > 0 ||
        (Array.isArray(block.derivedFrom) && block.derivedFrom.length > 0))
    ) {
      blockIssues.push({
        blockIndex: i,
        code: 'general_mode_source_block_forbidden',
        severity: 'reject',
        detail: 'general_no_evidence mode forbids source/derived/account_receipt blocks, derivedFrom, and citations',
      });
    }

    // 1. Cryptographic & safe-integer offset citation integrity check.
    const citErr = verifyCitationIntegrity(block.citations, spanMap);
    if (citErr) {
      blockIssues.push({
        blockIndex: i,
        code: 'citation_integrity_mismatch',
        severity: 'reject',
        detail: citErr,
      });
    }

    // Q1 fix: Verify claims and formulas strictly against the EXACT cited quote(s)/micro-span(s),
    // NEVER widening to the entire parent passage (parent metadata is used ONLY for printed page labels).
    const exactCitedTexts: string[] = [];
    const allowedRefs = new Set<string>(questionRefs);
    for (const cit of block.citations) {
      exactCitedTexts.push(cit.quote);
      allowedRefs.add(`page:${cit.page}`);
      const parent = spanMap.get(cit.spanId);
      if (parent?.printedLabel) {
        for (const ref of extractStructuralRefs(`page ${parent.printedLabel}`)) {
          allowedRefs.add(ref);
        }
      }
    }
    const exactCitedText = exactCitedTexts.join('\n');
    for (const ref of extractStructuralRefs(exactCitedText)) {
      allowedRefs.add(ref);
    }

    const blockPlainText = getBlockPlainText(block);
    const extractedInlineLatex =
      block.type === 'formula_block' ? [block.latex] : extractLatexMathExpressions(blockPlainText);

    // 2. Arithmetic verification across ALL provenances (formula_block, steps_block, prose, AND inline/display LaTeX).
    let arithmeticChecks: readonly ArithmeticCheckRecord[] = [];
    if (block.type === 'formula_block') {
      arithmeticChecks = verifyArithmeticEqualities(block.latex, true);
    } else if (block.type === 'steps_block') {
      const checks: ArithmeticCheckRecord[] = [];
      for (const step of block.steps) {
        const base = verifyArithmeticEqualities(step, false);
        checks.push(...base);
        const seenExprs = new Set(base.map((c) => c.expression));
        for (const expr of extractLatexMathExpressions(step)) {
          for (const extra of verifyArithmeticEqualities(expr, true)) {
            if (!seenExprs.has(extra.expression)) {
              seenExprs.add(extra.expression);
              checks.push(extra);
            }
          }
        }
      }
      arithmeticChecks = checks;
    } else {
      const base = verifyArithmeticEqualities(blockPlainText, false);
      const checks: ArithmeticCheckRecord[] = [...base];
      const seenExprs = new Set(base.map((c) => c.expression));
      for (const expr of extractedInlineLatex) {
        for (const extra of verifyArithmeticEqualities(expr, true)) {
          if (!seenExprs.has(extra.expression)) {
            seenExprs.add(extra.expression);
            checks.push(extra);
          }
        }
      }
      arithmeticChecks = checks;
    }

    checkedArithmeticCount += arithmeticChecks.length;
    const failedArith = arithmeticChecks.filter(c => !c.valid);
    for (const fail of failedArith) {
      blockIssues.push({
        blockIndex: i,
        code: 'arithmetic_contradiction',
        severity: 'reject',
        detail: `False arithmetic equality "${fail.expression}" (${fail.lhsValue} != ${fail.rhsValue})`,
      });
    }

    // 3. Symbolic formula contradiction & variable grounding across formula_block, inline/display LaTeX, AND plain-text prose equations (Q4 / P1).
    if (block.provenance === 'source' && block.citations.length > 0) {
      const citedEqs = extractSimpleBinaryEquations(exactCitedText);
      const citedSymbols = extractMathSymbolsAndNumbers(exactCitedText);
      const equationCandidates =
        block.type === 'formula_block'
          ? [block.latex]
          : [...extractedInlineLatex, blockPlainText];
      let foundContradiction = false;
      for (const expr of equationCandidates) {
        const formulaEqs = extractSimpleBinaryEquations(expr);
        const contradiction = hasOperatorContradiction(formulaEqs, citedEqs);
        if (contradiction) {
          blockIssues.push({
            blockIndex: i,
            code: 'formula_contradiction',
            severity: 'reject',
            detail: contradiction,
          });
          foundContradiction = true;
          break;
        }
      }
      if (!foundContradiction && block.type === 'formula_block') {
        const formulaSymbols = extractMathSymbolsAndNumbers(block.latex);
        if (formulaSymbols.size > 0 && !setsIntersect(formulaSymbols, citedSymbols)) {
          blockIssues.push({
            blockIndex: i,
            code: 'ungrounded_source_formula',
            severity: 'reject',
            detail: 'Source formula introduces variables/constants absent from its cited excerpts',
          });
        }
      }
    }

    // 3b. F02: Server-enforced provenance check — a model-declared `general` section CANNOT
    // bypass course verification by making uncited claims about the student's PDF/course/professor.
    if (block.provenance === 'general' && block.citations.length === 0) {
      const isPracticeBlock =
        (block.type === 'text_block' || block.type === 'callout_block' || block.type === 'table_block') &&
        block.sectionRole === 'practice';
      const generalCourseRefs =
        options.groundingMode !== 'general_no_evidence' && !isPracticeBlock
          ? [...extractStructuralRefs(blockPlainText)].filter(
              (r) => r.startsWith('page:') || r.startsWith('chapitre:') || r.startsWith('theoreme:'),
            )
          : [];
      if (containsCourseSpecificClaim(blockPlainText) || generalCourseRefs.length > 0) {
        blockIssues.push({
          blockIndex: i,
          code: 'unverified_course_claim_in_general',
          severity: 'reject',
          detail: 'General-labeled block makes an uncited claim about the student course/PDF',
        });
      }
    }

    // 4. Structural reference verification on ALL source & derived blocks (including uncited derived blocks).
    if (block.provenance === 'source' || block.provenance === 'derived') {
      const blockRefs = extractStructuralRefs(blockPlainText);
      for (const ref of blockRefs) {
        if (!allowedRefs.has(ref)) {
          blockIssues.push({
            blockIndex: i,
            code: 'fabricated_identifier_reference',
            severity: 'reject',
            detail: `Unverified structural reference "${ref}" absent from cited course excerpts`,
          });
        }
      }
    }

    // 5. Claim-vs-citation support, negation/condition/definition-swap checks, & F03 cross-language attribution.
    let isCrossLanguageUnverified = false;
    if (
      block.provenance === 'source' &&
      block.type !== 'formula_block' &&
      block.citations.length > 0
    ) {
      const negErr = detectNegationContradiction(blockPlainText, exactCitedText);
      if (negErr) {
        blockIssues.push({
          blockIndex: i,
          code: 'negation_contradiction',
          severity: 'reject',
          detail: negErr,
        });
      }

      const condErr = detectDomainOrConditionAmputation(blockPlainText, exactCitedText);
      if (condErr) {
        blockIssues.push({
          blockIndex: i,
          code: 'condition_amputation',
          severity: 'reject',
          detail: condErr,
        });
      }

      const swapErr = detectContrastiveDefinitionSwap(blockPlainText, exactCitedText);
      if (swapErr) {
        blockIssues.push({
          blockIndex: i,
          code: 'definition_swap_contradiction',
          severity: 'reject',
          detail: swapErr,
        });
      }

      const claimStems = extractContentStems(blockPlainText);
      const citedStems = extractContentStems(exactCitedText);
      const claimSymbols = extractMathSymbolsAndNumbers(blockPlainText);
      const citedSymbols = extractMathSymbolsAndNumbers(exactCitedText);
      const stemOverlap = countSetOverlap(claimStems, citedStems);
      const symOverlap = countSetOverlap(claimSymbols, citedSymbols);
      const totalOverlap = stemOverlap + symOverlap;
      const crossLang = detectCrossLanguageMismatch(blockPlainText, exactCitedText);

      if (crossLang) {
        // F03: Cross-language explanation (e.g. AR/EN/Darija from FR PDF). Source is cryptographically
        // resolved and math/negation checks passed, but translation semantics are explicitly marked unverified.
        isCrossLanguageUnverified = true;
      } else {
        const minRequiredOverlap = claimStems.size >= 4 ? 2 : 1;
        if ((claimStems.size >= 2 || claimSymbols.size >= 2) && totalOverlap < minRequiredOverlap) {
          blockIssues.push({
            blockIndex: i,
            code: 'ungrounded_source_claim',
            severity: 'reject',
            detail: 'Source-attributed block lacks sufficient lexical or symbolic support in its exact cited micro-spans',
          });
        }
      }
    }

    const rejected = blockIssues.some(iss => iss.severity === 'reject');
    allIssues.push(...blockIssues);

    if (rejected) {
      rejectedExtra += 1;
      blockReports.push({
        blockIndex: i,
        type: block.type,
        provenance: block.provenance,
        verdict: 'rejected',
        verifiedByServer: false,
        arithmeticChecks,
        issues: blockIssues,
      });
      continue;
    }

    const verifiedByServer = arithmeticChecks.length > 0 && failedArith.length === 0;
    if (verifiedByServer && block.type === 'formula_block') verifiedFormulaCount += 1;
    if (verifiedByServer && block.type === 'steps_block') verifiedStepCount += 1;
    if (
      (block.provenance === 'source' || block.provenance === 'derived') &&
      block.citations.length > 0
    ) {
      groundedBlockCount += 1;
    }

    const blockAttributionState: AttributionState | undefined = isCrossLanguageUnverified
      ? 'translation_unverified'
      : verifiedByServer
        ? 'computationally_verified'
        : block.citations.length > 0
          ? 'source_supported'
          : undefined;

    const verdict: BlockVerificationSummary['verdict'] = isCrossLanguageUnverified
      ? 'translation_unverified'
      : verifiedByServer
        ? 'verified_arithmetic'
        : block.citations.length > 0
          ? 'supported'
          : 'unverified';

    const taggedBlock: ValidatedTutorBlock =
      blockAttributionState &&
      (block.type === 'text_block' || block.type === 'callout_block' || block.type === 'table_block')
        ? { ...block, attributionState: blockAttributionState }
        : block;

    verifiedBlocks.push(taggedBlock);
    blockReports.push({
      blockIndex: i,
      type: block.type,
      provenance: block.provenance,
      verdict,
      ...(blockAttributionState ? { attributionState: blockAttributionState } : {}),
      verifiedByServer,
      arithmeticChecks,
      issues: blockIssues,
    });
  }

  const totalRejected = projection.rejectedBlockCount + rejectedExtra;

  if (verifiedBlocks.length === 0) {
    const primaryCode = allIssues.find(iss => iss.severity === 'reject')?.code ?? 'all_blocks_rejected';
    return {
      passed: false,
      status: 'validation_failed',
      failureCode: primaryCode,
      attributionState: null,
      verifiedBlocks: [],
      rejectedBlockCount: totalRejected,
      verifiedFormulaCount: 0,
      verifiedStepCount: 0,
      checkedArithmeticCount,
      groundedBlockCount: 0,
      blockReports,
      issues: allIssues,
    };
  }

  // 6. Course-first policy: when authorized course spans exist and courseFirst=true, require >= 1 grounded cited block.
  if (options.courseFirst === true && canonicalSpans.length > 0 && groundedBlockCount === 0) {
    const cfIssue: AcademicVerificationIssue = {
      blockIndex: -1,
      code: 'course_first_ungrounded',
      severity: 'reject',
      detail: 'courseFirst policy requires at least one source or derived block grounded in authorized course excerpts',
    };
    allIssues.push(cfIssue);
    return {
      passed: false,
      status: 'validation_failed',
      failureCode: 'course_first_ungrounded',
      attributionState: null,
      verifiedBlocks: [],
      rejectedBlockCount: totalRejected + verifiedBlocks.length,
      verifiedFormulaCount: 0,
      verifiedStepCount: 0,
      checkedArithmeticCount,
      groundedBlockCount: 0,
      blockReports,
      issues: allIssues,
    };
  }

  const hasTranslationUnverified = blockReports.some((r) => r.attributionState === 'translation_unverified');
  const hasCompVerified = blockReports.some((r) => r.attributionState === 'computationally_verified');
  const hasSourceSupported = blockReports.some((r) => r.attributionState === 'source_supported');
  const overallAttributionState: AttributionState | null = hasTranslationUnverified
    ? 'translation_unverified'
    : hasCompVerified
      ? 'computationally_verified'
      : hasSourceSupported
        ? 'source_supported'
        : groundedBlockCount > 0
          ? 'source_resolved'
          : null;

  return {
    passed: true,
    status: totalRejected > 0 || projection.truncated === true ? 'partial' : 'completed',
    failureCode: null,
    attributionState: overallAttributionState,
    verifiedBlocks,
    rejectedBlockCount: totalRejected,
    verifiedFormulaCount,
    verifiedStepCount,
    checkedArithmeticCount,
    groundedBlockCount,
    blockReports,
    issues: allIssues,
  };
}

