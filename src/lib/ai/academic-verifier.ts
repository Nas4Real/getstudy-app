import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import type {
  ValidatedTutorBlock,
  ValidatedTutorProjection,
  VerifiedCitation,
} from './tutor-output.ts';

export type AcademicIssueCode =
  | 'citation_integrity_mismatch'
  | 'arithmetic_contradiction'
  | 'formula_contradiction'
  | 'ungrounded_source_formula'
  | 'ungrounded_source_claim'
  | 'fabricated_identifier_reference'
  | 'course_first_ungrounded';

export interface AcademicVerificationIssue {
  readonly blockIndex: number;
  readonly code: AcademicIssueCode;
  readonly severity: 'reject' | 'warning';
  readonly detail: string;
}

export interface ArithmeticCheckRecord {
  readonly expression: string;
  readonly lhsValue: number;
  readonly rhsValue: number;
  readonly valid: boolean;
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

const MAX_ARITH_TOKENS = 128;
const MAX_ARITH_NESTING = 24;
const MAX_EXPONENT_ABS = 50;
const MAX_FINITE_MAGNITUDE = 1e15;

const STOPWORDS = new Set<string>([
  // French
  'les', 'des', 'une', 'est', 'sont', 'dans', 'pour', 'par', 'avec', 'sans', 'sur', 'sous',
  'que', 'qui', 'quoi', 'dont', 'mais', 'donc', 'alors', 'car', 'comme', 'plus', 'moins',
  'tres', 'tout', 'tous', 'toute', 'toutes', 'cette', 'cet', 'ces', 'son', 'ses', 'leur',
  'leurs', 'notre', 'votre', 'nous', 'vous', 'ils', 'elles', 'elle', 'aux', 'etre', 'avoir',
  'fait', 'peut', 'doit', 'entre', 'ainsi', 'selon', 'apres', 'avant', 'cours', 'd', 'l',
  // English
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'was',
  'were', 'been', 'have', 'has', 'had', 'not', 'but', 'into', 'onto', 'over', 'under',
  'then', 'than', 'when', 'where', 'which', 'what', 'while', 'can', 'will', 'may', 'must',
  'course', 'your', 'our', 'their', 'its', 'also', 'only',
]);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function foldAccentLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function extractContentStems(text: string): Set<string> {
  const folded = foldAccentLower(text);
  const tokens = folded.match(/[a-z0-9]+/g) ?? [];
  const stems = new Set<string>();
  for (const tok of tokens) {
    if (tok.length < 3 || STOPWORDS.has(tok)) continue;
    const stem = tok.length >= 5 && tok.endsWith('s') ? tok.slice(0, -1) : tok;
    stems.add(stem);
    if (stem.length >= 6) stems.add(stem.slice(0, 5));
  }
  return stems;
}

function extractMathSymbolsAndNumbers(text: string): Set<string> {
  const normalized = normalizeLatexToAscii(text);
  const out = new Set<string>();
  for (const m of normalized.matchAll(/\b\d+(?:[.,]\d+)?\b/g)) {
    out.add(m[0].replace(',', '.'));
  }
  for (const m of normalized.matchAll(/(?:^|[^a-zA-Z])([A-Za-z](?:_[A-Za-z0-9]+)?)(?=\s*[=+\-*/^)(,]|$)/g)) {
    const sym = m[1];
    if (sym.length === 1 && !/[a-z]/.test(sym)) {
      out.add(sym);
    } else if (sym.includes('_')) {
      out.add(sym);
    }
  }
  for (const m of normalized.matchAll(/(?:[=+\-*/^]\s*)([A-Za-z])(?![A-Za-z])|(?<![A-Za-z])([A-Za-z])(?=\s*[=+\-*/^])/g)) {
    const v = m[1] ?? m[2];
    if (v) out.add(v);
  }
  return out;
}

/**
 * Normalizes a safe subset of LaTeX math notation into plain ASCII math syntax for
 * deterministic arithmetic & symbolic equation comparison.
 */
export function normalizeLatexToAscii(raw: string): string {
  let s = raw
    .replace(/\u2212|\u2013|\u2014/g, '-')
    .replace(/\u00d7|\u00b7|\u22c5/g, '*')
    .replace(/\u00f7/g, '/')
    .replace(/(\d)\s*\{\s*,\s*\}\s*(\d)/g, '$1.$2')
    .replace(/\\left\b|\\right\b|\\,|\\;|\\:|\\!|\\quad\b|\\qquad\b/g, ' ')
    .replace(/\\(?:cdot|times)\b/g, '*')
    .replace(/\\div\b/g, '/')
    .replace(/\\pi\b/g, 'pi')
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, ' $1 ');

  // Iteratively expand non-nested \frac{num}{den} and \sqrt{arg} up to 8 bounded passes.
  for (let pass = 0; pass < 8; pass += 1) {
    const next = s
      .replace(/\\(?:d|t)?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '(($1)/($2))')
      .replace(/\\sqrt\s*\{([^{}]+)\}/g, 'sqrt($1)');
    if (next === s) break;
    s = next;
  }

  // Normalize simple braced exponents like 3^{2} -> 3^(2)
  s = s.replace(/\^\s*\{([^{}]+)\}/g, '^($1)');
  return s.replace(/\s+/g, ' ').trim();
}

type ArithToken =
  | { readonly kind: 'num'; readonly value: number; readonly isIntegerLiteral: boolean }
  | { readonly kind: 'pi' }
  | { readonly kind: 'sqrt' }
  | { readonly kind: 'op'; readonly op: '+' | '-' | '*' | '/' | '^' }
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' };

function tokenizePureArithmetic(expr: string): { readonly tokens: readonly ArithToken[]; readonly exactIntegerOnly: boolean } | null {
  const s = normalizeLatexToAscii(expr);
  if (s.length === 0 || s.length > 256) return null;
  const tokens: ArithToken[] = [];
  let exactIntegerOnly = true;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (tokens.length >= MAX_ARITH_TOKENS) return null;

    if (ch >= '0' && ch <= '9') {
      let j = i;
      let dotCount = 0;
      let commaCount = 0;
      while (j < s.length) {
        const c = s[j];
        if (c >= '0' && c <= '9') {
          j += 1;
        } else if (c === '.') {
          dotCount += 1;
          j += 1;
        } else if (c === ',' && j + 1 < s.length && s[j + 1] >= '0' && s[j + 1] <= '9') {
          commaCount += 1;
          j += 1;
        } else {
          break;
        }
      }
      const rawNum = s.slice(i, j);
      if (rawNum.endsWith('.') || rawNum.endsWith(',')) return null;
      if (dotCount > 1 || commaCount > 1 || (dotCount > 0 && commaCount > 0)) return null;

      let numericText = rawNum;
      let isDecimal = dotCount === 1;
      if (commaCount === 1) {
        const [intPart, fracPart] = rawNum.split(',');
        // Ambiguous English thousands vs French 3-decimal pattern (e.g. "1,234" with non-zero intPart): fail closed to null.
        if (fracPart.length === 3 && intPart !== '0' && intPart.length <= 3) {
          return null;
        }
        numericText = `${intPart}.${fracPart}`;
        isDecimal = true;
      }

      const val = Number(numericText);
      if (!Number.isFinite(val)) return null;
      if (isDecimal) exactIntegerOnly = false;
      tokens.push({ kind: 'num', value: val, isIntegerLiteral: !isDecimal });
      i = j;
      continue;
    }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      if (ch === '/') exactIntegerOnly = false;
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }
    if (s.slice(i, i + 4) === 'sqrt' && (i + 4 === s.length || !/[a-zA-Z0-9_]/.test(s[i + 4]))) {
      exactIntegerOnly = false;
      tokens.push({ kind: 'sqrt' });
      i += 4;
      continue;
    }
    if (s.slice(i, i + 2) === 'pi' && (i + 2 === s.length || !/[a-zA-Z0-9_]/.test(s[i + 2]))) {
      exactIntegerOnly = false;
      tokens.push({ kind: 'pi' });
      i += 2;
      continue;
    }

    // Any unknown symbol/unit/letter means this is not a pure numeric arithmetic expression.
    return null;
  }

  if (tokens.length === 0) return null;
  if (!tokens.some(t => t.kind === 'num' || t.kind === 'pi')) return null;

  // Insert explicit '*' for safe implicit multiplication: `2(3+4)`, `(2)(3)`, `2pi`, `2sqrt(4)`.
  const expanded: ArithToken[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const cur = tokens[idx];
    if (expanded.length > 0) {
      const prev = expanded[expanded.length - 1];
      const prevIsVal = prev.kind === 'num' || prev.kind === 'pi' || prev.kind === 'rparen';
      const curStartsVal = cur.kind === 'lparen' || cur.kind === 'pi' || cur.kind === 'sqrt';
      if (prevIsVal && curStartsVal) {
        if (expanded.length + 1 >= MAX_ARITH_TOKENS) return null;
        expanded.push({ kind: 'op', op: '*' });
      }
    }
    expanded.push(cur);
  }

  return { tokens: expanded, exactIntegerOnly };
}

/**
 * Pure, safe recursive-descent arithmetic evaluator (zero eval/Function, bounded nesting & magnitude).
 * Returns `{ value, exactIntegerOnly }` or `null` when the expression is symbolic, invalid, or unsafe.
 */
export function evaluateArithmeticExpression(
  expr: string,
): { readonly value: number; readonly exactIntegerOnly: boolean } | null {
  const lexed = tokenizePureArithmetic(expr);
  if (!lexed) return null;
  const { tokens, exactIntegerOnly } = lexed;
  let pos = 0;
  let intSafe = exactIntegerOnly;

  function peek(): ArithToken | undefined {
    return tokens[pos];
  }

  function parseExpr(nesting: number): number | null {
    if (nesting > MAX_ARITH_NESTING) return null;
    let left = parseTerm(nesting);
    if (left === null) return null;
    while (true) {
      const t = peek();
      if (t?.kind === 'op' && (t.op === '+' || t.op === '-')) {
        pos += 1;
        const right = parseTerm(nesting);
        if (right === null) return null;
        left = t.op === '+' ? left + right : left - right;
        if (!Number.isFinite(left) || Math.abs(left) > MAX_FINITE_MAGNITUDE) return null;
      } else {
        break;
      }
    }
    return left;
  }

  function parseTerm(nesting: number): number | null {
    if (nesting > MAX_ARITH_NESTING) return null;
    let left = parseUnary(nesting);
    if (left === null) return null;
    while (true) {
      const t = peek();
      if (t?.kind === 'op' && (t.op === '*' || t.op === '/')) {
        pos += 1;
        const right = parseUnary(nesting);
        if (right === null) return null;
        if (t.op === '/') {
          if (Math.abs(right) < 1e-12) return null;
          left = left / right;
        } else {
          left = left * right;
        }
        if (!Number.isFinite(left) || Math.abs(left) > MAX_FINITE_MAGNITUDE) return null;
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(nesting: number): number | null {
    if (nesting > MAX_ARITH_NESTING) return null;
    const t = peek();
    if (t?.kind === 'op' && (t.op === '+' || t.op === '-')) {
      pos += 1;
      const val = parseUnary(nesting + 1);
      if (val === null) return null;
      return t.op === '-' ? -val : val;
    }
    return parsePower(nesting);
  }

  function parsePower(nesting: number): number | null {
    if (nesting > MAX_ARITH_NESTING) return null;
    const base = parsePrimary(nesting);
    if (base === null) return null;
    const t = peek();
    if (t?.kind === 'op' && t.op === '^') {
      pos += 1;
      const exp = parseUnary(nesting + 1);
      if (exp === null || Math.abs(exp) > MAX_EXPONENT_ABS) return null;
      if (exp < 0 || !Number.isInteger(exp)) intSafe = false;
      const val = Math.pow(base, exp);
      if (!Number.isFinite(val) || Math.abs(val) > MAX_FINITE_MAGNITUDE) return null;
      return val;
    }
    return base;
  }

  function parsePrimary(nesting: number): number | null {
    if (nesting > MAX_ARITH_NESTING) return null;
    const t = peek();
    if (!t) return null;
    if (t.kind === 'num') {
      pos += 1;
      return t.value;
    }
    if (t.kind === 'pi') {
      pos += 1;
      return Math.PI;
    }
    if (t.kind === 'sqrt') {
      pos += 1;
      if (peek()?.kind !== 'lparen') return null;
      pos += 1;
      const inner = parseExpr(nesting + 1);
      if (inner === null || inner < 0 || peek()?.kind !== 'rparen') return null;
      pos += 1;
      return Math.sqrt(inner);
    }
    if (t.kind === 'lparen') {
      pos += 1;
      const inner = parseExpr(nesting + 1);
      if (inner === null || peek()?.kind !== 'rparen') return null;
      pos += 1;
      return inner;
    }
    return null;
  }

  const value = parseExpr(0);
  if (value === null || pos !== tokens.length) return null;
  if (!Number.isFinite(value) || Math.abs(value) > MAX_FINITE_MAGNITUDE) return null;
  return { value, exactIntegerOnly: intSafe && Number.isSafeInteger(value) };
}

/**
 * Strips leading natural-language prose words from the first segment of a plain-prose
 * equality chain (e.g. `"Donc 5 * 2"` -> `"5 * 2"`, `"On calcule 2 + 2"` -> `"2 + 2"`),
 * without stripping trailing units/words on the RHS (so `"5 m = 500 cm"` stays symbolic).
 */
function stripLeadingProseFromFirstSegment(rawSegment: string): string {
  const s = rawSegment.trim();
  if (evaluateArithmeticExpression(s) !== null) return s;
  const trailingMath = s.match(
    /(?:^|[\s:])((?:\\(?:d|t)?frac\s*\{[^{}]+\}\s*\{[^{}]+\}|\\sqrt\s*\{[^{}]+\}|\\(?:cdot|times|div|pi|left|right)\b|sqrt\s*\([^)]*\)|pi|[0-9()+\-*/^.,{}\u2212\u2013\u00d7\u00b7\u00f7]|\s)+)$/,
  );
  if (trailingMath) {
    const candidate = trailingMath[1].trim();
    if (candidate.length > 0 && evaluateArithmeticExpression(candidate) !== null) {
      return candidate;
    }
  }
  return s;
}

function extractCandidateMathFragments(text: string, isPureFormula: boolean): string[] {
  if (isPureFormula) return [text];
  const fragments: string[] = [];
  for (const m of text.matchAll(/\$\$([^$]+)\$\$|\$([^$]+)\$|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g)) {
    const inner = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (inner && inner.includes('=')) fragments.push(inner);
  }
  const strippedDelim = text
    .replace(/\$\$[^$]+\$\$|\$[^$]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, ' ; ');
  for (const clause of strippedDelim.split(/[;\n]|\.(?!\d)/)) {
    const trimmed = clause.trim();
    if (trimmed.includes('=')) {
      fragments.push(trimmed);
    }
  }
  return fragments;
}

function isPureSymbolicTerm(raw: string): boolean {
  const s = normalizeLatexToAscii(raw);
  if (s.length === 0 || s.length > 64) return false;
  // Must contain at least one variable letter and only valid symbolic math characters.
  if (!/[A-Za-z]/.test(s)) return false;
  if (!/^[A-Za-z0-9_()\s+\-*/^.,]+$/.test(s)) return false;
  // Reject prose words (2+ letter alphabetic tokens other than standard math functions/constants).
  const allowedWord = /^(?:pi|sqrt|sin|cos|tan|ln|log|exp|abs)$/i;
  for (const m of s.matchAll(/[A-Za-z]{2,}/g)) {
    if (!allowedWord.test(m[0])) return false;
  }
  // Reject juxtaposed space-separated operands (e.g. "10 I" or "5 1 + 1") which indicate two separate expressions.
  if (/[A-Za-z0-9_)]\s+[A-Za-z0-9_(]/.test(s)) return false;
  return true;
}

/**
 * Checks all concrete numeric equalities in a formula or derivation step, including
 * French decimal commas (`2,5`, `2{,}5`), plain prose (`"Donc 5 * 2 = 12"`), and
 * transitive chains across pure symbolic terms (`5 * 2 = U = 12`).
 * Ignores inequalities, logical arrows (`=>`, `\implies`), and separate prose clauses.
 */
export function verifyArithmeticEqualities(
  text: string,
  isPureFormula: boolean,
): readonly ArithmeticCheckRecord[] {
  const results: ArithmeticCheckRecord[] = [];
  const fragments = extractCandidateMathFragments(text, isPureFormula);

  for (const frag of fragments) {
    let masked = frag
      .replace(/(\d)\s*\{\s*,\s*\}\s*(\d)/g, '$1.$2')
      .replace(/\\\\|(?<!\\);|\r?\n/g, ' #REL# ')
      .replace(/\\(?:neq|ne|leq|le|geq|ge|approx|simeq|cong|equiv|implies|Rightarrow|iff|Leftrightarrow|Longrightarrow|Longleftrightarrow|to|rightarrow|quad|qquad)\b/g, ' #REL# ')
      .replace(/<=>|=>|->|(?<!\\)!=|<=|>=|==|≈|≠|≤|≥|⇒|⇔|→/g, ' #REL# ');

    if (!isPureFormula) {
      // Split independent prose-joined equations ("On a 2 + 3 = 5 et 1 + 1 = 2", "Si 1 + 1 = 2 alors x = 3").
      masked = masked.replace(/\b(?:et|ou|alors|donc|car|soit|puis|and|then|where|with)\b/gi, ' #REL# ');
    }

    // Split on #REL# and on any unescaped comma NOT surrounded on both sides by digits
    // (preserves French decimal \d,\d and LaTeX thin space \,).
    for (const chain of masked.split(/#REL#|(?<!\\)(?:(?<!\d),|,(?!\d))/)) {
      if (!chain.includes('=')) continue;
      const rawParts = chain.split('=').map(p => p.trim()).filter(p => p.length > 0);
      if (rawParts.length < 2) continue;

      const cleanedParts = isPureFormula
        ? rawParts
        : [stripLeadingProseFromFirstSegment(rawParts[0]), ...rawParts.slice(1)];

      let lastNumeric: { readonly raw: string; readonly eval: { readonly value: number; readonly exactIntegerOnly: boolean } } | null = null;
      for (const part of cleanedParts) {
        const evaluated = evaluateArithmeticExpression(part);
        if (evaluated !== null) {
          if (lastNumeric !== null) {
            const a = lastNumeric.eval.value;
            const b = evaluated.value;
            const exactBoth = lastNumeric.eval.exactIntegerOnly && evaluated.exactIntegerOnly;
            const tol = exactBoth ? 1e-9 : Math.max(1e-6, 1e-4 * Math.max(Math.abs(a), Math.abs(b)));
            const valid = Math.abs(a - b) <= tol;
            results.push({
              expression: `${lastNumeric.raw} = ${part}`,
              lhsValue: a,
              rhsValue: b,
              valid,
            });
          }
          lastNumeric = { raw: part, eval: evaluated };
        } else if (!isPureSymbolicTerm(part)) {
          // Non-symbolic break prevents separate equations from bleeding transitively.
          lastNumeric = null;
        }
      }
    }
  }
  return results;
}

interface SimpleBinaryEquation {
  readonly lhs: string;
  readonly sign: '+' | '-';
  readonly op: '+' | '-' | '*' | '/';
  readonly a: string;
  readonly b: string;
}

function isWrappedInOuterParens(rhsWithoutSign: string): boolean {
  const s = rhsWithoutSign.trim();
  if (!s.startsWith('(') || !s.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '(') depth += 1;
    else if (s[i] === ')') {
      depth -= 1;
      if (depth === 0 && i < s.length - 1) return false;
    }
  }
  return depth === 0;
}

function extractSimpleBinaryEquations(text: string): readonly SimpleBinaryEquation[] {
  const ascii = normalizeLatexToAscii(text);
  const eqs: SimpleBinaryEquation[] = [];
  // Matches standalone simple canonical binary formulas like `U = R * I`, `U = -R * I`,
  // `y = -(a + b)`, `U = ((R)/(I))`, while refusing to truncate compound equations,
  // function calls (`c(d)`), or EN/FR decimals (`2.5`, `2,5`).
  const re =
    /(?<![A-Za-z0-9_])([A-Za-z](?:_[A-Za-z0-9]+)?)\s*=\s*(-?)\s*(?:\(\s*){0,2}([A-Za-z0-9](?:_[A-Za-z0-9]+)?)(?:\s*\))?\s*([+\-*/])\s*(?:\(\s*)?([A-Za-z0-9](?:_[A-Za-z0-9]+)?)(?:\s*\)){0,2}(?![A-Za-z0-9_(])(?![.,]\d)(?!\s*[+\-*/^])/g;
  for (const m of ascii.matchAll(re)) {
    const matchIndex = m.index ?? 0;
    const beforeLhs = ascii.slice(0, matchIndex).trimEnd();
    if (beforeLhs.length > 0 && /[+\-*/^]$/.test(beforeLhs)) continue;
    const matchedRhs = m[0].slice(m[0].indexOf('=') + 1).trim();
    let depth = 0;
    let balanced = true;
    for (const ch of matchedRhs) {
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth < 0) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || depth !== 0) continue;

    const sign: '+' | '-' = m[2] === '-' ? '-' : '+';
    let op = m[4] as '+' | '-' | '*' | '/';
    // Distribute outer unary minus across parenthesized additive groups: `-(a + b)` -> `-a - b`, `-(a - b)` -> `-a + b`.
    if (sign === '-' && (op === '+' || op === '-')) {
      const afterMinus = matchedRhs.slice(1).trim();
      if (isWrappedInOuterParens(afterMinus)) {
        op = op === '+' ? '-' : '+';
      }
    }
    eqs.push({ lhs: m[1], sign, op, a: m[3], b: m[5] });
  }
  return eqs;
}

function additiveTermSignature(eq: SimpleBinaryEquation): string {
  // For additive equations `±a ± b`, canonicalize each term with its own sign so `-x + 1` === `1 - x`.
  const terms: [string, string][] = [
    [eq.a, eq.sign],
    [eq.b, eq.op === '-' ? '-' : '+'],
  ];
  terms.sort((x, y) => (x[0] === y[0] ? x[1].localeCompare(y[1]) : x[0].localeCompare(y[0])));
  return terms.map(([t, s]) => `${s}${t}`).join(',');
}

function hasOperatorContradiction(
  formulaEqs: readonly SimpleBinaryEquation[],
  citedEqs: readonly SimpleBinaryEquation[],
): string | null {
  for (const fe of formulaEqs) {
    for (const ce of citedEqs) {
      if (fe.lhs !== ce.lhs) continue;
      const samePair =
        (fe.a === ce.a && fe.b === ce.b) ||
        (fe.a === ce.b && fe.b === ce.a);
      if (!samePair) continue;
      const feSign = fe.sign === '-' ? '-' : '';
      const ceSign = ce.sign === '-' ? '-' : '';
      const feAdd = fe.op === '+' || fe.op === '-';
      const ceAdd = ce.op === '+' || ce.op === '-';

      if (feAdd && ceAdd) {
        if (additiveTermSignature(fe) !== additiveTermSignature(ce)) {
          return `Formula "${fe.lhs} = ${feSign}${fe.a} ${fe.op} ${fe.b}" contradicts cited course equation "${ce.lhs} = ${ceSign}${ce.a} ${ce.op} ${ce.b}"`;
        }
        continue;
      }
      if (fe.sign !== ce.sign) {
        return `Formula "${fe.lhs} = ${feSign}${fe.a} ${fe.op} ${fe.b}" flips sign of cited course equation "${ce.lhs} = ${ceSign}${ce.a} ${ce.op} ${ce.b}"`;
      }
      if (fe.op !== ce.op) {
        return `Formula "${fe.lhs} = ${feSign}${fe.a} ${fe.op} ${fe.b}" contradicts cited course equation "${ce.lhs} = ${ceSign}${ce.a} ${ce.op} ${ce.b}"`;
      }
      if (fe.op === '/' && (fe.a !== ce.a || fe.b !== ce.b)) {
        return `Formula "${fe.lhs} = ${feSign}${fe.a} ${fe.op} ${fe.b}" reverses operand order of cited "${ce.lhs} = ${ceSign}${ce.a} ${ce.op} ${ce.b}"`;
      }
    }
  }
  return null;
}

const STRUCTURAL_REF_RE =
  /\b(exercice|exercise|exo|question|theoreme|theorem|lemme|lemma|proposition|corollaire|corollary|definition|chapitre|chapter|section|td|tp|page)\s*(?:n°|no\.?|#)?\s*(\d+(?:\.\d+)?)\b|\bp\.\s*(\d+)\b/gi;

function canonicalizeRefKind(rawKind: string): string {
  switch (rawKind) {
    case 'exo':
    case 'exercise':
      return 'exercice';
    case 'theorem':
      return 'theoreme';
    case 'lemma':
      return 'lemme';
    case 'corollary':
      return 'corollaire';
    case 'chapter':
      return 'chapitre';
    default:
      return rawKind;
  }
}

function extractStructuralRefs(text: string): ReadonlySet<string> {
  const folded = foldAccentLower(text);
  const refs = new Set<string>();
  for (const m of folded.matchAll(STRUCTURAL_REF_RE)) {
    if (m[3] !== undefined) {
      refs.add(`page:${m[3]}`);
    } else if (m[1] && m[2]) {
      refs.add(`${canonicalizeRefKind(m[1])}:${m[2]}`);
    }
  }
  return refs;
}

function verifyCitationIntegrity(
  citations: readonly VerifiedCitation[],
  spanMap: ReadonlyMap<string, CanonicalEvidenceSpan>,
): string | null {
  const seenKeys = new Set<string>();
  for (const cit of citations) {
    const canonical = spanMap.get(cit.spanId);
    if (!canonical) {
      return `citation references unknown canonical span ${cit.spanId}`;
    }
    if (
      !Number.isSafeInteger(cit.start) ||
      !Number.isSafeInteger(cit.end) ||
      typeof cit.quote !== 'string' ||
      cit.quote.length === 0
    ) {
      return `citation offsets or quote invalid for span ${cit.spanId}`;
    }
    if (
      cit.documentId !== canonical.documentId ||
      cit.sourceVersion !== canonical.sourceVersion ||
      cit.page !== canonical.page ||
      cit.sourceSha256 !== canonical.sourceSha256 ||
      cit.parser !== canonical.parser
    ) {
      return `citation provenance metadata mismatches canonical span ${cit.spanId}`;
    }
    const expectedSha = sha256Hex(cit.quote);
    if (cit.quoteSha256 !== expectedSha) {
      return `citation quoteSha256 mismatch for span ${cit.spanId}`;
    }
    const relStart = cit.start - canonical.start;
    const relEnd = cit.end - canonical.start;
    const canonicalCodepoints = [...canonical.quote];
    if (
      relStart < 0 ||
      relEnd <= relStart ||
      relEnd > canonicalCodepoints.length ||
      canonicalCodepoints.slice(relStart, relEnd).join('') !== cit.quote
    ) {
      return `citation offsets [${cit.start}, ${cit.end}) do not match canonical quote slice`;
    }
    const dedupKey = `${cit.spanId}:${cit.start}:${cit.end}`;
    if (seenKeys.has(dedupKey)) {
      return `duplicate citation slice ${dedupKey}`;
    }
    seenKeys.add(dedupKey);
  }
  return null;
}

function getBlockPlainText(block: ValidatedTutorBlock): string {
  switch (block.type) {
    case 'text_block':
      return block.text;
    case 'formula_block':
      return block.units ? `${block.latex} ${block.units}` : block.latex;
    case 'steps_block':
      return block.steps.join('\n');
    case 'callout_block':
      return `${block.title} ${block.text}`;
  }
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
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
