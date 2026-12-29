import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import type {
  ValidatedTutorBlock,
  ValidatedTutorProjection,
} from './tutor-output.ts';
import {
  evaluateArithmeticExpression,
  normalizeLatexToAscii,
  verifyArithmeticEqualities,
  type ArithmeticCheckRecord,
} from './verifier/arithmetic.ts';
import {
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
  readonly verdict: 'verified_arithmetic' | 'supported' | 'unverified' | 'rejected';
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

    const citedSpanTexts: string[] = [];
    const allowedRefs = new Set<string>(questionRefs);
    for (const cit of block.citations) {
      citedSpanTexts.push(cit.quote);
      allowedRefs.add(`page:${cit.page}`);
      const parent = spanMap.get(cit.spanId);
      if (parent) {
        citedSpanTexts.push(parent.quote);
        if (parent.printedLabel) {
          for (const ref of extractStructuralRefs(`page ${parent.printedLabel}`)) {
            allowedRefs.add(ref);
          }
        }
      }
    }
    const combinedCitedText = citedSpanTexts.join('\n');
    for (const ref of extractStructuralRefs(combinedCitedText)) {
      allowedRefs.add(ref);
    }

    // 2. Arithmetic verification across formula_block, steps_block, and prose blocks.
    let arithmeticChecks: readonly ArithmeticCheckRecord[] = [];
    if (block.type === 'formula_block') {
      arithmeticChecks = verifyArithmeticEqualities(block.latex, true);
    } else if (block.type === 'steps_block') {
      const checks: ArithmeticCheckRecord[] = [];
      for (const step of block.steps) {
        checks.push(...verifyArithmeticEqualities(step, false));
      }
      arithmeticChecks = checks;
    } else {
      arithmeticChecks = verifyArithmeticEqualities(getBlockPlainText(block), false);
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

    // 3. Symbolic formula contradiction & variable grounding on source formula blocks.
    if (block.type === 'formula_block' && block.provenance === 'source' && block.citations.length > 0) {
      const formulaEqs = extractSimpleBinaryEquations(block.latex);
      const citedEqs = extractSimpleBinaryEquations(combinedCitedText);
      const contradiction = hasOperatorContradiction(formulaEqs, citedEqs);
      if (contradiction) {
        blockIssues.push({
          blockIndex: i,
          code: 'formula_contradiction',
          severity: 'reject',
          detail: contradiction,
        });
      } else {
        const formulaSymbols = extractMathSymbolsAndNumbers(block.latex);
        const citedSymbols = extractMathSymbolsAndNumbers(combinedCitedText);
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

    // 4. Structural reference verification on ALL source & derived blocks (including uncited derived blocks).
    if (block.provenance === 'source' || block.provenance === 'derived') {
      const blockRefs = extractStructuralRefs(getBlockPlainText(block));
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

    // 5. Claim-vs-citation overlap check on source prose/step/callout blocks.
    if (
      block.provenance === 'source' &&
      block.type !== 'formula_block' &&
      block.citations.length > 0
    ) {
      const blockText = getBlockPlainText(block);
      const claimStems = extractContentStems(blockText);
      const citedStems = extractContentStems(combinedCitedText);
      const claimSymbols = extractMathSymbolsAndNumbers(blockText);
      const citedSymbols = extractMathSymbolsAndNumbers(combinedCitedText);
      const hasOverlap =
        setsIntersect(claimStems, citedStems) || setsIntersect(claimSymbols, citedSymbols);
      if ((claimStems.size >= 2 || claimSymbols.size >= 2) && !hasOverlap) {
        blockIssues.push({
          blockIndex: i,
          code: 'ungrounded_source_claim',
          severity: 'reject',
          detail: 'Source-attributed block has zero lexical or symbolic overlap with its cited excerpts',
        });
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

    const verdict: BlockVerificationSummary['verdict'] = verifiedByServer
      ? 'verified_arithmetic'
      : block.citations.length > 0
        ? 'supported'
        : 'unverified';

    verifiedBlocks.push(block);
    blockReports.push({
      blockIndex: i,
      type: block.type,
      provenance: block.provenance,
      verdict,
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

  return {
    passed: true,
    status: totalRejected > 0 ? 'partial' : 'completed',
    failureCode: null,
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

