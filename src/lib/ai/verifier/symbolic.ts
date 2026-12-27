import { createHash } from 'node:crypto';
import type { CanonicalEvidenceSpan } from '../packing.ts';
import type { ValidatedTutorBlock, VerifiedCitation } from '../tutor-output.ts';
import { normalizeLatexToAscii } from './arithmetic.ts';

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

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function foldAccentLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function extractContentStems(text: string): Set<string> {
  const folded = foldAccentLower(text);
  const latinTokens = folded.match(/[a-z0-9]+/g) ?? [];
  const arabicTokens = text.match(/[\u0621-\u064A0-9]{2,}/g) ?? [];
  const stems = new Set<string>();
  for (const tok of latinTokens) {
    if (tok.length < 3 || STOPWORDS.has(tok)) continue;
    const stem = tok.length >= 5 && tok.endsWith('s') ? tok.slice(0, -1) : tok;
    stems.add(stem);
    if (stem.length >= 6) stems.add(stem.slice(0, 5));
  }
  for (const tok of arabicTokens) {
    const stripped = tok.startsWith('ال') && tok.length > 3 ? tok.slice(2) : tok;
    stems.add(stripped);
  }
  return stems;
}

const GREEK_TO_ASCII: Readonly<Record<string, string>> = {
  'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'ε': 'epsilon', 'ζ': 'zeta',
  'η': 'eta', 'θ': 'theta', 'λ': 'lambda', 'μ': 'mu', 'ν': 'nu', 'ξ': 'xi',
  'π': 'pi', 'ρ': 'rho', 'σ': 'sigma', 'τ': 'tau', 'φ': 'phi', 'χ': 'chi',
  'ψ': 'psi', 'ω': 'omega', 'Δ': 'Delta', 'Σ': 'Sigma', 'Π': 'Pi', 'Ω': 'Omega',
  'Φ': 'Phi', 'Ψ': 'Psi', 'Λ': 'Lambda', 'Γ': 'Gamma',
};

export function extractMathSymbolsAndNumbers(text: string): Set<string> {
  const normalized = normalizeLatexToAscii(text);
  const out = new Set<string>();
  for (const m of normalized.matchAll(/\b\d+(?:[.,]\d+)?\b/g)) {
    out.add(m[0].replace(',', '.'));
  }
  for (const ch of text) {
    const mapped = GREEK_TO_ASCII[ch];
    if (mapped) out.add(mapped.toLowerCase());
  }
  for (const m of text.matchAll(/\\(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|chi|psi|omega)\b/gi)) {
    out.add(m[1].toLowerCase());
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


export interface SimpleBinaryEquation {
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

export function extractSimpleBinaryEquations(text: string): readonly SimpleBinaryEquation[] {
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

export function hasOperatorContradiction(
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
  /\b(exercice|exercise|exo|question|theoreme|theorem|lemme|lemma|proposition|corollaire|corollary|definition|chapitre|chapter|section|td|tp|page)\s*(?:(?:n°|no\.?|#)\s*)?(\d+(?:\.\d+)?)\b|\bp\.\s*(\d+)\b/gi;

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

export function extractStructuralRefs(text: string): ReadonlySet<string> {
  // Collapse consecutive whitespace once before matching so STRUCTURAL_REF_RE stays strictly O(N) (#34).
  const folded = foldAccentLower(text).replace(/\s+/g, ' ');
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

export function verifyCitationIntegrity(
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

export function getBlockPlainText(block: ValidatedTutorBlock): string {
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

export function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}
