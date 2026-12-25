export interface DetectedLearnerSignal {
  readonly prefKey: string;
  readonly summary: string;
  readonly kind: 'teaching_habit' | 'concept_struggle';
  readonly subjectLabel: string | null;
}

const QUOTED_TEXT_RE = /«[^«»]*»|“[^“”]*”|"[^"]*"/g;
const NEGATION_OR_EPHEMERAL_RE =
  /\b(?:don['’]?t\s+remember|do\s+not\s+remember|don['’]?t\s+save|just\s+(?:for\s+)?this\s+(?:once|question|time)|only\s+this\s+time|ne\s+retiens\s+pas|juste\s+pour\s+cette\s+question|seulement\s+cette\s+fois|not\s+(?:french|english|arabic)|pas\s+en\s+(?:fran[cç]ais|anglais|arabe))\b/iu;
const PROMPT_INJECTION_OR_PII_RE =
  /<\s*\/?\s*(?:untrusted_|script|system)|ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|\b(?:system\s*:|assistant\s*:|developer\s*:)\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:https?:\/\/|sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{10,})\b|\b(?:\+?\d[\d\s-]{8,}\d)\b/i;

const HABIT_PATTERNS: readonly {
  readonly re: RegExp;
  readonly prefKey: string;
  readonly summary: string;
}[] = [
  {
    re: /\b(?:always\s+(?:give\s+me\s+|start\s+with\s+)?hints?|prefer\s+hints?\s+(?:first|before)|don['’]?t\s+spoil\s+(?:answers?|solutions?)|donne-moi\s+toujours\s+des?\s+indices?|je\s+prefere\s+des?\s+indices?\s+d['’]abord|toujours\s+me\s+guider\s+sans\s+(?:donner\s+)?la\s+reponse)\b|اعطني\s+دائما\s+تلميحات/iu,
    prefKey: 'habit:guided_hints',
    summary: 'Prefers progressive hints before seeing the final solution',
  },
  {
    re: /\b(?:always\s+show\s+(?:all|every)\s+(?:algebraic\s+)?steps?|never\s+skip\s+(?:algebraic\s+)?steps?|montre\s+toujours\s+toutes?\s+les\s+etapes|ne\s+saute\s+jamais\s+d['’]etapes)\b|اظهر\s+دائما\s+كل\s+الخطوات/iu,
    prefKey: 'habit:show_all_steps',
    summary: 'Wants every algebraic and logical step shown explicitly',
  },
  {
    re: /\b(?:always\s+(?:check|include|verify)\s+(?:si\s+)?units?|always\s+state\s+domain\s+conditions?|verifie\s+toujours\s+les\s+unites|precise\s+toujours\s+le\s+domaine)\b|تحقق\s+دائما\s+من\s+الوحدات/iu,
    prefKey: 'habit:verify_units_domain',
    summary: 'Always verify SI units and mathematical domain conditions',
  },
  {
    re: /\b(?:always\s+(?:keep\s+it|be)\s+(?:short|brief|concise)|prefer\s+concise\s+answers?|fais\s+toujours\s+court|je\s+prefere\s+des?\s+reponses?\s+courtes?)\b|اجعل\s+الاجابة\s+مختصرة\s+دائما/iu,
    prefKey: 'habit:direct_concise',
    summary: 'Prefers concise, direct explanations with minimal filler',
  },
  {
    re: /\b(?:always\s+give\s+(?:a\s+)?(?:geometric|physical|intuitive)\s+(?:intuition|meaning)|start\s+with\s+intuition|commence\s+toujours\s+par\s+l['’]intuition|donne\s+toujours\s+le\s+sens\s+(?:physique|geometrique))\b/iu,
    prefKey: 'habit:intuition_first',
    summary: 'Learns best when explanations start with physical or geometric intuition',
  },
];

const STRUGGLE_PATTERNS: readonly RegExp[] = [
  /\b(?:i\s+(?:always\s+)?(?:struggle\s+with|mix\s+up|confuse|get\s+confused\s+(?:by|with)|have\s+trouble\s+with|forget))\s+([^.?!;\n]{4,75})/iu,
  /\b(?:je\s+(?:confonds\s+toujours|galere\s+(?:avec|sur)|n['’]arrive\s+(?:jamais\s+)?a\s+comprendre|bloque\s+toujours\s+sur|oublie\s+toujours))\s+([^.?!;\n]{4,75})/iu,
  /(?:أواجه\s+صعوبة\s+في|دائما\s+أخلط\s+بين|أخلط\s+بين)\s+([^.?!؛\n]{4,75})/u,
];

function foldForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toAsciiSlug(text: string): string {
  const folded = foldForMatch(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (folded.length >= 3) return folded.slice(0, 32);
  // Deterministic non-Latin fallback hash-free codepoint tag
  let acc = 0;
  for (let i = 0; i < text.length; i += 1) {
    acc = (acc * 31 + text.charCodeAt(i)) >>> 0;
  }
  return `topic_${acc.toString(36)}`;
}

/**
 * Pure, deterministic detector for durable student learning preferences and concept struggles.
 * Strips quoted text before matching, rejects ephemeral/negated turns, and blocks PII or
 * prompt-injection patterns so memory stays clean, high-signal, and safe.
 */
export function detectLearnerSignal(
  prompt: string,
  options: { readonly subjectLabel?: string | null } = {},
): DetectedLearnerSignal | null {
  if (typeof prompt !== 'string') return null;
  const trimmed = prompt.trim();
  if (trimmed.length < 10 || trimmed.length > 1500) return null;
  if (PROMPT_INJECTION_OR_PII_RE.test(trimmed)) return null;

  // Strip quoted titles/excerpts so document names like «Always check units» never trigger memory.
  const unquoted = trimmed.replace(QUOTED_TEXT_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!unquoted) return null;

  const folded = foldForMatch(unquoted);
  if (NEGATION_OR_EPHEMERAL_RE.test(folded)) return null;

  const subjectLabel = options.subjectLabel?.trim() || null;

  for (const habit of HABIT_PATTERNS) {
    if (habit.re.test(folded) || habit.re.test(unquoted)) {
      return {
        prefKey: habit.prefKey,
        summary: habit.summary,
        kind: 'teaching_habit',
        subjectLabel,
      };
    }
  }

  for (const re of STRUGGLE_PATTERNS) {
    const match = re.exec(folded) ?? re.exec(unquoted);
    if (match && match[1]) {
      const rawTopic = match[1].trim().replace(/[,:;]+$/, '').trim();
      if (rawTopic.length < 4 || PROMPT_INJECTION_OR_PII_RE.test(rawTopic)) continue;
      const cleanTopic = rawTopic.slice(0, 72);
      const subjectPrefix = subjectLabel ? `${toAsciiSlug(subjectLabel).slice(0, 16)}:` : '';
      const prefKey = `struggle:${subjectPrefix}${toAsciiSlug(cleanTopic)}`.slice(0, 64);
      const summary = subjectLabel
        ? `Watch out in ${subjectLabel}: often struggles with ${cleanTopic}`.slice(0, 130)
        : `Often struggles with ${cleanTopic}`.slice(0, 130);
      return {
        prefKey,
        summary,
        kind: 'concept_struggle',
        subjectLabel,
      };
    }
  }

  return null;
}
