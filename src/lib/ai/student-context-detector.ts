import { createHash } from 'node:crypto';
import type { TutorAcademicLevel } from './tutor-context.ts';

export type DetectedContextSource = 'chat' | 'timetable' | 'documents' | 'subjects';

export interface DetectedStudentContext {
  readonly academicLevel: TutorAcademicLevel;
  readonly detectedTrack: string;
  readonly detectedSource: DetectedContextSource;
  readonly confidence: number;
  readonly sourceKey: string;
}

export interface DetectorDocumentRow {
  readonly id: string;
  readonly title: string;
  readonly file_name: string;
  readonly category: string;
  readonly created_at: string | null;
}

export interface DetectorPassageRow {
  readonly document_id: string;
  readonly page_number: number;
  readonly passage_number?: number;
  readonly passage: string;
  readonly storage_version?: string | null;
}

export interface DetectorSubjectRow {
  readonly name: string;
}

export interface DetectorChapterRow {
  readonly title: string;
}

export interface TimetableSubjectCandidate {
  readonly name: string;
  readonly slug: string;
}

const PROMPT_INJECTION_OR_PII_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|system)|system\s+prompt|<\/?(?:system|assistant|untrusted_evidence|tool)|(?:^|\s)(?:\+?\d[\d\s-]{8,}|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}))/i;

function foldLatin(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function stripQuotedSpans(text: string): string {
  return text
    .replace(/«[^»]{0,400}»/g, ' ')
    .replace(/"[^"]{0,400}"/g, ' ')
    .replace(/“[^”]{0,400}”/g, ' ')
    .replace(/`[^`]{0,400}`/g, ' ');
}

function cleanTrackLabel(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—:,\s]+|[-–—:,\s]+$/g, '')
    .trim()
    .slice(0, 120);
}

interface LevelMatch {
  readonly academicLevel: TutorAcademicLevel;
  readonly detectedTrack: string;
}

function matchExplicitTrackAndLevel(rawText: string, requireSelfIntro: boolean): LevelMatch | null {
  const cleaned = stripQuotedSpans(rawText).trim();
  if (!cleaned || cleaned.length > 4000) return null;
  if (PROMPT_INJECTION_OR_PII_RE.test(cleaned)) return null;

  const folded = foldLatin(cleaned);

  if (requireSelfIntro) {
    const hasLatinSelfIntro =
      /\b(?:je suis|j'etudie|je prepare|je fais|ma classe|mon niveau|en classe de|etudiant(?:e)? en|eleve en|i am|i'm|im|studying|preparing for|my level|my class|in grade|majoring in)\b/.test(
        folded,
      );
    const hasArabicSelfIntro = /(?:أنا|انا|أدرس|ادرس|مستواي|صفي|قسمي|شعبة|أحضر|احضر)/.test(cleaned);
    if (!hasLatinSelfIntro && !hasArabicSelfIntro) return null;
  }

  // 1. Prépa / CPGE (MP, PC, PSI, PT, MPSI, PCSI, MP2I, 1MP, 2MP1, etc.)
  const prepaMatch = folded.match(
    /\b(?:(?:1ere?|2eme?|2e|premiere|deuxieme)\s+(?:annee\s+)?)?(?:cpge|prepa(?:ratoire)?)\s*(mp2i|mpsi|pcsi|ptsi|psi|mp\*?|pc\*?|pt\*?|tsi|bcpst|ecg|math(?:s)?(?:\s*[-/]\s*physique)?|physique\s*[-/]\s*chimie|techno(?:logie)?)?\b/,
  );
  if (prepaMatch) {
    const branch = prepaMatch[1] ? prepaMatch[1].toUpperCase().replace(/\s+/g, ' ') : '';
    return {
      academicLevel: 'prepa',
      detectedTrack: cleanTrackLabel(branch ? `Prépa ${branch}` : 'Prépa'),
    };
  }
  const prepaCodeMatch = cleaned.match(/\b([12]\s*(?:MP\*?|PC\*?|PSI\*?|PT\*?|MPSI|PCSI|MP2I|BG|TM)\d?)\b/);
  if (prepaCodeMatch) {
    return {
      academicLevel: 'prepa',
      detectedTrack: cleanTrackLabel(`Prépa ${prepaCodeMatch[1].replace(/\s+/g, '')}`),
    };
  }
  if (/(?:تحضيري|الأقسام التحضيرية|الاقسام التحضيرية|معهد تحضيري)/.test(cleaned)) {
    return { academicLevel: 'prepa', detectedTrack: 'Prépa' };
  }

  // 2. Engineering Cycle (Cycle Ingénieur / ING-1 / ING-2 / engineering student / etc.)
  const ingMatch = folded.match(
    /\b(?:cycle\s+ingenieur|ecole\s+d'?ingenieur|ingenierie|engineering\s+(?:school|degree|program|student|major|undergrad)|studying\s+engineering|ing[-_\s]?[1-5])\s*([a-z0-9\s-]{0,32})?/,
  );
  if (ingMatch) {
    const code = cleaned.match(/\b(ING[-_\s]?[1-5](?:\s+[A-Z]{2,6})?)\b/i)?.[1];
    return {
      academicLevel: 'ingenieur',
      detectedTrack: cleanTrackLabel(code ? code.toUpperCase() : 'Cycle Ingénieur'),
    };
  }
  if (/(?:هندسة|سلك الهندسة|مهندس)/.test(cleaned)) {
    return { academicLevel: 'ingenieur', detectedTrack: 'Cycle Ingénieur' };
  }

  // 3. Master / M1 / M2 / Grad
  const masterMatch = folded.match(
    /\b(?:master(?:'s)?\s*[12]?|mast[eè]re\s*[12]?|m[12]\s+(?:info(?:rmatique)?|math(?:s|ematiques)?|physique|data|ia|ai|finance|economie|chimie|biologie|droit)|graduate\s+(?:student|program))\b/,
  );
  if (masterMatch) {
    const label = cleaned.match(/\b(M[12]|Master\s*[12]?|Mast[eè]re\s*[12]?)\b/i)?.[1] ?? 'Master';
    return {
      academicLevel: 'master',
      detectedTrack: cleanTrackLabel(label),
    };
  }
  if (/(?:ماستر|ماجستير)/.test(cleaned)) {
    return { academicLevel: 'master', detectedTrack: 'Master' };
  }

  // 4. Licence / L1 / L2 / L3 / Bachelor / Undergrad
  const licenceMatch = folded.match(
    /\b(?:licence\s*[123]?|l[123]\s+(?:info(?:rmatique)?|math(?:s|ematiques)?|physique|chimie|biologie|economie|gestion|droit|svt|spi|miashs)|bachelor(?:'s)?|undergrad(?:uate)?|(?:1st|2nd|3rd)\s+year\s+university)\b/,
  );
  if (licenceMatch) {
    const rawL = cleaned.match(
      /\b((?:Licence|L)[123](?:\s+[A-Za-zÀ-ÿ0-9]{2,20})?)\b/i,
    )?.[1];
    return {
      academicLevel: 'licence',
      detectedTrack: cleanTrackLabel(rawL ?? 'Licence'),
    };
  }
  if (/(?:إجازة|اجازة|ليسانس|سنة (?:أولى|اولى|ثانية|ثالثة) جامعي)/.test(cleaned)) {
    return { academicLevel: 'licence', detectedTrack: 'Licence' };
  }

  // 5. Bac / Terminale / 4ème secondaire
  const bacMatch = folded.match(
    /\b(?:bac(?:calaureat)?|terminale|4(?:eme|e)\s+(?:annee\s+)?(?:secondaire|lycee))\s*(math(?:s|ematiques)?|sciences?(?:\s+exp(?:erimentales?)?)?|technique|info(?:rmatique)?|eco(?:nomie)?(?:\s*(?:et|&)?\s*gestion)?|lettres?|sport|s|es|l)?\b/,
  );
  if (bacMatch) {
    const spec = bacMatch[1] ? bacMatch[1].replace(/\s+/g, ' ').trim() : '';
    const specNice = spec
      ? spec
          .split(' ')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ')
      : '';
    return {
      academicLevel: 'bac',
      detectedTrack: cleanTrackLabel(specNice ? `Bac ${specNice}` : 'Bac'),
    };
  }
  const arBacMatch = cleaned.match(/(?:بكالوريا|البكالوريا|باك)\s*(رياضيات|علوم تجريبية|علوم|تقنية|إعلامية|اعلامية|اقتصاد|آداب|اداب)?/);
  if (arBacMatch) {
    const spec = arBacMatch[1] ? ` ${arBacMatch[1]}` : '';
    return {
      academicLevel: 'bac',
      detectedTrack: cleanTrackLabel(`Bac${spec}`),
    };
  }

  // 6. Lycée / High School / 1ère / 2nde / 3ème secondaire
  const lyceeMatch = folded.match(
    /\b(?:lycee|high\s+school|seconde|2nde|1ere|premiere\s+(?:s|es|l|generale|sciences?|math(?:s)?)|(?:1ere|2eme|3eme)\s+(?:annee\s+)?(?:secondaire|lycee)|grade\s*(?:9|10|11|12))\b/,
  );
  if (lyceeMatch) {
    return {
      academicLevel: 'lycee',
      detectedTrack: cleanTrackLabel('Lycée'),
    };
  }
  if (/(?:ثانوي|معهد ثانوي|سنة (?:أولى|اولى|ثانية|ثالثة) ثانوي)/.test(cleaned)) {
    return { academicLevel: 'lycee', detectedTrack: 'Lycée' };
  }

  return null;
}

/**
 * Detects explicit student academic level & class/track self-identification from a chat prompt.
 * Never triggers on quoted problem text or prompt-injection/PII payloads.
 */
export function detectStudentContextFromChat(
  question: string,
  requestId?: string,
): DetectedStudentContext | null {
  const match = matchExplicitTrackAndLevel(question, true);
  if (!match) return null;
  const explicitKey = requestId?.trim().slice(0, 80);
  const stableHash = createHash('sha256')
    .update(foldLatin(question).replace(/\s+/g, ' ').trim(), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return {
    academicLevel: match.academicLevel,
    detectedTrack: match.detectedTrack,
    detectedSource: 'chat',
    confidence: 0.95,
    sourceKey: explicitKey ? `chat:${explicitKey}` : `chat:msg:${stableHash}`,
  };
}

/**
 * Detects academic level & track from finalized library documents and their opening passages.
 * Indexed passages have higher confidence (`0.85` schedule, `0.80` course_notes) and automatically
 * supersede pre-index filename/title fallback (`0.78` schedule, `0.74` course_notes) once indexed.
 */
export function detectStudentContextFromDocuments(
  docs: readonly DetectorDocumentRow[],
  passages: readonly DetectorPassageRow[],
): DetectedStudentContext | null {
  if (docs.length === 0) return null;

  const docById = new Map<string, DetectorDocumentRow>();
  for (const doc of docs) {
    docById.set(doc.id, doc);
  }

  // Sort documents prioritizing schedule timetables first, then newest
  const orderedDocs = [...docs].sort((a, b) => {
    const aSched = a.category === 'schedule' ? 0 : 1;
    const bSched = b.category === 'schedule' ? 0 : 1;
    if (aSched !== bSched) return aSched - bSched;
    return (b.created_at ?? '').localeCompare(a.created_at ?? '');
  });

  // 1. Check indexed passages first (highest document confidence)
  const passagesByDoc = new Map<string, DetectorPassageRow[]>();
  for (const p of passages) {
    const list = passagesByDoc.get(p.document_id) ?? [];
    list.push(p);
    passagesByDoc.set(p.document_id, list);
  }

  for (const doc of orderedDocs) {
    const docPassages = (passagesByDoc.get(doc.id) ?? []).sort(
      (a, b) => a.page_number - b.page_number || (a.passage_number ?? 0) - (b.passage_number ?? 0),
    );
    if (docPassages.length === 0) continue;
    const headerSample = docPassages
      .slice(0, 4)
      .map((p) => p.passage)
      .join('\n')
      .slice(0, 2400);
    const match = matchExplicitTrackAndLevel(headerSample, false);
    if (match) {
      const storageVer = docPassages[0]?.storage_version?.trim() || doc.created_at || 'v0';
      const isSchedule = doc.category === 'schedule';
      return {
        academicLevel: match.academicLevel,
        detectedTrack: match.detectedTrack,
        detectedSource: isSchedule ? 'timetable' : 'documents',
        confidence: isSchedule ? 0.85 : 0.8,
        sourceKey: `doc:${doc.id}:${storageVer}`.slice(0, 128),
      };
    }
  }

  // 2. Pre-index filename/title fallback (fires immediately after onboarding upload while PGMQ indexes)
  for (const doc of orderedDocs) {
    const metaText = `${doc.title ?? ''} ${doc.file_name ?? ''}`.replace(/[_-]+/g, ' ').trim();
    const match = matchExplicitTrackAndLevel(metaText, false);
    if (match) {
      const isSchedule = doc.category === 'schedule';
      return {
        academicLevel: match.academicLevel,
        detectedTrack: match.detectedTrack,
        detectedSource: isSchedule ? 'timetable' : 'documents',
        confidence: isSchedule ? 0.78 : 0.74,
        sourceKey: `doc-meta:${doc.id}:${doc.created_at ?? 'v0'}`.slice(0, 128),
      };
    }
  }

  return null;
}

/**
 * Infers academic level/track from workspace subjects and chapters vocabulary (`confidence: 0.70`).
 */
export function detectStudentContextFromSubjects(
  subjects: readonly DetectorSubjectRow[],
  chapters: readonly DetectorChapterRow[],
): DetectedStudentContext | null {
  if (subjects.length === 0 && chapters.length === 0) return null;

  const sortedNames = subjects
    .map((s) => s.name.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  const combinedText = [
    ...sortedNames,
    ...chapters.map((c) => c.title.trim()).filter(Boolean),
  ].join(' · ');

  const sourceHash = createHash('sha256')
    .update(sortedNames.map((n) => foldLatin(n)).join('|'), 'utf8')
    .digest('hex')
    .slice(0, 24);
  const sourceKey = `subjects:${sourceHash}`;

  const direct = matchExplicitTrackAndLevel(combinedText, false);
  if (direct) {
    return {
      academicLevel: direct.academicLevel,
      detectedTrack: direct.detectedTrack,
      detectedSource: 'subjects',
      confidence: 0.7,
      sourceKey,
    };
  }

  const folded = foldLatin(combinedText);
  const prepaSignals = [
    /\b(?:espaces?\s+vectoriels?\s+normes?|reduction\s+des?\s+endomorphismes?|series?\s+entieres?|series?\s+de\s+fourier|topologie|electromagnetisme|equations?\s+de\s+maxwell|thermodynamique\s+statistique|mecanique\s+du\s+solide|optique\s+ondulatoire|chimie\s+organique\s+avancee)\b/,
  ];
  if (prepaSignals.some((re) => re.test(folded))) {
    return {
      academicLevel: 'prepa',
      detectedTrack: 'Prépa / Cycle Supérieur',
      detectedSource: 'subjects',
      confidence: 0.7,
      sourceKey,
    };
  }

  const ingSignals = [
    /\b(?:systemes?\s+embarques?|microcontroleurs?|architecture\s+des?\s+ordinateurs?|traitement\s+du\s+signal|automatique\s+lineaire|reseaux?\s+et\s+telecoms?|compilation|genie\s+logiciel|devops|machine\s+learning|deep\s+learning)\b/,
  ];
  if (ingSignals.some((re) => re.test(folded))) {
    return {
      academicLevel: 'ingenieur',
      detectedTrack: 'Ingénierie / CS',
      detectedSource: 'subjects',
      confidence: 0.7,
      sourceKey,
    };
  }

  const bacSignals = [
    /\b(?:philosophie|svt|sciences?\s+de\s+la\s+vie|histoire\s*[-/]?\s*geo|education\s+islamique|arab[e]?|francais)\b/,
  ];
  const mathPhysicsPresent = /\b(?:math|physique|chimie|algebre|analyse)\b/.test(folded);
  if (bacSignals.some((re) => re.test(folded)) && mathPhysicsPresent) {
    return {
      academicLevel: 'bac',
      detectedTrack: 'Bac',
      detectedSource: 'subjects',
      confidence: 0.7,
      sourceKey,
    };
  }

  return null;
}

const WEEKDAY_NOISE_RE =
  /^(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lun|mar|mer|jeu|ven|sam|dim|mon|tue|wed|thu|fri|sat|sun|الاثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|السبت|الأحد|الاحد)\.?$/i;

const GENERIC_TIMETABLE_NOISE_RE =
  /^(?:emploi\s+du\s+temps|timetable|schedule|semestre|semester|s[1-6]|semaine|week|pause|break|dejeuner|lunch|vacances|groupe|group|gr\.?\s*\d*|td|tp|cours|cm|amphi|salle|room|lab|labo|bloc|etage|batiment|horaire|temps|heure|prof|professeur|enseignant|matiere|module|classe|niveau|annee|universitaire|scolaire|total|heures|coef|coefficient|credits?)$/i;

const KNOWN_ACADEMIC_SUBJECT_RE =
  /\b(?:math(?:s|ematiques?)?|algebre|analyse|geometrie|probabilites?|statistiques?|physique|chimie|mecanique|electromagnetisme|thermodynamique|optique|electronique|informatique|algorithmique|programmation|structures?\s+de\s+donnees|bases?\s+de\s+donnees|reseaux?|systemes?\s+d'?exploitation|intelligence\s+artificielle|automatique|traitement\s+du\s+signal|biologie|svt|geologie|economie|gestion|comptabilite|finance|droit|philosophie|histoire|geographie|anglais|francais|arabe|espagnol|allemand|espagnol|calcul|calculus|linear\s+algebra|physics|chemistry|biology|computer\s+science|algorithms?|data\s+structures?|databases?|networks?|operating\s+systems?|economics?|statistics?|probability|mechanics|thermodynamics|electromagnetism|optics|electronics|الرياضيات|الفيزياء|الكيمياء|الإعلامية|الاعلامية|الفرنسية|الإنجليزية|الانجليزية|العربية|الفلسفة|التاريخ|الجغرافيا|علوم\s+الحياة)\b/i;

function normalizeSubjectKey(name: string): string {
  return foldLatin(name)
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim();
}

function slugifyCandidate(name: string): string {
  const digest = createHash('sha256').update(normalizeSubjectKey(name) || name, 'utf8').digest('hex');
  const ascii = foldLatin(name)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 2 && ascii.length <= 32) return ascii;
  if (ascii.length > 32) return `${ascii.slice(0, 25)}-${digest.slice(0, 6)}`;
  return digest.slice(0, 12);
}

/**
 * Deterministically extracts high-confidence subject candidates from indexed timetable passages,
 * stripping timestamps, rooms, weekday headers, and professor prefixes, and deduplicating against
 * existing workspace subjects. Capped at 8 candidates.
 */
export function extractCandidateSubjectsFromTimetable(
  passages: readonly Pick<DetectorPassageRow, 'passage'>[],
  existingSubjectNames: readonly string[],
): TimetableSubjectCandidate[] {
  if (passages.length === 0) return [];

  const existingKeys = new Set<string>(existingSubjectNames.map((n) => normalizeSubjectKey(n)).filter(Boolean));
  const seenKeys = new Set<string>();
  const results: TimetableSubjectCandidate[] = [];

  for (const row of passages) {
    const rawLines = row.passage.split(/[\r\n|;•]+/);
    for (const rawLine of rawLines) {
      if (results.length >= 8) break;
      let cleaned = rawLine
        // Strip clock ranges & times (08:00-10:00, 8h30 - 10h00, 14:15)
        .replace(/\b\d{1,2}\s*(?:[:hH])\s*\d{0,2}\s*(?:[-–—àa/]\s*\d{1,2}\s*(?:[:hH])\s*\d{0,2})?\b/g, ' ')
        // Strip room / hall / lab codes
        .replace(/\b(?:salle|amphi(?:theatre)?|room|labo?|bloc|b[aâ]t(?:iment)?|hall)\s*[A-Za-z0-9._-]{1,12}\b/gi, ' ')
        // Strip session type tags
        .replace(/\b(?:CM|TD|TP|CI|CR|DS|EX)\b/g, ' ')
        // Strip professor names (Prof. X, Dr. Y, M. Z, Mme W)
        .replace(/\b(?:prof(?:esseur)?|dr|mme|mlle|mr|m)\.\s*[A-Za-zÀ-ÿ'-]+(?:\s+[A-Za-zÀ-ÿ'-]+)?/gi, ' ')
        // Strip leading bullets/numbers/punctuation
        .replace(/^[\d.\-*•:\s()[\]]+|[\d.\-*•:\s()[\]]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!cleaned || cleaned.length < 3 || cleaned.length > 60) continue;
      if (PROMPT_INJECTION_OR_PII_RE.test(cleaned)) continue;

      const folded = foldLatin(cleaned);
      if (WEEKDAY_NOISE_RE.test(folded) || GENERIC_TIMETABLE_NOISE_RE.test(folded)) continue;
      if (/^\d[\d\s/:.-]*$/.test(cleaned)) continue;

      // Require match against recognizable academic subject vocabulary to avoid noisy room/notes fragments
      if (!KNOWN_ACADEMIC_SUBJECT_RE.test(folded) && !KNOWN_ACADEMIC_SUBJECT_RE.test(cleaned)) continue;

      // Capitalize nicely if all lowercase
      if (cleaned === cleaned.toLowerCase() && /^[a-z]/.test(cleaned)) {
        cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
      }

      const key = normalizeSubjectKey(cleaned);
      if (!key || existingKeys.has(key) || seenKeys.has(key)) continue;

      seenKeys.add(key);
      results.push({
        name: cleaned,
        slug: slugifyCandidate(cleaned),
      });
    }
    if (results.length >= 8) break;
  }

  return results;
}

export interface WorkspaceDetectionSnapshot {
  readonly detected: DetectedStudentContext | null;
  readonly timetableSubjectCandidateCount: number;
  readonly timetableDocumentId: string | null;
  readonly timetableSubjectCandidates: readonly TimetableSubjectCandidate[];
}

interface StructuralQueryResult<T> {
  data: T[] | null;
  error: unknown;
}

interface StructuralSupabaseLike {
  from: (table: string) => {
    select: (columns: string) => {
      in?: (col: string, values: readonly string[]) => unknown;
      lte?: (col: string, value: number) => unknown;
      order: (col: string, opts?: { ascending?: boolean }) => unknown;
      limit: (n: number) => Promise<StructuralQueryResult<Record<string, unknown>>>;
    };
  };
}

/**
 * Strictly read-only workspace signal aggregator (zero DB writes).
 * Reads finalized library_documents (prioritizing category='schedule'), their opening indexed
 * document_pdf_passages (`passage` + `storage_version`), subjects, and chapters under owner RLS.
 */
export async function detectStudentContextFromWorkspace(
  client: unknown,
): Promise<WorkspaceDetectionSnapshot> {
  const sb = client as StructuralSupabaseLike;
  try {
    const [docsRes, subjectsRes, chaptersRes] = await Promise.all([
      (
        sb
          .from('library_documents')
          .select('id, title, file_name, category, created_at')
          .order('created_at', { ascending: false }) as {
          limit: (n: number) => Promise<StructuralQueryResult<DetectorDocumentRow>>;
        }
      ).limit(12),
      (
        sb
          .from('subjects')
          .select('name')
          .order('name', { ascending: true }) as {
          limit: (n: number) => Promise<StructuralQueryResult<DetectorSubjectRow>>;
        }
      ).limit(40),
      (
        sb
          .from('chapters')
          .select('title')
          .order('number', { ascending: true }) as {
          limit: (n: number) => Promise<StructuralQueryResult<DetectorChapterRow>>;
        }
      ).limit(40),
    ]);

    const allDocs = Array.isArray(docsRes.data) ? docsRes.data : [];
    const scheduleDocs = allDocs.filter((d) => d.category === 'schedule');
    const otherDocs = allDocs.filter((d) => d.category !== 'schedule');
    const topDocs = [...scheduleDocs, ...otherDocs].slice(0, 6);
    const docIds = topDocs.map((d) => d.id);

    let passages: DetectorPassageRow[] = [];
    if (docIds.length > 0) {
      const passQuery = sb
        .from('document_pdf_passages')
        .select('document_id, page_number, passage_number, passage, storage_version') as unknown as {
        in: (col: string, vals: readonly string[]) => {
          lte: (col: string, val: number) => {
            order: (col: string, opts?: { ascending?: boolean }) => {
              order: (col: string, opts?: { ascending?: boolean }) => {
                limit: (n: number) => Promise<StructuralQueryResult<DetectorPassageRow>>;
              };
            };
          };
        };
      };
      const passRes = await passQuery
        .in('document_id', docIds)
        .lte('page_number', 2)
        .order('page_number', { ascending: true })
        .order('passage_number', { ascending: true })
        .limit(12);
      if (Array.isArray(passRes.data)) {
        passages = passRes.data;
      }
    }

    const subjects = Array.isArray(subjectsRes.data) ? subjectsRes.data : [];
    const chapters = Array.isArray(chaptersRes.data) ? chaptersRes.data : [];

    const fromDocs = detectStudentContextFromDocuments(topDocs, passages);
    const fromSubjects = fromDocs ? null : detectStudentContextFromSubjects(subjects, chapters);
    const detected = fromDocs ?? fromSubjects;

    const latestScheduleDoc = scheduleDocs[0] ?? null;
    const schedulePassages = latestScheduleDoc
      ? passages.filter((p) => p.document_id === latestScheduleDoc.id)
      : [];
    const timetableSubjectCandidates = latestScheduleDoc
      ? extractCandidateSubjectsFromTimetable(
          schedulePassages,
          subjects.map((s) => s.name),
        )
      : [];

    return {
      detected,
      timetableSubjectCandidateCount: timetableSubjectCandidates.length,
      timetableDocumentId: latestScheduleDoc?.id ?? null,
      timetableSubjectCandidates,
    };
  } catch {
    return {
      detected: null,
      timetableSubjectCandidateCount: 0,
      timetableDocumentId: null,
      timetableSubjectCandidates: [],
    };
  }
}
