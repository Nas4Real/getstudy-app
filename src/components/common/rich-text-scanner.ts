/**
 * Pure, zero-dependency linear O(N) non-backtracking tokenizer for student tutor prose.
 *
 * Handles (in priority order):
 * 1. Fenced code blocks (```lang\n...\n```) — isolated with language tag, never parsed as LaTeX/Markdown.
 * 2. Escaped dollar signs (\$ -> literal $).
 * 3. Display & inline LaTeX math ($$...$$, \[...\], \(...\), $...$) — rejects currency prices ($10, $0.50).
 * 4. Inline code (`...`) — protects LaTeX and asterisks inside code spans.
 * 5. Bold (**...**) — supports nested inline math and inline code (e.g. **where $x > 0$**).
 * 6. Strict CommonMark-flanked italic (*...*) — never mangles C pointers (`int *p = &x;`, `*p = 8;`)
 *    or spaced multiplication (`a * b * c`).
 *
 * Security: Emits structured tokens only (zero raw HTML); caller renders pure React elements.
 */

export type RichInlineToken =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'inline_math'; readonly value: string }
  | { readonly type: 'display_math'; readonly value: string }
  | { readonly type: 'inline_code'; readonly value: string }
  | { readonly type: 'bold'; readonly children: readonly RichInlineToken[] }
  | { readonly type: 'italic'; readonly children: readonly RichInlineToken[] };

export type RichMathToken =
  | RichInlineToken
  | { readonly type: 'code_block'; readonly language: string; readonly value: string };

export type RichMarkdownBlock =
  | { readonly type: 'code_block'; readonly language: string; readonly value: string }
  | { readonly type: 'heading'; readonly level: 2 | 3 | 4; readonly tokens: readonly RichInlineToken[] }
  | { readonly type: 'ul'; readonly items: readonly (readonly RichInlineToken[])[] }
  | { readonly type: 'ol'; readonly start: number; readonly items: readonly (readonly RichInlineToken[])[] }
  | { readonly type: 'paragraph'; readonly tokens: readonly RichInlineToken[] };

const MAX_INLINE_MATH_SCAN_CHARS = 2_000;
const MAX_DISPLAY_MATH_SCAN_CHARS = 4_000;
const MAX_INLINE_SPAN_SCAN_CHARS = 1_200;

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isWordLike(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\p{L}\p{N}_]/u.test(ch);
}

/**
 * Heuristic distinguishing currency expressions (`$10`, `$0.50`, `$10 to $20`) from inline LaTeX (`$x > 0$`, `$2x+1$`).
 */
function looksLikeCurrencyToken(content: string, afterCloseChar: string | undefined): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  // Leading digit followed by whitespace/prose words (e.g. "$10 to $20")
  if (/^\d+(?:[.,]\d+)?\s+[A-Za-zÀ-ÿ]/u.test(trimmed)) return true;
  // Pure number immediately followed by word chars after closing $ (e.g. "$10 ... $20")
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed) && afterCloseChar !== undefined && /\d/.test(afterCloseChar)) {
    return true;
  }
  // Closing $ immediately followed by a digit (e.g. "$10 to $20" -> "$10 to " followed by "20")
  if (afterCloseChar !== undefined && /\d/.test(afterCloseChar)) {
    return true;
  }
  return false;
}

function findUnescapedDelimiter(
  text: string,
  from: number,
  delimiter: string,
  maxScan: number,
  forbidNewline: boolean,
): number {
  const limit = Math.min(text.length, from + maxScan);
  const dLen = delimiter.length;
  for (let i = from; i <= limit - dLen; i += 1) {
    const ch = text[i];
    if (forbidNewline && (ch === '\n' || ch === '\r')) return -1;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (text.startsWith(delimiter, i)) {
      return i;
    }
  }
  return -1;
}

function pushText(out: RichInlineToken[], value: string): void {
  if (!value) return;
  const last = out[out.length - 1];
  if (last && last.type === 'text') {
    out[out.length - 1] = { type: 'text', value: last.value + value };
  } else {
    out.push({ type: 'text', value });
  }
}

function tokenizeInlineSegment(text: string, allowEmphasis: boolean): RichInlineToken[] {
  const out: RichInlineToken[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i]!;

    // 1. Escaped dollar sign (\$ -> literal $)
    if (ch === '\\' && text[i + 1] === '$') {
      pushText(out, '$');
      i += 2;
      continue;
    }

    // 2. Display math: \[ ... \]
    if (ch === '\\' && text[i + 1] === '[') {
      const close = findUnescapedDelimiter(text, i + 2, '\\]', MAX_DISPLAY_MATH_SCAN_CHARS, false);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0) {
          out.push({ type: 'display_math', value: inner });
          i = close + 2;
          continue;
        }
      }
      pushText(out, '\\[');
      i += 2;
      continue;
    }

    // 3. Inline math: \( ... \)
    if (ch === '\\' && text[i + 1] === '(') {
      const close = findUnescapedDelimiter(text, i + 2, '\\)', MAX_INLINE_MATH_SCAN_CHARS, false);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0) {
          out.push({ type: 'inline_math', value: inner });
          i = close + 2;
          continue;
        }
      }
      pushText(out, '\\(');
      i += 2;
      continue;
    }

    // 4. Display math: $$ ... $$
    if (ch === '$' && text[i + 1] === '$') {
      const close = findUnescapedDelimiter(text, i + 2, '$$', MAX_DISPLAY_MATH_SCAN_CHARS, false);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0) {
          out.push({ type: 'display_math', value: inner });
          i = close + 2;
          continue;
        }
      }
      // Consume consecutive $ runs in O(1) per char to avoid quadratic scans on fuzz input
      let runEnd = i + 2;
      while (runEnd < n && text[runEnd] === '$') runEnd += 1;
      pushText(out, text.slice(i, runEnd));
      i = runEnd;
      continue;
    }

    // 5. Inline math: $ ... $ (reject currency prices and whitespace-flanked $ signs)
    if (ch === '$') {
      const next = text[i + 1];
      if (!isWhitespace(next) && next !== '$') {
        const close = findUnescapedDelimiter(text, i + 1, '$', MAX_INLINE_MATH_SCAN_CHARS, true);
        if (close > i + 1 && !isWhitespace(text[close - 1])) {
          const inner = text.slice(i + 1, close);
          if (!looksLikeCurrencyToken(inner, text[close + 1])) {
            out.push({ type: 'inline_math', value: inner.trim() });
            i = close + 1;
            continue;
          }
        }
      }
      pushText(out, '$');
      i += 1;
      continue;
    }

    // 6. Inline code: `...` (protects LaTeX and asterisks inside code spans)
    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1 && close - i <= MAX_INLINE_SPAN_SCAN_CHARS) {
        const inner = text.slice(i + 1, close);
        if (!inner.includes('\n')) {
          out.push({ type: 'inline_code', value: inner });
          i = close + 1;
          continue;
        }
      }
      let runEnd = i + 1;
      while (runEnd < n && text[runEnd] === '`') runEnd += 1;
      pushText(out, text.slice(i, runEnd));
      i = runEnd;
      continue;
    }

    // 7. Bold: **...** (allows nested inline math / inline code)
    if (allowEmphasis && ch === '*' && text[i + 1] === '*') {
      const next = text[i + 2];
      if (!isWhitespace(next) && next !== '*') {
        const close = findUnescapedDelimiter(text, i + 2, '**', MAX_INLINE_SPAN_SCAN_CHARS, true);
        if (close > i + 2 && !isWhitespace(text[close - 1])) {
          const inner = text.slice(i + 2, close);
          out.push({ type: 'bold', children: tokenizeInlineSegment(inner, false) });
          i = close + 2;
          continue;
        }
      }
      let runEnd = i + 2;
      while (runEnd < n && text[runEnd] === '*') runEnd += 1;
      pushText(out, text.slice(i, runEnd));
      i = runEnd;
      continue;
    }

    // 8. Strict CommonMark-flanked italic: *...*
    // Guard against C pointers (`int *p = &x;`, `*p = 8;`, `int *p et *q`) and multiplication (`a * b * c`):
    // - Opening `*` must NOT be preceded by a word char and must NOT be followed by whitespace or `*`.
    // - Closing `*` must NOT be preceded by whitespace and must NOT be followed by a word char.
    // - Reject C-pointer-like single-identifier spans immediately after `*` when followed by ` =` or `;` or `,`.
    if (allowEmphasis && ch === '*') {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = text[i + 1];
      if (!isWordLike(prev) && !isWhitespace(next) && next !== '*') {
        const close = findUnescapedDelimiter(text, i + 1, '*', MAX_INLINE_SPAN_SCAN_CHARS, true);
        if (
          close > i + 1 &&
          !isWhitespace(text[close - 1]) &&
          !isWordLike(text[close + 1]) &&
          text[close + 1] !== '*'
        ) {
          const inner = text.slice(i + 1, close);
          // Reject C-pointer pairs like `int *p et *q` where opening `*` is directly before a short C identifier
          // and another `*` appeared inside the span or the span contains `=` / `;` / `&`.
          const looksLikeCodePointerSpan =
            /[=;&]/.test(inner) ||
            /^[a-zA-Z_][a-zA-Z0-9_]*\s+(?:et|and|or|ou|vs)\s+$/.test(inner);
          if (!looksLikeCodePointerSpan && inner.trim().length > 0) {
            out.push({ type: 'italic', children: tokenizeInlineSegment(inner, false) });
            i = close + 1;
            continue;
          }
        }
      }
      pushText(out, '*');
      i += 1;
      continue;
    }

    // Fast-forward plain characters until next special token in a single linear pass
    let end = i + 1;
    while (end < n) {
      const c = text[end]!;
      if (c === '\\' || c === '$' || c === '`' || (allowEmphasis && c === '*')) break;
      end += 1;
    }
    pushText(out, text.slice(i, end));
    i = end;
  }

  return out;
}

/**
 * Splits fenced code blocks (```lang\n...\n```) first in linear time, then tokenizes prose segments.
 */
export function tokenizeRichMathText(text: string): RichMathToken[] {
  if (!text) return [];
  const tokens: RichMathToken[] = [];
  const n = text.length;
  let pos = 0;

  while (pos < n) {
    const fenceIdx = text.indexOf('```', pos);
    if (fenceIdx === -1) {
      tokens.push(...tokenizeInlineSegment(text.slice(pos), true));
      break;
    }

    // Find end of opening fence header line
    const headerEnd = text.indexOf('\n', fenceIdx + 3);
    if (headerEnd === -1) {
      tokens.push(...tokenizeInlineSegment(text.slice(pos), true));
      break;
    }
    const closeFence = text.indexOf('```', headerEnd + 1);
    if (closeFence === -1) {
      tokens.push(...tokenizeInlineSegment(text.slice(pos), true));
      break;
    }

    if (fenceIdx > pos) {
      tokens.push(...tokenizeInlineSegment(text.slice(pos, fenceIdx), true));
    }

    const rawLang = text.slice(fenceIdx + 3, headerEnd).trim();
    const language = /^[a-zA-Z0-9_+#.-]{1,24}$/.test(rawLang) ? rawLang.toLowerCase() : '';
    let code = text.slice(headerEnd + 1, closeFence);
    if (code.endsWith('\n')) {
      code = code.slice(0, -1);
    }
    tokens.push({ type: 'code_block', language, value: code });

    // Advance past closing ``` and optional trailing newline
    pos = closeFence + 3;
    if (text[pos] === '\r') pos += 1;
    if (text[pos] === '\n') pos += 1;
  }

  return tokens;
}

/**
 * Bounded O(N) block-level Markdown scanner for tutor answers (headings, bullet lists,
 * ordered lists, fenced code blocks, and rich LaTeX paragraphs). Zero raw HTML, zero
 * external image/link rendering, RTL-safe.
 */
export function tokenizeRichMarkdownBlocks(text: string): RichMarkdownBlock[] {
  if (!text) return [];
  const blocks: RichMarkdownBlock[] = [];
  const lines = text.split(/\r?\n/);
  const n = lines.length;
  let i = 0;

  const MAX_LIST_ITEMS = 40;
  const HEADING_RE = /^(#{2,4})\s+(.+)$/;
  const UL_RE = /^\s*[-*•]\s+(.+)$/;
  const OL_RE = /^\s*(\d{1,2})[.)]\s+(.+)$/;

  while (i < n) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    if (trimmed.startsWith('```')) {
      const rawLang = trimmed.slice(3).trim();
      const language = /^[a-zA-Z0-9_+#.-]{1,24}$/.test(rawLang) ? rawLang.toLowerCase() : '';
      const codeLines: string[] = [];
      i += 1;
      while (i < n && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < n && lines[i]!.trim().startsWith('```')) {
        i += 1;
      }
      blocks.push({ type: 'code_block', language, value: codeLines.join('\n') });
      continue;
    }

    // 1b. Multi-line display math block ($$...$$ or \[...\]) — never split on `- ` / `* ` inside formulas (P2)
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const isDollar = trimmed.startsWith('$$');
      const closeDelim = isDollar ? '$$' : '\\]';
      const openDelimLen = 2;
      const singleLineClose = trimmed.indexOf(closeDelim, openDelimLen);
      if (singleLineClose === -1) {
        const mathLines: string[] = [rawLine];
        i += 1;
        while (i < n) {
          mathLines.push(lines[i]!);
          if (lines[i]!.includes(closeDelim)) {
            i += 1;
            break;
          }
          i += 1;
        }
        blocks.push({
          type: 'paragraph',
          tokens: tokenizeInlineSegment(mathLines.join('\n'), true),
        });
        continue;
      }
    }

    // 2. Markdown heading (##, ###, ####)
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      const level = Math.min(4, Math.max(2, headingMatch[1].length)) as 2 | 3 | 4;
      blocks.push({
        type: 'heading',
        level,
        tokens: tokenizeInlineSegment(headingMatch[2].trim(), true),
      });
      i += 1;
      continue;
    }

    // 3. Unordered list (- , * , • )
    if (UL_RE.test(rawLine)) {
      const items: (readonly RichInlineToken[])[] = [];
      while (i < n && items.length < MAX_LIST_ITEMS) {
        const m = UL_RE.exec(lines[i]!);
        if (!m || !m[1]) break;
        items.push(tokenizeInlineSegment(m[1].trim(), true));
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ type: 'ul', items });
        continue;
      }
    }

    // 4. Ordered list (1. , 2) )
    const olFirst = OL_RE.exec(rawLine);
    if (olFirst && olFirst[1] && olFirst[2]) {
      const start = Math.max(1, Number.parseInt(olFirst[1], 10) || 1);
      const items: (readonly RichInlineToken[])[] = [];
      while (i < n && items.length < MAX_LIST_ITEMS) {
        const m = OL_RE.exec(lines[i]!);
        if (!m || !m[2]) break;
        items.push(tokenizeInlineSegment(m[2].trim(), true));
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ type: 'ol', start, items });
        continue;
      }
    }

    // 5. Paragraph (group consecutive plain lines until blank/heading/list/code fence)
    const paraLines: string[] = [rawLine];
    i += 1;
    while (i < n) {
      const nextLine = lines[i]!;
      const nextTrimmed = nextLine.trim();
      if (
        nextTrimmed.length === 0 ||
        nextTrimmed.startsWith('```') ||
        nextTrimmed.startsWith('$$') ||
        nextTrimmed.startsWith('\\[') ||
        HEADING_RE.test(nextTrimmed) ||
        UL_RE.test(nextLine) ||
        OL_RE.test(nextLine)
      ) {
        break;
      }
      paraLines.push(nextLine);
      i += 1;
    }
    blocks.push({
      type: 'paragraph',
      tokens: tokenizeInlineSegment(paraLines.join('\n'), true),
    });
  }

  return blocks;
}

/**
 * Guards `formula_block.units` against double-wrapping `$` when the model already included delimiters.
 */
export function formatFormulaUnitsForRichText(units: string): string {
  const trimmed = units.trim();
  if (!trimmed) return '';
  if (trimmed.includes('$') || trimmed.includes('\\(') || trimmed.includes('\\[')) {
    return trimmed;
  }
  return `$${trimmed}$`;
}
