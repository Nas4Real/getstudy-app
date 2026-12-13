type Candidate = { documentId: string; page: number; excerpt: string; mimeType: string };
export type Bounds = [number, number, number, number];

export type VisualPlan<T> = { kind: 'visual'; citation: T; label?: string; wholePage: boolean };

const visualCue = /\b(?:graphiques?|graphs?|figures?|schemas?|diagrams?|chronogrammes?|courbes?|tableaux?|tables?|equations?|formules?|formulas?|axes?|axis|legendes?|legends?)\b/u;
const surroundingContext = /\b(?:axes?|axis|legendes?|legends?|unites?|units?|etiquettes?|labels?|titres?|panneaux?|panels?|compare[rz]?|comparer)\b/u;
const regionLabel = /\b(?:fig(?:ure)?\.?|graphique|graph|tableau|table|equation)\s+\d{1,4}(?:[.-]\d{1,4}){0,2}(?![\w-]|\.\d)/u;
const definition = /^(?:qu['’]est-ce qu(?:['’]|\s)|c['’]est quoi\b|definis\b|define\b|what is (?:an? |the term ))/u;

function normalized(text: string) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function canonicalLabel(text: string) {
  return text.replace(/^fig\.? /u, 'figure ');
}

export function chooseEvidence<T extends Candidate>(question: string, citations: T[]): VisualPlan<T> | { kind: 'text' | 'unresolved' } {
  const wording = normalized(question);
  const reference = regionLabel.exec(wording)?.[0];
  const label = reference && canonicalLabel(reference);
  const page = /\bpage\s+(\d+)\b/u.exec(wording)?.[1];
  if (!label && !citations[0]?.mimeType.startsWith('image/') &&
      (!visualCue.test(wording) || (!page && definition.test(wording)))) return { kind: 'text' };

  let candidates = page ? citations.filter((entry) => entry.page === Number(page)) : citations;
  if (!page && label) {
    const pattern = new RegExp(regionLabel, 'gu');
    candidates = candidates.filter(({ excerpt }) =>
      [...normalized(excerpt).matchAll(pattern)].some(([match]) => canonicalLabel(match) === label));
  }
  const first = candidates[0];
  if (!first || candidates.some((entry) => entry.documentId !== first.documentId || entry.page !== first.page)) {
    return { kind: 'unresolved' };
  }
  return { kind: 'visual', citation: first, label, wholePage: !label || surroundingContext.test(wording) };
}

export function readBounds(value: unknown): Bounds | null {
  if (!Array.isArray(value) || value.length !== 4 ||
      value.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0 || entry > 1)) return null;
  const [x0, y0, x1, y1] = value;
  return x0 < x1 && y0 < y1 ? [x0, y0, x1, y1] : null;
}

export function chooseRegion(plan: VisualPlan<Candidate>, page: unknown) {
  if (plan.wholePage || !plan.label || !page || typeof page !== 'object' || !('regions' in page) ||
      !Array.isArray(page.regions)) return null;
  const matches = page.regions.flatMap((region, index) => {
    if (typeof region?.label !== 'string' || canonicalLabel(normalized(region.label)) !== plan.label) return [];
    const bounds = readBounds([region.x0, region.y0, region.x1, region.y1]);
    return bounds ? [{ bounds, ordinal: index + 1 }] : [];
  });
  if (matches.length > 1) return 'ambiguous' as const;
  return matches[0] ?? null;
}
