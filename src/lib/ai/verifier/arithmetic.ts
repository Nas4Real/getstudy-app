export interface ArithmeticCheckRecord {
  readonly expression: string;
  readonly lhsValue: number;
  readonly rhsValue: number;
  readonly valid: boolean;
}

const MAX_ARITH_TOKENS = 128;
const MAX_ARITH_NESTING = 24;
const MAX_EXPONENT_ABS = 50;
const MAX_FINITE_MAGNITUDE = 1e15;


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
  // Collapse consecutive whitespace once before matching so zero quadratic backtracking occurs (#33).
  const s = rawSegment.replace(/\s+/g, ' ').trim();
  if (evaluateArithmeticExpression(s) !== null) return s;
  // Require captured math tail to start with a non-whitespace math token (no overlap with leading [\s:]).
  const trailingMath = s.match(
    /(?:^|[\s:])((?:\\(?:d|t)?frac ?\{[^{}]+\} ?\{[^{}]+\}|\\sqrt ?\{[^{}]+\}|\\(?:cdot|times|div|pi|left|right)\b|sqrt ?\([^)]*\)|pi|[0-9()+\-*/^.,{}\u2212\u2013\u00d7\u00b7\u00f7])(?: ?(?:\\(?:d|t)?frac ?\{[^{}]+\} ?\{[^{}]+\}|\\sqrt ?\{[^{}]+\}|\\(?:cdot|times|div|pi|left|right)\b|sqrt ?\([^)]*\)|pi|[0-9()+\-*/^.,{}\u2212\u2013\u00d7\u00b7\u00f7]))*)$/,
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

const ROUNDED_DECIMAL_LITERAL_RE = /^[+-]?\d+[.,](\d+)$/;

function extractDecimalPlaces(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\((.+)\)$/, '$1').trim();
  const match = ROUNDED_DECIMAL_LITERAL_RE.exec(cleaned);
  if (!match) return null;
  const digits = match[1]!;
  return digits.length >= 2 ? digits.length : null;
}

function computeNumericTolerance(
  lhsRaw: string,
  rhsRaw: string,
  a: number,
  b: number,
  exactBoth: boolean,
): number {
  if (exactBoth) return 1e-9;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  const baseTol = Math.max(1e-6, 1e-4 * scale);

  // Allow standard STEM significant-figure rounding (e.g. 1/3 = 0.333, pi = 3.14, sqrt(2) = 1.414)
  // only when one side is a decimal literal (>= 2 decimal places) approximating a non-integer value,
  // capped strictly at 1.5% relative error so wrong computations always fail.
  const lhsDec = extractDecimalPlaces(lhsRaw);
  const rhsDec = extractDecimalPlaces(rhsRaw);
  const lhsApprox = lhsDec !== null && !Number.isInteger(b);
  const rhsApprox = rhsDec !== null && !Number.isInteger(a);
  if (!lhsApprox && !rhsApprox) return baseTol;

  const places = Math.min(lhsApprox ? lhsDec! : 99, rhsApprox ? rhsDec! : 99);
  const halfUlp = 0.55 * Math.pow(10, -places);
  const maxRelCap = 0.015 * Math.max(scale, 1e-9);
  return Math.max(baseTol, Math.min(halfUlp, maxRelCap));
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
            const tol = computeNumericTolerance(lastNumeric.raw, part, a, b, exactBoth);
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
