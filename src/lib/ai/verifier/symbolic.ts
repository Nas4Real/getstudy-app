import { createHash } from 'node:crypto';
import type { CanonicalEvidenceSpan } from '../packing.ts';
import { formatTutorBlockPlainText, type ValidatedTutorBlock } from '../tutor-types.ts';
import type { VerifiedCitation } from '../tutor-output.ts';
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
    .replace(/≠|=\u0338/g, '!=')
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
  return formatTutorBlockPlainText(block);
}

export function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

export function countSetOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
}

// F02: Detect claims explicitly attributing content to the student's specific PDF/course/professor/page
// even when the model attempts to label the section `provenance: "general"`.
const COURSE_SPECIFIC_CLAIM_LATIN_RE =
  /(?:^\s*page\s+\d+\s*[:—-]|(?:\b(?:a\s+la\s+page\s+\d+|dans\s+(?:la\s+|le\s+|ce\s+|cet\s+|cette\s+|l['’])?(?:page|chapitre|partie|section|cours|pdf|document|support|exercice\s+\d+\s+du\s+(?:cours|td|tp|pdf|chapitre))\b(?:[\s\S]{0,40}\b(?:cours|professeur|prof|explique|indique|dit|montre|affirme|precise|definit)|(?=,|\s*:|\s+de|\s+du|\s+un|\s+une|\s+le|\s+la))|(?:ton|votre|le)\s+(?:professeur|prof|cours|chapitre\s+\d+|pdf|document)\s+(?:explique|indique|dit|montre|affirme|precise|definit|mentionne)|d['’]apres\s+(?:la\s+page|le\s+chapitre|ton\s+cours|votre\s+cours|le\s+cours|le\s+pdf)|selon\s+(?:la\s+page|le\s+chapitre|ton\s+cours|votre\s+cours|le\s+cours|le\s+pdf)|(?:on|in)\s+page\s+\d+\s+of\s+(?:your|the)\s+(?:course|pdf|document|notes|chapter)|in\s+this\s+(?:pdf|course|document|chapter)\b|according\s+to\s+(?:page\s+\d+|the\s+pdf|your\s+notes|the\s+course|chapter\s+\d+)|(?:your|the)\s+(?:professor|teacher|course|pdf|chapter\s+\d+)\s+(?:explains|states|says|shows|defines|claims))\b))/i;

const COURSE_SPECIFIC_CLAIM_AR_RE =
  /(?:في\s+(?:الصفحة|الفصل|الدرس)\s*\d*[\s\S]{0,30}(?:الأستاذ|الدرس|يشرح|يقول|يذكر|يعرّف)|حسب\s+(?:الدرس|الصفحة|الفصل|الملف|المستند))/u;

export function containsCourseSpecificClaim(text: string): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) return false;
  return (
    COURSE_SPECIFIC_CLAIM_LATIN_RE.test(foldAccentLower(text)) ||
    COURSE_SPECIFIC_CLAIM_AR_RE.test(text)
  );
}

// Explicit negation markers in FR / EN / AR
const NEGATION_CLAUSE_RE =
  /\b(?:ne\s+(?:s['’]|se\s+|l['’]|y\s+|en\s+)?[a-z]+\s+(?:pas|jamais|plus|aucun|aucune|point)|n['’][a-z]+\s+(?:pas|jamais|plus|aucun|aucune)|(?:do|does|did|is|are|was|were|can|could|will|would|should|must)\s+not\b|cannot\b|never\b|does\s+not\s+apply|not\s+applicable|ne\s+s['’]applique\s+pas)\b|≠|(?:لا\s+ينطبق|ليس|لا\s+يساوي|غير\s+صالح)/iu;

/**
 * Detects when a cited micro-span explicitly negates a clause whose shared topic/predicate
 * is asserted affirmatively by the model's claim without any negation (e.g.
 * "ne s'applique pas aux dipôles non linéaires" -> "s'applique aux dipôles non linéaires").
 */
export function detectNegationContradiction(claimText: string, citedText: string): string | null {
  const foldedCited = foldAccentLower(citedText);
  const foldedClaim = foldAccentLower(claimText);

  const citedNeg = NEGATION_CLAUSE_RE.exec(foldedCited);
  if (!citedNeg) return null;

  // If the claim itself preserves a negation marker, do not flag simple polarity inversion.
  if (NEGATION_CLAUSE_RE.test(foldedClaim)) return null;

  // Inspect the negated tail inside the cited micro-span (up to 90 chars after negation match)
  const negTail = citedText.slice(citedNeg.index, Math.min(citedText.length, citedNeg.index + 120));
  const negTailStems = extractContentStems(negTail);
  const claimStems = extractContentStems(claimText);
  const overlap = countSetOverlap(negTailStems, claimStems);

  if (negTailStems.size >= 2 && overlap >= 2) {
    return 'Claim asserts affirmatively a predicate/subject that is explicitly negated in the cited course micro-span';
  }
  return null;
}

const MATH_VAR_ATOM =
  '(?:\\\\(?:alpha|beta|gamma|delta|epsilon|theta|lambda|mu|omega|rho|sigma|phi|psi)|\\p{L})';

const DOMAIN_RESTRICTION_RE = new RegExp(
  `(?:${MATH_VAR_ATOM}\\s*(?:≠|!=|\\\\neq?)\\s*-?\\d+(?:[.,]\\d+)?|` +
    `\\|\\s*${MATH_VAR_ATOM}\\s*\\|\\s*(?:<|<=|≤|\\\\leq?)\\s*\\d+(?:[.,]\\d+)?|` +
    `${MATH_VAR_ATOM}\\s*(?:[><]=?|≥|≤|\\\\geq?|\\\\leq?)\\s*-?\\d+(?:[.,]\\d+)?|` +
    `\\b(?:seulement\\s+si|uniquement\\s+si|ssi|si\\s+et\\s+seulement\\s+si|a\\s+condition\\s+que|non\\s+nul(?:le)?|strictement\\s+positif|only\\s+when|only\\s+if|iff|if\\s+and\\s+only\\s+if|provided\\s+that|nonzero|non-zero)\\b)`,
  'iu',
);

const UNIVERSAL_QUANTIFIER_RE =
  /\b(?:pour\s+tout\b|pour\s+tous\b|toujours\b|dans\s+tous\s+les\s+cas|quel\s+que\s+soit|for\s+every\b|for\s+all\b|always\b|in\s+all\s+cases)\b|(?<![\p{L}\p{N}_])(?:دائما|دائمًا|لكل|في\s+جميع\s+الحالات)(?![\p{L}\p{N}_])/iu;

// Scoped per claim sentence/clause: ONLY exempts a clause that explicitly negates or warns
// against the misconception inside that same sentence (never a bare "Erreur fréquente : <false claim>"
// and never a pitfall note elsewhere in the block).
const CLAUSE_EXPLICIT_MISCONCEPTION_GUARD_RE =
  /\b(?:ne\s+pas\s+(?:confondre|croire|penser|dire|supposer)|(?:il\s+est\s+|c['’]est\s+)?faux\s+de\s+(?:dire|croire|penser|supposer)|evite[rz]?\s+de\s+(?:croire|penser|confondre)|do\s+not\s+(?:confuse|assume|think|believe)|don['’]t\s+(?:confuse|assume|think|believe)|wrong\s+to\s+(?:say|think|assume|believe)|avoid\s+(?:thinking|assuming|confusing))\b/i;

/**
 * Detects conditional/domain amputation: cited micro-span states a domain restriction
 * (e.g. `x ≠ 0`, `α > 1`, `|x| < 1`, `R > 0`, `ssi`, `only when`), while the claim generalizes
 * with an unconditional universal quantifier (`pour tout`, `toujours`, `for every`, `always`)
 * without preserving the restriction.
 */
export function detectDomainOrConditionAmputation(claimText: string, citedText: string): string | null {
  const foldedCited = foldAccentLower(citedText);
  const foldedClaim = foldAccentLower(claimText);
  if (!DOMAIN_RESTRICTION_RE.test(foldedCited)) return null;
  if (!UNIVERSAL_QUANTIFIER_RE.test(foldedClaim)) return null;
  if (DOMAIN_RESTRICTION_RE.test(foldedClaim)) return null;
  return 'Claim generalizes unconditionally while omitting a domain or validity restriction stated in the cited course micro-span';
}

const CLAUSE_SPLIT_RE = /[;,.!?]+/;
const CLAIM_SENTENCE_SPLIT_RE = /[.!?\n;]+/;
const FR_CLAUSE_VERB_RE = /\s+(?:contient|stocke|est|represente|donne)\s+/i;
const EN_CLAUSE_VERB_RE = /\s+(?:contains?|stores?|holds?|is|represents?)\s+/i;
const LEADING_CONJ_ART_RE =
  /^(?:(?:et\s+|mais\s+|tandis\s+qu['’]\s*|and\s+|but\s+|whereas\s+|while\s+))?(?:(?:une?\s+|le\s+|la\s+|les\s+|l['’]\s*|an?\s+|the\s+))?/i;
const LEADING_OBJ_ART_RE = /^(?:(?:une?\s+|le\s+|la\s+|les\s+|l['’]\s*|an?\s+|the\s+))?/i;

function stripBoundedParentheticals(text: string): string {
  return text.replace(/\([^()]{1,96}\)/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseDefinitionClause(clause: string): { readonly subj: string; readonly obj: string } | null {
  const trimmed = clause.trim();
  if (trimmed.length < 6 || trimmed.length > 160) return null;
  const m = FR_CLAUSE_VERB_RE.exec(trimmed) ?? EN_CLAUSE_VERB_RE.exec(trimmed);
  if (!m || m.index === 0) return null;
  const rawSubj = trimmed.slice(0, m.index).trim().replace(LEADING_CONJ_ART_RE, '').trim();
  const rawObj = trimmed
    .slice(m.index + m[0].length)
    .trim()
    .replace(LEADING_OBJ_ART_RE, '')
    .trim();
  if (rawSubj.length < 2 || rawSubj.length > 48 || rawObj.length < 2 || rawObj.length > 64) {
    return null;
  }
  return { subj: rawSubj, obj: rawObj };
}

/**
 * Detects contrastive definition inversion in strictly linear O(N) time (ReDoS-proof):
 * e.g. cited micro-span states
 * "Une variable normale contient une valeur (ex: int x = 8) ; un pointeur int *p = &x contient l'adresse mémoire",
 * while the claim states "Un pointeur contient directement la valeur de la variable"
 * (assigning subject A's defining object to subject B without mentioning subject B's defining object).
 * Evaluates each claim sentence independently so a pitfall note elsewhere in the block
 * never exempts a false swapped claim in another sentence.
 */
export function detectContrastiveDefinitionSwap(claimText: string, citedText: string): string | null {
  const foldedCited = stripBoundedParentheticals(foldAccentLower(citedText));
  const foldedClaim = foldAccentLower(claimText);

  const claimClauses = foldedClaim
    .split(CLAIM_SENTENCE_SPLIT_RE)
    .map((c) => c.trim())
    .filter((c) => c.length >= 6);
  if (claimClauses.length === 0) return null;

  const citedClauses = foldedCited
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter((c) => c.length >= 6);

  const defPairs: Array<{
    readonly subjAStems: Set<string>;
    readonly objAStems: Set<string>;
    readonly subjBStems: Set<string>;
    readonly objBStems: Set<string>;
  }> = [];

  for (let i = 0; i + 1 < citedClauses.length; i += 1) {
    const defA = parseDefinitionClause(citedClauses[i]!);
    if (!defA) continue;
    const defB = parseDefinitionClause(citedClauses[i + 1]!);
    if (!defB) continue;

    const subjAStems = extractContentStems(defA.subj);
    const objAStems = extractContentStems(defA.obj);
    const subjBStems = extractContentStems(defB.subj);
    const objBStems = extractContentStems(defB.obj);
    if (subjBStems.size === 0 || objAStems.size === 0 || objBStems.size === 0) continue;
    defPairs.push({ subjAStems, objAStems, subjBStems, objBStems });
  }
  if (defPairs.length === 0) return null;

  for (const claimClause of claimClauses) {
    if (CLAUSE_EXPLICIT_MISCONCEPTION_GUARD_RE.test(claimClause)) continue;
    if (NEGATION_CLAUSE_RE.test(claimClause)) continue;
    const claimStems = extractContentStems(claimClause);

    for (const { subjAStems, objAStems, subjBStems, objBStems } of defPairs) {
      const mentionsSubjB = setsIntersect(claimStems, subjBStems);
      const mentionsObjA = setsIntersect(claimStems, objAStems);
      const mentionsObjB = setsIntersect(claimStems, objBStems);
      const mentionsSubjA = setsIntersect(claimStems, subjAStems);

      if (mentionsSubjB && mentionsObjA && !mentionsObjB) {
        const firstSubjB = [...subjBStems].find((s) => claimClause.includes(s));
        const firstObjA = [...objAStems].find((s) => claimClause.includes(s));
        if (firstSubjB && firstObjA && claimClause.indexOf(firstSubjB) < claimClause.indexOf(firstObjA)) {
          if (!setsIntersect(subjAStems, subjBStems) || !mentionsSubjA) {
            return 'Claim attributes the contrasted concept property to the wrong entity from the cited definition';
          }
          if (claimClause.indexOf(firstSubjB) < 25) {
            return 'Claim attributes the contrasted concept property to the wrong entity from the cited definition';
          }
        }
      }
    }
  }
  return null;
}

const ARABIC_SCRIPT_RE = /[\u0621-\u064A]/g;
const LATIN_SCRIPT_RE = /[A-Za-z]/g;
const EN_FUNCTION_RE = /\b(?:the|is|are|stores|holds|instead|of|with|that|this|which|from|into|a|an)\b/gi;
const FR_FUNCTION_RE = /\b(?:le|la|les|un|une|des|est|sont|contient|stocke|dans|avec|pour|qui|que|sur|par)\b/gi;

/**
 * F03: Detects when the model's prose language differs from the cited source micro-span's language
 * (e.g., Arabic/Darija or English explanation grounded in a French PDF).
 */
export function detectCrossLanguageMismatch(claimText: string, citedText: string): boolean {
  const claimAr = (claimText.match(ARABIC_SCRIPT_RE) ?? []).length;
  const claimLat = (claimText.match(LATIN_SCRIPT_RE) ?? []).length;
  const citedAr = (citedText.match(ARABIC_SCRIPT_RE) ?? []).length;
  const citedLat = (citedText.match(LATIN_SCRIPT_RE) ?? []).length;

  // Arabic script response citing Latin script PDF (or vice versa):
  // Require genuine script dominance so a handful of foreign chars cannot game same-language verification.
  if (
    (claimAr >= 8 && claimAr >= claimLat * 0.4 && citedLat >= 12 && citedAr < 4) ||
    (citedAr >= 8 && claimLat >= 12 && claimLat > claimAr * 2 && citedLat < 4)
  ) {
    return true;
  }

  // English response citing French PDF (or vice versa)
  const foldedClaim = foldAccentLower(claimText);
  const foldedCited = foldAccentLower(citedText);
  const claimEn = (foldedClaim.match(EN_FUNCTION_RE) ?? []).length;
  const claimFr = (foldedClaim.match(FR_FUNCTION_RE) ?? []).length;
  const citedEn = (foldedCited.match(EN_FUNCTION_RE) ?? []).length;
  const citedFr = (foldedCited.match(FR_FUNCTION_RE) ?? []).length;

  if (claimEn >= 3 && claimEn > claimFr * 2 && citedFr >= 2 && citedFr >= citedEn * 2) {
    return true;
  }
  if (claimFr >= 3 && claimFr > claimEn * 2 && citedEn >= 2 && citedEn >= citedFr * 2) {
    return true;
  }

  return false;
}
