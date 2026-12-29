/**
 * GetStudy AI Core v5.1 (PR 1) — Strict Single-Envelope Local JSON Parser (F06)
 * & Educationally-Safe Truncation Prefix Salvage (Q5 / F07).
 *
 * Security & correctness invariants:
 * - 100% local in-process TypeScript (ZERO external response-healing plugins on private data).
 * - Rejects multiple JSON objects and arbitrary leading/trailing prose (prevents turning a
 *   safety refusal into an apparently successful answer).
 * - Rejects duplicate object keys at EVERY nesting depth, even in complete non-truncated JSON.
 * - Enforces explicit byte, nesting-depth, string-length, and section-count bounds.
 * - Truncation salvage (`salvageTruncatedV2Sections`) runs ONLY on `finish_reason === 'length'`
 *   when explicitly permitted by `isTruncationSalvageAllowed()` (NEVER salvages incomplete math
 *   proofs/derivations, incomplete code blocks, safety refusals, or transport errors).
 */

export const MAX_LOCAL_JSON_BYTES = 65_536;
export const MAX_LOCAL_JSON_DEPTH = 16;
export const MAX_LOCAL_JSON_STRING_CHARS = 8_192;
export const MAX_SALVAGED_SECTIONS = 24;

export type LocalJsonParseResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly reason:
        | 'oversized_json'
        | 'empty_json'
        | 'ambiguous_envelope'
        | 'duplicate_key'
        | 'max_depth_exceeded'
        | 'string_too_long'
        | 'invalid_syntax'
        | 'not_object';
    };

export type TruncationSalvageResult =
  | {
      readonly ok: true;
      readonly status: 'answer';
      readonly sections: readonly Record<string, unknown>[];
      readonly salvagedCount: number;
    }
  | { readonly ok: false; readonly reason: string };

export interface TruncationSalvagePolicyInput {
  readonly finishReason: unknown;
  readonly skillId?: string;
  readonly turnIntentCue?: string;
  readonly question?: string;
}

const MATH_PROOF_OR_DERIVATION_RE =
  /\b(?:d[eé]montre[rz]?|d[eé]monstration|prouve[rz]?|preuve|r[eé]sou[sd](?:re)?|calcul(?:e|er|ez)|int[eé]grale|d[eé]riv[eé]e|limite|converg(?:e|ence)|[eé]quation|in[eé]quation|domaine\s+de\s+d[eé]finition|prove|proof|solve|derive|derivation|integral|verify\s+(?:this|my)\s+proof)\b|(?<![\p{L}\p{N}_])(?:برهن|أثبت|اثبت|حل\s+المعادلة|برهان)(?![\p{L}\p{N}_])/iu;

const BLOCKED_SALVAGE_SKILLS = new Set<string>(['exam_rigor_v1', 'check_work_v1']);
const BLOCKED_SALVAGE_CUES = new Set<string>(['full_solution', 'formula_only']);

/**
 * Q5 Educational Completeness Policy:
 * NEVER salvage incomplete math proofs/derivations, work checks, safety refusals, or errors.
 * Allow salvaging syntactically closed independent sections (e.g. practice exercises or
 * introductory explanations) ONLY on `finish_reason === 'length'`.
 */
export function isTruncationSalvageAllowed(input: TruncationSalvagePolicyInput): boolean {
  if (input.finishReason !== 'length') return false;
  if (input.skillId && BLOCKED_SALVAGE_SKILLS.has(input.skillId)) return false;
  if (input.turnIntentCue && BLOCKED_SALVAGE_CUES.has(input.turnIntentCue)) return false;
  if (input.turnIntentCue === 'practice_exercises') return true;
  if (typeof input.question === 'string' && MATH_PROOF_OR_DERIVATION_RE.test(input.question)) {
    return false;
  }
  return true;
}

function stripSingleMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 7) {
    return trimmed;
  }
  const firstNl = trimmed.indexOf('\n');
  if (firstNl === -1) return trimmed;
  const header = trimmed.slice(3, firstNl).replace(/\r$/, '').trim().toLowerCase();
  if (header !== '' && header !== 'json') return trimmed;
  const lastNl = trimmed.lastIndexOf('\n');
  if (lastNl <= firstNl) return trimmed;
  const footer = trimmed.slice(lastNl + 1).trim();
  if (footer !== '```') return trimmed;
  return trimmed.slice(firstNl + 1, lastNl).replace(/\r$/, '').trim();
}

function hasUnbalancedCodeFenceOrDisplayMath(text: string): boolean {
  let fenceCount = 0;
  let pos = 0;
  while ((pos = text.indexOf('```', pos)) !== -1) {
    fenceCount += 1;
    pos += 3;
  }
  if (fenceCount % 2 !== 0) return true;

  let ddCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '$') {
      i += 1;
      continue;
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      ddCount += 1;
      i += 1;
    }
  }
  return ddCount % 2 !== 0;
}

/**
 * Bounded recursive-descent strict JSON parser that:
 * - Rejects duplicate keys at EVERY depth (F06).
 * - Optionally tolerates trailing commas right before `}` or `]`.
 * - Enforces byte, depth, and string length ceilings.
 */
class StrictBoundedJsonParser {
  private readonly src: string;
  private pos = 0;
  private readonly len: number;
  private readonly allowTrailingCommas: boolean;
  private readonly maxDepth: number;
  private readonly maxStringChars: number;

  constructor(
    src: string,
    opts: { allowTrailingCommas?: boolean; maxDepth?: number; maxStringChars?: number } = {},
  ) {
    this.src = src;
    this.len = src.length;
    this.allowTrailingCommas = opts.allowTrailingCommas ?? true;
    this.maxDepth = opts.maxDepth ?? MAX_LOCAL_JSON_DEPTH;
    this.maxStringChars = opts.maxStringChars ?? MAX_LOCAL_JSON_STRING_CHARS;
  }

  private skipWs(): void {
    while (this.pos < this.len) {
      const c = this.src.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private fail(code: Exclude<LocalJsonParseResult, { ok: true }>['reason']): never {
    const err = new Error(code);
    err.name = 'StrictJsonParseError';
    throw err;
  }

  parseRoot(): unknown {
    this.skipWs();
    if (this.pos >= this.len) this.fail('empty_json');
    if (this.src[this.pos] !== '{') this.fail('ambiguous_envelope');
    const val = this.parseObject(0);
    this.skipWs();
    if (this.pos !== this.len) {
      // Any trailing characters (including a second JSON object or trailing prose) -> reject unambiguously!
      this.fail('ambiguous_envelope');
    }
    return val;
  }

  parseValue(depth: number): unknown {
    if (depth > this.maxDepth) this.fail('max_depth_exceeded');
    this.skipWs();
    if (this.pos >= this.len) this.fail('invalid_syntax');
    const ch = this.src[this.pos]!;
    if (ch === '{') return this.parseObject(depth);
    if (ch === '[') return this.parseArray(depth);
    if (ch === '"') return this.parseString();
    if (ch === 't') return this.parseLiteral('true', true);
    if (ch === 'f') return this.parseLiteral('false', false);
    if (ch === 'n') return this.parseLiteral('null', null);
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
    this.fail('invalid_syntax');
  }

  parseObject(depth: number): Record<string, unknown> {
    if (depth > this.maxDepth) this.fail('max_depth_exceeded');
    if (this.src[this.pos] !== '{') this.fail('invalid_syntax');
    this.pos += 1;
    this.skipWs();

    const out: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();

    if (this.pos < this.len && this.src[this.pos] === '}') {
      this.pos += 1;
      return { ...out };
    }

    while (this.pos < this.len) {
      this.skipWs();
      if (this.src[this.pos] !== '"') this.fail('invalid_syntax');
      const key = this.parseString();
      if (seen.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        this.fail('duplicate_key');
      }
      seen.add(key);

      this.skipWs();
      if (this.src[this.pos] !== ':') this.fail('invalid_syntax');
      this.pos += 1;

      const value = this.parseValue(depth + 1);
      out[key] = value;

      this.skipWs();
      const sep = this.src[this.pos];
      if (sep === '}') {
        this.pos += 1;
        return { ...out };
      }
      if (sep === ',') {
        this.pos += 1;
        this.skipWs();
        if (this.allowTrailingCommas && this.src[this.pos] === '}') {
          this.pos += 1;
          return { ...out };
        }
        continue;
      }
      this.fail('invalid_syntax');
    }
    this.fail('invalid_syntax');
  }

  private parseArray(depth: number): unknown[] {
    if (depth > this.maxDepth) this.fail('max_depth_exceeded');
    if (this.src[this.pos] !== '[') this.fail('invalid_syntax');
    this.pos += 1;
    this.skipWs();

    const arr: unknown[] = [];
    if (this.pos < this.len && this.src[this.pos] === ']') {
      this.pos += 1;
      return arr;
    }

    while (this.pos < this.len) {
      const item = this.parseValue(depth + 1);
      arr.push(item);
      this.skipWs();
      const sep = this.src[this.pos];
      if (sep === ']') {
        this.pos += 1;
        return arr;
      }
      if (sep === ',') {
        this.pos += 1;
        this.skipWs();
        if (this.allowTrailingCommas && this.src[this.pos] === ']') {
          this.pos += 1;
          return arr;
        }
        continue;
      }
      this.fail('invalid_syntax');
    }
    this.fail('invalid_syntax');
  }

  private parseString(): string {
    if (this.src[this.pos] !== '"') this.fail('invalid_syntax');
    this.pos += 1;
    let out = '';
    while (this.pos < this.len) {
      const ch = this.src[this.pos]!;
      const code = this.src.charCodeAt(this.pos);
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (code < 0x20) {
        this.fail('invalid_syntax');
      }
      if (ch === '\\') {
        this.pos += 1;
        if (this.pos >= this.len) this.fail('invalid_syntax');
        const esc = this.src[this.pos]!;
        this.pos += 1;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = this.src.slice(this.pos, this.pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid_syntax');
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          default:
            this.fail('invalid_syntax');
        }
      } else {
        out += ch;
        this.pos += 1;
      }
      if (out.length > this.maxStringChars) this.fail('string_too_long');
    }
    this.fail('invalid_syntax');
  }

  private parseLiteral(lit: string, value: unknown): unknown {
    if (!this.src.startsWith(lit, this.pos)) this.fail('invalid_syntax');
    this.pos += lit.length;
    return value;
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.src[this.pos] === '-') this.pos += 1;
    if (this.pos >= this.len) this.fail('invalid_syntax');
    if (this.src[this.pos] === '0') {
      this.pos += 1;
    } else if (this.src[this.pos]! >= '1' && this.src[this.pos]! <= '9') {
      while (this.pos < this.len && this.src[this.pos]! >= '0' && this.src[this.pos]! <= '9') {
        this.pos += 1;
      }
    } else {
      this.fail('invalid_syntax');
    }
    if (this.pos < this.len && this.src[this.pos] === '.') {
      this.pos += 1;
      const fracStart = this.pos;
      while (this.pos < this.len && this.src[this.pos]! >= '0' && this.src[this.pos]! <= '9') {
        this.pos += 1;
      }
      if (this.pos === fracStart) this.fail('invalid_syntax');
    }
    if (this.pos < this.len && (this.src[this.pos] === 'e' || this.src[this.pos] === 'E')) {
      this.pos += 1;
      if (this.src[this.pos] === '+' || this.src[this.pos] === '-') this.pos += 1;
      const expStart = this.pos;
      while (this.pos < this.len && this.src[this.pos]! >= '0' && this.src[this.pos]! <= '9') {
        this.pos += 1;
      }
      if (this.pos === expStart) this.fail('invalid_syntax');
    }
    const num = Number(this.src.slice(start, this.pos));
    if (!Number.isFinite(num)) this.fail('invalid_syntax');
    return num;
  }

  getPosition(): number {
    return this.pos;
  }

  setPosition(nextPos: number): void {
    this.pos = nextPos;
  }
}

/**
 * F06 Unambiguous Single-Envelope Parser:
 * Strips at most ONE outer markdown JSON fence, rejects leading/trailing prose or multiple
 * JSON objects, rejects duplicate keys at every depth, and enforces size/depth/string bounds.
 */
export function parseStrictSingleJsonEnvelope(
  rawText: string,
  options?: { readonly maxBytes?: number; readonly allowTrailingCommas?: boolean },
): LocalJsonParseResult {
  if (typeof rawText !== 'string') return { ok: false, reason: 'empty_json' };
  const maxBytes = options?.maxBytes ?? MAX_LOCAL_JSON_BYTES;
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    return { ok: false, reason: 'oversized_json' };
  }
  const stripped = stripSingleMarkdownFence(rawText);
  if (stripped.length === 0) return { ok: false, reason: 'empty_json' };

  try {
    const parser = new StrictBoundedJsonParser(stripped, {
      allowTrailingCommas: options?.allowTrailingCommas ?? true,
    });
    const value = parser.parseRoot();
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, reason: 'not_object' };
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid_syntax';
    if (
      msg === 'oversized_json' ||
      msg === 'empty_json' ||
      msg === 'ambiguous_envelope' ||
      msg === 'duplicate_key' ||
      msg === 'max_depth_exceeded' ||
      msg === 'string_too_long' ||
      msg === 'not_object'
    ) {
      return { ok: false, reason: msg };
    }
    return { ok: false, reason: 'invalid_syntax' };
  }
}

/**
 * Bounded state-machine prefix salvage for truncated v2 JSON (`finish_reason === 'length'`).
 * Extracts ONLY syntactically complete, closed section objects `{ kind, body, cites }` inside
 * `"sections": [...]` when top-level `"status"` is strictly `"answer"` (never turns a refusal
 * or `no_evidence` envelope into a success, never invents missing fields, rejects duplicate keys,
 * and rejects sections with unbalanced code fences or display math delimiters).
 */
export function salvageTruncatedV2Sections(
  rawText: string,
  policy: TruncationSalvagePolicyInput,
): TruncationSalvageResult {
  if (!isTruncationSalvageAllowed(policy)) {
    return { ok: false, reason: 'salvage_disallowed_by_policy' };
  }
  if (typeof rawText !== 'string' || Buffer.byteLength(rawText, 'utf8') > MAX_LOCAL_JSON_BYTES) {
    return { ok: false, reason: 'oversized_or_empty' };
  }

  let text = rawText.trim();
  // Strip ONLY a leading ```json fence header if truncated before closing fence
  if (text.startsWith('```')) {
    const firstNl = text.indexOf('\n');
    if (firstNl === -1) return { ok: false, reason: 'incomplete_fence' };
    const header = text.slice(3, firstNl).replace(/\r$/, '').trim().toLowerCase();
    if (header !== '' && header !== 'json') return { ok: false, reason: 'invalid_fence_header' };
    text = text.slice(firstNl + 1).trimStart();
  }

  if (!text.startsWith('{')) {
    return { ok: false, reason: 'ambiguous_prefix' };
  }

  // Walk top-level keys strictly using bounded parser until `"sections": [` is reached.
  const len = text.length;
  let pos = 1;
  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos += 1;
      else break;
    }
  };

  let statusVal: string | null = null;
  const topSeen = new Set<string>();
  let foundSectionsArray = false;

  while (pos < len) {
    skipWs();
    if (text[pos] !== '"') return { ok: false, reason: 'malformed_top_key' };
    const keyParser = new StrictBoundedJsonParser(text);
    keyParser.setPosition(pos);
    let key: unknown;
    try {
      key = keyParser.parseValue(0);
    } catch {
      return { ok: false, reason: 'truncated_before_sections' };
    }
    if (typeof key !== 'string') return { ok: false, reason: 'malformed_top_key' };
    if (topSeen.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { ok: false, reason: 'duplicate_top_key' };
    }
    topSeen.add(key);
    pos = keyParser.getPosition();

    skipWs();
    if (text[pos] !== ':') return { ok: false, reason: 'malformed_colon' };
    pos += 1;
    skipWs();

    if (key === 'sections') {
      if (text[pos] !== '[') return { ok: false, reason: 'sections_not_array' };
      pos += 1;
      foundSectionsArray = true;
      break;
    }

    const valParser = new StrictBoundedJsonParser(text);
    valParser.setPosition(pos);
    let val: unknown;
    try {
      val = valParser.parseValue(1);
    } catch {
      return { ok: false, reason: 'truncated_header_value' };
    }
    if (key === 'status') {
      if (val !== 'answer') return { ok: false, reason: 'non_answer_status' };
      statusVal = 'answer';
    }
    pos = valParser.getPosition();
    skipWs();
    if (text[pos] !== ',') return { ok: false, reason: 'truncated_before_sections' };
    pos += 1;
  }

  if (!foundSectionsArray || statusVal !== 'answer') {
    return { ok: false, reason: 'missing_answer_status_or_sections' };
  }

  const salvaged: Record<string, unknown>[] = [];
  while (pos < len && salvaged.length < MAX_SALVAGED_SECTIONS) {
    skipWs();
    if (pos >= len || text[pos] === ']') break;
    if (text[pos] !== '{') break;

    const itemParser = new StrictBoundedJsonParser(text);
    itemParser.setPosition(pos);
    let obj: Record<string, unknown>;
    try {
      obj = itemParser.parseObject(2);
    } catch {
      // Reached the incomplete truncated tail section -> stop cleanly!
      break;
    }

    // Reject any section whose body has an unclosed code fence or display math block
    if (typeof obj.body === 'string' && hasUnbalancedCodeFenceOrDisplayMath(obj.body)) {
      break;
    }

    salvaged.push(obj);
    pos = itemParser.getPosition();
    skipWs();
    if (text[pos] === ',') {
      pos += 1;
      continue;
    }
    break;
  }

  // If `sections` array closed with `]`, verify any trailing top-level keys do not contain
  // duplicate/forbidden keys or a contradictory non-answer `status` (P2).
  skipWs();
  if (pos < len && text[pos] === ']') {
    pos += 1;
    while (pos < len) {
      skipWs();
      if (pos >= len || text[pos] === '}') break;
      if (text[pos] === ',') {
        pos += 1;
        skipWs();
        if (pos >= len || text[pos] === '}') break;
      }
      if (text[pos] !== '"') break;
      const tailKeyParser = new StrictBoundedJsonParser(text);
      tailKeyParser.setPosition(pos);
      let tailKey: unknown;
      try {
        tailKey = tailKeyParser.parseValue(0);
      } catch {
        break;
      }
      if (typeof tailKey !== 'string') break;
      if (
        topSeen.has(tailKey) ||
        tailKey === '__proto__' ||
        tailKey === 'constructor' ||
        tailKey === 'prototype'
      ) {
        return { ok: false, reason: 'duplicate_top_key' };
      }
      topSeen.add(tailKey);
      pos = tailKeyParser.getPosition();
      skipWs();
      if (text[pos] !== ':') break;
      pos += 1;
      const tailValParser = new StrictBoundedJsonParser(text);
      tailValParser.setPosition(pos);
      try {
        const tailVal = tailValParser.parseValue(1);
        if (tailKey === 'status' && tailVal !== 'answer') {
          return { ok: false, reason: 'non_answer_status' };
        }
        pos = tailValParser.getPosition();
      } catch {
        break;
      }
    }
  }

  if (salvaged.length === 0) {
    return { ok: false, reason: 'no_complete_sections_before_truncation' };
  }

  return {
    ok: true,
    status: 'answer',
    sections: salvaged,
    salvagedCount: salvaged.length,
  };
}
