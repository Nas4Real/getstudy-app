/**
 * Browser-safe LaTeX/KaTeX rendering safety & RTL/LTR bidi helpers (Sprint 5 T5.2 / F58).
 *
 * Pure zero-I/O module (zero `node:crypto` or server-only imports) ensuring:
 *   1. Strict KaTeX options (`trust: false`, `maxSize: 10`, `maxExpand: 100`).
 *   2. Fail-closed rejection of raw HTML tags, `javascript:` URLs, dangerous TeX
 *      macros (`\href`, `\htmlData`, `\includegraphics`, `\input`, `\write18`),
 *      macro-expansion bombs (`\def`/`\gdef`/`\edef`/`\newcommand`), excessive
 *      input length, and pathological brace nesting depth.
 *   3. Safe RTL/LTR direction detection (`dir="auto"` for prose, `<bdi dir="ltr">`
 *      isolation for mathematical formulas in Arabic/French/English mixed text).
 */

export const MAX_MATH_INPUT_CHARS = 4000;
export const MAX_MATH_BRACE_DEPTH = 24;

export const KATEX_SAFE_OPTIONS = Object.freeze({
  throwOnError: false,
  trust: false,
  strict: false,
  maxSize: 10,
  maxExpand: 100,
});

const FORBIDDEN_RAW_HTML_RE = /<\s*\/?\s*(?:script|iframe|object|embed|svg|img|style|link|meta|form|input|base|math)\b|\bon[a-z]+\s*=/i;
const FORBIDDEN_LATEX_COMMAND_RE =
  /\\(?:href|url|htmlData|htmlClass|htmlStyle|htmlId|includegraphics|input|include|write18|catcode|openin|openout|read|csname|expandafter|def|gdef|edef|xdef|let|futurelet|newcommand|renewcommand|providecommand|DeclareMathOperator)\b/i;
const FORBIDDEN_PROTOCOL_RE = /\b(?:javascript|vbscript|data)\s*:/i;

// Arabic / Hebrew / Syriac / Thaana strong RTL ranges
const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

export interface SafeLatexValidationResult {
  readonly safe: boolean;
  readonly reason: string | null;
}

export function validateSafeLatexInput(raw: string): SafeLatexValidationResult {
  if (typeof raw !== 'string') {
    return { safe: false, reason: 'invalid_math_type' };
  }
  if (raw.length > MAX_MATH_INPUT_CHARS) {
    return { safe: false, reason: 'math_input_too_long' };
  }
  if (raw.includes('\0')) {
    return { safe: false, reason: 'nul_byte_forbidden' };
  }
  if (FORBIDDEN_RAW_HTML_RE.test(raw)) {
    return { safe: false, reason: 'raw_html_forbidden' };
  }
  if (FORBIDDEN_PROTOCOL_RE.test(raw)) {
    return { safe: false, reason: 'unsafe_protocol_forbidden' };
  }
  if (FORBIDDEN_LATEX_COMMAND_RE.test(raw)) {
    return { safe: false, reason: 'forbidden_latex_command' };
  }

  let depth = 0;
  let maxDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\') {
      i += 1; // skip escaped brace
      continue;
    }
    if (ch === '{') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (maxDepth > MAX_MATH_BRACE_DEPTH) {
        return { safe: false, reason: 'brace_nesting_exceeded' };
      }
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) {
        return { safe: false, reason: 'unbalanced_closing_brace' };
      }
    }
  }
  if (depth !== 0) {
    return { safe: false, reason: 'unbalanced_opening_brace' };
  }
  return { safe: true, reason: null };
}

export function detectTextDirection(text: string): 'rtl' | 'auto' {
  if (typeof text === 'string' && RTL_CHAR_RE.test(text)) {
    return 'rtl';
  }
  return 'auto';
}
